import { prisma } from '../lib/db.js';
import { runApplication } from './runner.js';
import { syncLead } from './leadSync.js';
import { give, tryTake, runningIds, CONCURRENCY } from './slots.js';
import { tailorForApplication } from './tailorForApplication.js';
import { scheduleRetry } from './applicationReliability.js';
import { logger } from '../lib/logger.js';
import { assertWorker, workerId } from '../automation/workerLease.js';
import { retryableFailure } from '../automation/policy.js';
import { isEmergencyKillSwitchActive } from './killSwitch.js';
import { validateApplicationBudget } from './validation/index.js';

// Postgres owns the queue. Memory only tracks browser work in the leased worker.
const active = new Set<string>();
let pumping = false;
const queuedListeners = new Set<() => void>();

/** Wake the local worker; polling still covers jobs enqueued by other processes. */
export function onApplicationQueued(listener: () => void): () => void {
  queuedListeners.add(listener);
  return () => { queuedListeners.delete(listener); };
}

export async function enqueue(applicationId: string, opts: { tailor?: boolean } = {}): Promise<void> {
  const requested = await prisma.application.updateMany({
    where: { id: applicationId, status: 'QUEUED', reconciliationRequired: false, submittedAt: null, executionOwner: null },
    data: { executionRequested: true, tailorRequested: opts.tailor ?? false },
  });
  if (requested.count) for (const listener of queuedListeners) listener();
}

export function queuedRuns(): string[] { return []; }
export function activeRuns(): string[] { return [...active]; }

/** Called only by the elected worker. Capacity counts working tabs, not human waits. */
export async function pumpQueue(): Promise<void> {
  if (pumping || runningIds().length >= CONCURRENCY) return;
  pumping = true;
  try {
    await assertWorker();
    if (await isEmergencyKillSwitchActive()) return;
    const candidates = await prisma.application.findMany({
      where: { status: 'QUEUED', executionRequested: true, executionOwner: null,
        reconciliationRequired: false, submittedAt: null, deadLettered: false,
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: new Date() } }],
      },
      include: { job: true },
      orderBy: [{ prioritized: 'desc' }, { job: { discoveredAt: 'desc' } }, { updatedAt: 'asc' }],
      take: 100,
    });
    for (const app of candidates) {
      if (active.has(app.id)) continue;
      if (!tryTake(app.id)) break;
      try {
        const claim = await prisma.application.updateMany({
          where: { id: app.id, status: 'QUEUED', executionOwner: null, executionRequested: true },
          data: { executionOwner: workerId, nextRetryAt: null },
        });
        if (!claim.count) { give(app.id, false); continue; }
      } catch (error) {
        // A failed claim must not consume a browser slot on every poll.
        give(app.id, false);
        throw error;
      }
      active.add(app.id);
      void execute(app).catch(error => logger.error({ error, applicationId: app.id }, 'Application execution failed'));
    }
  } finally { pumping = false; }
}

async function execute(app: { id: string; profileId: string; tailorRequested: boolean }) {
  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), 5 * 60_000);
  try {
    if (app.tailorRequested) await tailorForApplication(app.id);
    await assertWorker();
    if (await isEmergencyKillSwitchActive()) return;
    // Wrap runApplication in a 5-minute timeout to prevent stuck browsers from holding slots forever
    await Promise.race([
      runApplication(app.id, timeoutController.signal),
      new Promise<never>((_, reject) => {
        timeoutId.unref();
        timeoutController.signal.addEventListener('abort', () => {
          reject(new Error('Timed out after 5 minutes'));
        });
      }),
    ]);
    // The runner records expected failures and may resolve normally.
    const result = await prisma.application.findUnique({ where: { id: app.id } });
    if (result?.status === 'FAILED' && !result.reconciliationRequired && retryableFailure(result.blockedReason ?? '')) {
      await scheduleRetry(app.id, result.blockedReason ?? 'Transient failure');
    }
  } catch (error) {
    const current = await prisma.application.findUnique({ where: { id: app.id } });
    if (current && current.status !== 'SUBMITTED') {
      if (current.reconciliationRequired || current.status === 'SUBMITTING') {
        await prisma.application.updateMany({ where: { id: app.id, executionOwner: workerId },
          data: { status: 'NEEDS_HUMAN', blockedReason: 'Submission may have completed. Confirm the outcome before retrying.' } });
      } else {
        await prisma.application.updateMany({ where: { id: app.id, executionOwner: workerId }, data: { status: 'FAILED', blockedReason: String(error) } });
        if (retryableFailure(String(error))) await scheduleRetry(app.id, String(error));
      }
    }
    logger.error({ error, applicationId: app.id }, 'Application failed');
  } finally {
    try {
      const result = await prisma.application.findUnique({ where: { id: app.id } });
      await prisma.application.updateMany({ where: { id: app.id, executionOwner: workerId },
        data: { executionOwner: null, executionRequested: result?.status === 'QUEUED' && !!result.nextRetryAt } });
    } finally {
      // Database cleanup can fail independently of browser execution. Always
      // free local capacity so later applications can still be processed.
      active.delete(app.id);
      give(app.id);
    }
    await syncLead(app.id).catch(error => logger.error({ error }, 'Lead reconciliation failed'));
  }
}

/** Recovery belongs to the elected worker, never to an API startup. */
export async function recoverInterruptedRuns(): Promise<number> {
  await assertWorker();

  // Re-check kill switch before recovering any runs
  if (await isEmergencyKillSwitchActive()) {
    logger.warn('[recovery] Kill switch active - skipping recovery of interrupted runs');
    return 0;
  }

  const rows = await prisma.application.findMany({ where: { executionOwner: { not: null } } });
  for (const app of rows) {
    const uncertain = app.reconciliationRequired || app.status === 'SUBMITTING';
    const terminal = ['SUBMITTED', 'CANCELLED', 'FAILED'].includes(app.status);
    const blocked = ['NEEDS_INPUT', 'NEEDS_HUMAN', 'REVIEW'].includes(app.status);

    // Check budget before re-queuing
    let shouldRequeue = !terminal && !uncertain && !blocked;
    let budgetReason: string | undefined;
    if (shouldRequeue) {
      const budgetCheck = await validateApplicationBudget(app.profileId);
      if (!budgetCheck.passed) {
        shouldRequeue = false;
        budgetReason = budgetCheck.reason;
        logger.warn({ applicationId: app.id, reason: budgetCheck.reason }, '[recovery] Skipping application due to budget constraints');
      }
    }

    await prisma.application.updateMany({ where: { id: app.id, executionOwner: app.executionOwner }, data: {
      executionOwner: null, browserSessionId: null,
      executionRequested: shouldRequeue,
      ...(!terminal ? { status: uncertain || blocked ? 'NEEDS_HUMAN' as const : (shouldRequeue ? 'QUEUED' as const : 'FAILED' as const),
        blockedReason: uncertain ? 'Worker stopped mid-submit. Confirm the outcome before retrying.'
          : blocked ? 'Browser session ended after a worker restart. Resume this application to continue.'
          : shouldRequeue ? 'Resuming after worker restart.' : budgetReason || 'Not re-queued due to budget constraints.' } : {}),
    } });
  }
  await prisma.applicationCommand.updateMany({ where: { status: { in: ['PENDING', 'RUNNING'] } }, data: { status: 'FAILED', error: 'Worker restarted; command was not replayed.' } });
  await prisma.automationRun.updateMany({ where: { status: 'RUNNING' }, data: { status: 'QUEUED', startedAt: null } });
  return rows.length;
}
