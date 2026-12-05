import { prisma } from '../lib/db.js';
import { runApplication } from './runner.js';
import { syncLead } from './leadSync.js';
import { give, tryTake, CONCURRENCY } from './slots.js';
import { tailorForApplication } from './tailorForApplication.js';
import { scheduleRetry } from './applicationReliability.js';
import { logger } from '../lib/logger.js';
import { assertWorker, workerId } from '../automation/workerLease.js';
import { retryableFailure } from '../automation/policy.js';

// Postgres owns the queue. Memory only tracks browser work in the leased worker.
const active = new Set<string>();
const profiles = new Set<string>();
let pumping = false;

export async function enqueue(applicationId: string, opts: { tailor?: boolean } = {}): Promise<void> {
  await prisma.application.updateMany({
    where: { id: applicationId, status: 'QUEUED', reconciliationRequired: false, submittedAt: null, executionOwner: null },
    data: { executionRequested: true, tailorRequested: opts.tailor ?? false },
  });
}

export function queuedRuns(): string[] { return []; }
export function activeRuns(): string[] { return [...active]; }

/** Called only by the dedicated worker. One active application per person. */
export async function pumpQueue(): Promise<void> {
  if (pumping || active.size >= CONCURRENCY) return;
  pumping = true;
  try {
    await assertWorker();
    const candidates = await prisma.application.findMany({
      where: { status: 'QUEUED', executionRequested: true, executionOwner: null,
        reconciliationRequired: false, submittedAt: null, deadLettered: false,
        profileId: { notIn: [...profiles] },
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: new Date() } }],
      }, orderBy: { updatedAt: 'asc' }, take: 100,
    });
    for (const app of candidates) {
      if (active.size >= CONCURRENCY) break;
      if (profiles.has(app.profileId) || !tryTake(app.id)) continue;
      const claim = await prisma.application.updateMany({
        where: { id: app.id, status: 'QUEUED', executionOwner: null, executionRequested: true },
        data: { executionOwner: workerId, nextRetryAt: null },
      });
      if (!claim.count) { give(app.id); continue; }
      active.add(app.id);
      profiles.add(app.profileId);
      void execute(app).catch(error => logger.error({ error, applicationId: app.id }, 'Application execution failed'));
    }
  } finally { pumping = false; }
}

async function execute(app: { id: string; profileId: string; tailorRequested: boolean }) {
  try {
    if (app.tailorRequested) await tailorForApplication(app.id);
    await assertWorker();
    await runApplication(app.id);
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
    const result = await prisma.application.findUnique({ where: { id: app.id } });
    await prisma.application.updateMany({ where: { id: app.id, executionOwner: workerId },
      data: { executionOwner: null, executionRequested: result?.status === 'QUEUED' && !!result.nextRetryAt } });
    active.delete(app.id);
    profiles.delete(app.profileId);
    give(app.id);
    await syncLead(app.id).catch(error => logger.error({ error }, 'Lead reconciliation failed'));
  }
}

/** Recovery belongs to the elected worker, never to an API startup. */
export async function recoverInterruptedRuns(): Promise<number> {
  await assertWorker();
  const rows = await prisma.application.findMany({ where: { executionOwner: { not: null } } });
  for (const app of rows) {
    const uncertain = app.reconciliationRequired || app.status === 'SUBMITTING';
    const terminal = ['SUBMITTED', 'CANCELLED', 'FAILED'].includes(app.status);
    const blocked = ['NEEDS_INPUT', 'NEEDS_HUMAN', 'REVIEW'].includes(app.status);
    await prisma.application.updateMany({ where: { id: app.id, executionOwner: app.executionOwner }, data: {
      executionOwner: null, browserSessionId: null,
      executionRequested: !terminal && !uncertain && !blocked,
      ...(!terminal ? { status: uncertain || blocked ? 'NEEDS_HUMAN' as const : 'QUEUED' as const,
        blockedReason: uncertain ? 'Worker stopped mid-submit. Confirm the outcome before retrying.'
          : blocked ? 'Browser session ended after a worker restart. Resume this application to continue.' : 'Resuming after worker restart.' } : {}),
    } });
  }
  await prisma.applicationCommand.updateMany({ where: { status: { in: ['PENDING', 'RUNNING'] } }, data: { status: 'FAILED', error: 'Worker restarted; command was not replayed.' } });
  await prisma.automationRun.updateMany({ where: { status: 'RUNNING' }, data: { status: 'QUEUED', startedAt: null } });
  return rows.length;
}
