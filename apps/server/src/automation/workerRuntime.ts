import { prisma } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { onApplicationQueued, pumpQueue, recoverInterruptedRuns } from '../engine/queue.js';
import { whenSlotFrees, waitForIdle } from '../engine/slots.js';
import { cleanupOldOutboxEvents, deliverOutboxEvents } from '../engine/outbox.js';
import { cleanupOldEvents } from '../lib/events.js';
import { acquireWorker, assertWorker, renewWorker } from './workerLease.js';
import { enqueueDueSchedules, finishDispatchedRuns, processAutomationRun } from './service.js';
import { startRunningFindRuns } from '../discovery/findRun.js';

/** Shared by the API and standalone worker. Only the lease holder runs work. */
export function startApplicationWorker(onLeaseLost: () => void = () => process.exit(1)): () => void {
  let stopped = false;
  let draining = false;
  let owned = false;
  let ready = false;
  let queueBusy = false;
  let queueWakePending = false;
  const timers: ReturnType<typeof setInterval>[] = [];
  let leaseRenewalTimer: ReturnType<typeof setInterval> | null = null;

  // Coalesce notifications, including slots freed during a database query.
  // A wake during a pump gets another pass instead of being silently dropped.
  const wakeQueue = () => {
    if (stopped || draining || !ready) return;
    queueWakePending = true;
    if (queueBusy) return;
    queueBusy = true;
    queueMicrotask(async () => {
      try {
        while (queueWakePending && !stopped && !draining && ready) {
          queueWakePending = false;
          await pumpQueue();
        }
      } catch (error) {
        // Retry on the next poll, rather than spinning during a DB outage.
        logger.error({ err: error }, '[worker] Application queue failed');
      } finally { queueBusy = false; }
    });
  };
  const stopSlotNotifications = whenSlotFrees(wakeQueue);
  const stopQueueNotifications = onApplicationQueued(wakeQueue);

  // Stop taking new work, but keep lease renewal running so in-flight
  // submissions can complete safely.
  const drain = () => {
    draining = true;
    logger.info('[worker] Draining - no new work will be started');
  };

  const stop = (keepLeaseRenewal = false) => {
    stopped = true;
    ready = false;
    stopSlotNotifications();
    stopQueueNotifications();
    for (const timer of timers) {
      if (keepLeaseRenewal && leaseRenewalTimer && timer === leaseRenewalTimer) continue;
      clearInterval(timer);
    }
    // Do not release while browser work may still be in flight. The lease
    // expires after the process exits, then the next worker recovers its rows.
  };
  const loseLease = (error: unknown) => {
    if (stopped) return;
    stop();
    logger.error({ error }, '[worker] Execution stopped; worker ownership could not be maintained');
    onLeaseLost();
  };
  const repeat = (name: string, interval: number, task: () => Promise<void>) => {
    let busy = false;
    const run = async () => {
      if (stopped || busy) return;
      busy = true;
      try { await task(); }
      catch (error) { logger.error({ error }, `[worker] ${name} failed`); }
      finally { busy = false; }
    };
    const timer = setInterval(() => { void run(); }, interval);
    timers.push(timer);
    void run();
    return timer;
  };

  repeat('lease acquisition', 5000, async () => {
    if (owned) return;
    if (!await acquireWorker()) return;
    owned = true;
    if (stopped) return;
    try {
      // Recover applications that were mid-submit when the process crashed
      // The risky window is between clicking submit and writing SUBMITTED status
      const uncertain = await prisma.application.updateMany({
        where: {
          status: 'SUBMITTING',
          updatedAt: { lt: new Date(Date.now() - 10 * 60_000) }, // Older than 10 minutes
        },
        data: { status: 'NEEDS_HUMAN' },
      });
      if (uncertain.count > 0) {
        logger.warn({ count: uncertain.count }, '[worker] Moved stale SUBMITTING applications to NEEDS_HUMAN for review');
      }
      const recovered = await recoverInterruptedRuns();
      if (stopped) return;
      ready = true;
      logger.info({ recovered }, '[worker] Application worker ready');
      wakeQueue();
    } catch (error) { loseLease(error); }
  });
  // Renewal is independent of discovery, recovery and browser work: any of
  // them can take longer than the 60-second lease.
  leaseRenewalTimer = repeat('lease renewal', 20_000, async () => {
    if (!owned) return;
    try {
      if (!await renewWorker()) loseLease(new Error('Worker lease expired or was replaced'));
    } catch (error) { loseLease(error); }
  });
  repeat('application queue', 5000, async () => {
    wakeQueue();
  });
  repeat('automation discovery', 5000, async () => {
    if (!ready || draining) return;
    await assertWorker();
    await enqueueDueSchedules();
    const run = await prisma.automationRun.findFirst({ where: { status: 'QUEUED' }, orderBy: { createdAt: 'asc' } });
    if (!stopped && !draining && run) await processAutomationRun(run.id);
  });
  // "Find new jobs" runs are started here rather than in the HTTP process:
  // an API restart must not kill a search. A run left 'running' by a restart
  // is resumed from its saved boards.
  repeat('find runs', 5000, async () => {
    if (!ready || draining) return;
    await assertWorker();
    await startRunningFindRuns();
  });
  repeat('run completion', 5000, async () => {
    if (!ready || draining) return;
    await assertWorker();
    await finishDispatchedRuns();
  });
  repeat('submission bookkeeping', 5000, async () => {
    if (!ready) return;
    await assertWorker();
    await deliverOutboxEvents();
  });
  repeat('outbox cleanup', 24 * 60 * 60 * 1000, async () => {
    if (!ready) return;
    await assertWorker();
    const deleted = await cleanupOldOutboxEvents(7);
    if (deleted > 0) {
      logger.info({ deleted }, '[worker] Cleaned up old outbox events');
    }
  });
  repeat('events cleanup', 24 * 60 * 60 * 1000, async () => {
    if (!ready) return;
    await assertWorker();
    const deleted = await cleanupOldEvents(14);
    if (deleted > 0) {
      logger.info({ deleted }, '[worker] Cleaned up old application events');
    }
  });

  // Graceful shutdown: stop taking new work, wait for in-flight submissions
  // to complete, then exit. Lease renewal continues during this period.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, async () => {
      logger.info({ signal }, '[worker] Shutdown signal received');
      drain(); // No new applications
      try {
        await waitForIdle(5 * 60_000); // Let running ones finish (5 min timeout)
        logger.info('[worker] All applications completed, shutting down');
      } catch (error) {
        logger.warn({ err: error }, '[worker] Timeout waiting for idle; any SUBMITTING applications will be marked NEEDS_HUMAN on recovery');
        // Move any still-SUBMITTING applications to NEEDS_HUMAN before exit
        try {
          const uncertain = await prisma.application.updateMany({
            where: { status: 'SUBMITTING' },
            data: { status: 'NEEDS_HUMAN', blockedReason: 'Worker shutdown while submitting' },
          });
          if (uncertain.count > 0) {
            logger.warn({ count: uncertain.count }, '[worker] Moved SUBMITTING applications to NEEDS_HUMAN on shutdown');
          }
        } catch (dbError) {
          logger.error({ err: dbError }, '[worker] Failed to mark SUBMITTING applications as NEEDS_HUMAN');
        }
      }
      stop(true); // Keep lease renewal until the very end
      process.exit(0);
    });
  }

  return stop;
}
