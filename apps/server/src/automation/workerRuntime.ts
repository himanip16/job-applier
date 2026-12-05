import { prisma } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { onApplicationQueued, pumpQueue, recoverInterruptedRuns } from '../engine/queue.js';
import { whenSlotFrees } from '../engine/slots.js';
import { deliverOutboxEvents } from '../engine/outbox.js';
import { acquireWorker, assertWorker, renewWorker } from './workerLease.js';
import { enqueueDueSchedules, finishDispatchedRuns, processAutomationRun } from './service.js';

/** Shared by the API and standalone worker. Only the lease holder runs work. */
export function startApplicationWorker(onLeaseLost: () => void = () => process.exit(1)): () => void {
  let stopped = false;
  let owned = false;
  let ready = false;
  let queueBusy = false;
  let queueWakePending = false;
  const timers: ReturnType<typeof setInterval>[] = [];

  // Coalesce notifications, including slots freed during a database query.
  // A wake during a pump gets another pass instead of being silently dropped.
  const wakeQueue = () => {
    if (stopped || !ready) return;
    queueWakePending = true;
    if (queueBusy) return;
    queueBusy = true;
    queueMicrotask(async () => {
      try {
        while (queueWakePending && !stopped && ready) {
          queueWakePending = false;
          await pumpQueue();
        }
      } catch (error) {
        // Retry on the next poll, rather than spinning during a DB outage.
        logger.error({ error }, '[worker] Application queue failed');
      } finally { queueBusy = false; }
    });
  };
  const stopSlotNotifications = whenSlotFrees(wakeQueue);
  const stopQueueNotifications = onApplicationQueued(wakeQueue);

  const stop = () => {
    stopped = true;
    ready = false;
    stopSlotNotifications();
    stopQueueNotifications();
    for (const timer of timers) clearInterval(timer);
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
    timers.push(setInterval(() => { void run(); }, interval));
    void run();
  };

  repeat('lease acquisition', 5000, async () => {
    if (owned) return;
    if (!await acquireWorker()) return;
    owned = true;
    if (stopped) return;
    try {
      const recovered = await recoverInterruptedRuns();
      if (stopped) return;
      ready = true;
      logger.info({ recovered }, '[worker] Application worker ready');
      wakeQueue();
    } catch (error) { loseLease(error); }
  });
  // Renewal is independent of discovery, recovery and browser work: any of
  // them can take longer than the 60-second lease.
  repeat('lease renewal', 20_000, async () => {
    if (!owned) return;
    try {
      if (!await renewWorker()) loseLease(new Error('Worker lease expired or was replaced'));
    } catch (error) { loseLease(error); }
  });
  repeat('application queue', 5000, async () => {
    wakeQueue();
  });
  repeat('automation discovery', 5000, async () => {
    if (!ready) return;
    await assertWorker();
    await enqueueDueSchedules();
    const run = await prisma.automationRun.findFirst({ where: { status: 'QUEUED' }, orderBy: { createdAt: 'asc' } });
    if (!stopped && run) await processAutomationRun(run.id);
  });
  repeat('run completion', 5000, async () => {
    if (!ready) return;
    await assertWorker();
    await finishDispatchedRuns();
  });
  repeat('submission bookkeeping', 5000, async () => {
    if (!ready) return;
    await assertWorker();
    await deliverOutboxEvents();
  });
  return stop;
}
