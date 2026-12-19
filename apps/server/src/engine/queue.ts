import { prisma } from '../lib/db.js';
import { runApplication } from './runner.js';
import { syncLead } from './leadSync.js';
import { give, tryTake, acquireSlot, runningIds, CONCURRENCY } from './slots.js';
import { LLM_CONCURRENCY } from '../llm/client.js';
import { prepareApplicationResume } from '../resume/applicationResumeService.js';
import { scheduleRetry } from './applicationReliability.js';
import { logger } from '../lib/logger.js';
import { config } from '../lib/config.js';
import { assertWorker, workerId } from '../automation/workerLease.js';
import { retryableFailure } from '../automation/policy.js';
import { isEmergencyKillSwitchActive } from './killSwitch.js';
import { validateApplicationBudget } from './validation/index.js';

// Postgres owns the queue. Memory only tracks browser work in the leased worker.
const active = new Set<string>();
let pumping = false;
const queuedListeners = new Set<() => void>();

/**
 * How many applications may prepare their resume at once.
 *
 * Preparation is model work, not browser work, so this is a lane count
 * separate from browser slots (`RUN_CONCURRENCY`) and configured on its own
 * (`PREP_CONCURRENCY`). It defaults to `LLM_CONCURRENCY` so the queue never
 * admits more preparations than the model client can actually run; more in
 * flight than that would only wait inside the semaphore while the tailoring
 * timeout kept ticking.
 */
const parsedPrepConcurrency = Number(process.env.PREP_CONCURRENCY);
export const PREP_CONCURRENCY =
  Number.isSafeInteger(parsedPrepConcurrency) && parsedPrepConcurrency > 0
    ? parsedPrepConcurrency
    : LLM_CONCURRENCY;
let tailoring = 0;

function notifyQueued(): void {
  for (const listener of queuedListeners) listener();
}

/** Wake the local worker; polling still covers jobs enqueued by other processes. */
export function onApplicationQueued(listener: () => void): () => void {
  queuedListeners.add(listener);
  return () => { queuedListeners.delete(listener); };
}

export async function enqueue(applicationId: string, opts: { tailor?: boolean } = {}): Promise<void> {
  const tailor = opts.tailor ?? false;
  logger.info({ applicationId, tailor }, '[queue] Enqueue requested');
  const requested = await prisma.application.updateMany({
    where: { id: applicationId, status: 'QUEUED', reconciliationRequired: false, submittedAt: null, executionOwner: null },
    data: { executionRequested: true, tailorRequested: tailor },
  });
  if (requested.count) {
    logger.info({ applicationId, tailor, listeners: queuedListeners.size }, '[queue] Application marked executable; waking listeners');
    notifyQueued();
  } else {
    logger.warn(
      { applicationId },
      '[queue] Enqueue was a no-op (not QUEUED, already owned, reconciliation required or already submitted)',
    );
  }
}

export function queuedRuns(): string[] { return []; }
export function activeRuns(): string[] { return [...active]; }

/** Called only by the elected worker. Capacity counts working tabs, not human waits or resume tailoring. */
export async function pumpQueue(): Promise<void> {
  if (pumping) {
    logger.debug(
      { pumping, running: runningIds().length, concurrency: CONCURRENCY, tailoring, prepConcurrency: PREP_CONCURRENCY },
      '[queue] Pump skipped (already pumping)',
    );
    return;
  }
  pumping = true;
  try {
    await assertWorker();
    if (await isEmergencyKillSwitchActive()) {
      logger.warn('[queue] Emergency kill switch active - not starting any applications');
      return;
    }
    const candidates = await prisma.application.findMany({
      where: { status: 'QUEUED', executionRequested: true, executionOwner: null,
        reconciliationRequired: false, submittedAt: null, deadLettered: false,
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: new Date() } }],
      },
      include: { job: true },
      orderBy: [{ prioritized: 'desc' }, { job: { discoveredAt: 'desc' } }, { updatedAt: 'asc' }],
      take: 100,
    });
    logger.debug(
      { candidates: candidates.length, running: runningIds().length, concurrency: CONCURRENCY, tailoring, prepConcurrency: PREP_CONCURRENCY },
      '[queue] Pumped application queue',
    );
    for (const app of candidates) {
      if (active.has(app.id)) continue;
      // A job that still needs its resume tailored is claimed for ownership
      // only, not for a browser slot: execute() takes a slot after tailoring,
      // just before the runner opens the page. Its admission is bounded by the
      // independent preparation lanes instead, so it can start even while
      // every browser slot is busy; skipping (not breaking) lets later jobs
      // use free browser slots even while the preparation lanes are full.
      if (app.tailorRequested) {
        if (tailoring >= PREP_CONCURRENCY) {
          logger.debug({ applicationId: app.id, tailoring, prepConcurrency: PREP_CONCURRENCY }, '[queue] Preparation lanes busy; leaving this job for a later pump');
          continue;
        }
      } else if (!tryTake(app.id)) {
        logger.debug({ applicationId: app.id }, '[queue] No free browser slot; leaving this job for the next pump');
        continue;
      }
      try {
        const claim = await prisma.application.updateMany({
          where: { id: app.id, status: 'QUEUED', executionOwner: null, executionRequested: true },
          data: { executionOwner: workerId, nextRetryAt: null },
        });
        if (!claim.count) {
          logger.debug({ applicationId: app.id }, '[queue] Claim lost to another worker; releasing slot');
          if (!app.tailorRequested) give(app.id, false);
          continue;
        }
        logger.info(
          { applicationId: app.id, company: app.job?.company, title: app.job?.title, ats: app.job?.ats },
          '[queue] Claimed application for execution',
        );
      } catch (error) {
        // A failed claim must not consume a browser slot on every poll.
        logger.error({ error, applicationId: app.id }, '[queue] Claim failed; releasing slot');
        if (!app.tailorRequested) give(app.id, false);
        throw error;
      }
      if (app.tailorRequested) tailoring++;
      active.add(app.id);
      void execute(app).catch(error => logger.error({ error, applicationId: app.id }, 'Application execution failed'));
    }
  } finally { pumping = false; }
}

/**
 * States where the run is waiting on a person or finishing a submit, not
 * driving the browser. The run timeout must not abort these: the wait has its
 * own timeout (humanGateTimeoutMs, TTL_SUBMITTING) and the browser slot is
 * already released while waiting.
 */
const NOT_ABORTABLE = new Set(['REVIEW', 'NEEDS_INPUT', 'NEEDS_HUMAN', 'SUBMITTING']);

async function execute(app: { id: string; profileId: string; tailorRequested: boolean }) {
  const startedAt = Date.now();
  logger.info(
    { applicationId: app.id, profileId: app.profileId, tailor: app.tailorRequested },
    '[queue] Starting application execution',
  );
  const timeoutController = new AbortController();
  let timeoutId: NodeJS.Timeout | null = null;
  // The pump counted this run against the tailoring lanes when it claimed it.
  // Hand the lane back as soon as tailoring ends (or the run dies trying), so
  // the next job can start tailoring while this one waits for a browser slot.
  let tailorLaneReleased = !app.tailorRequested;
  const releaseTailorLane = () => {
    if (tailorLaneReleased) return;
    tailorLaneReleased = true;
    tailoring--;
    notifyQueued();
  };

  // Reschedulable backstop for a hung browser. On each tick, look at what the
  // run is doing: a run parked on a person is not stuck, so it gets another
  // window instead of having its tab closed underneath the human.
  const armTimeout = () => {
    timeoutId = setTimeout(() => {
      timeoutId = null;
      void prisma.application.findUnique({ where: { id: app.id }, select: { status: true } })
        .then((current) => {
          if (current && NOT_ABORTABLE.has(current.status)) {
            logger.debug({ applicationId: app.id, status: current.status }, '[queue] Run is waiting on a person; extending the time limit');
            armTimeout();
            return;
          }
          logger.warn(
            { applicationId: app.id, status: current?.status, timeoutMs: config.applicationRunTimeoutMs },
            '[queue] Application run exceeded its time limit; aborting',
          );
          timeoutController.abort();
        })
        .catch(() => timeoutController.abort());
    }, config.applicationRunTimeoutMs);
    timeoutId.unref();
  };

  let run: Promise<void> | null = null;
  try {
    if (app.tailorRequested) {
      logger.info({ applicationId: app.id }, '[queue] Preparing resume before execution');
      // Show PREPARING while the model works: QUEUED reads as "waiting to
      // start" for minutes otherwise. Handed back to QUEUED afterwards because
      // the runner claims QUEUED itself.
      const marked = await prisma.application.updateMany({
        where: { id: app.id, status: 'QUEUED', executionOwner: workerId },
        data: { status: 'PREPARING', blockedReason: 'Preparing your resume for this job.' },
      });
      const prepared = await prepareApplicationResume(app.id);
      logger.info(
        { applicationId: app.id, tailoredResumeId: prepared.tailoredResumeId, reused: prepared.reused, error: prepared.error },
        '[queue] Resume preparation finished',
      );
      if (marked.count) {
        await prisma.application.updateMany({
          where: { id: app.id, status: 'PREPARING', executionOwner: workerId },
          data: {
            status: 'QUEUED',
            // A failure is recorded, not hidden: the run still goes ahead on
            // the default resume, and the page says why it did.
            blockedReason: prepared.tailoredResumeId
              ? null
              : prepared.error
                ? `Resume preparation failed: ${prepared.error}. Continuing with your default resume.`
                : null,
          },
        });
      }
      releaseTailorLane();
      // Only now, with the resume ready, does this run need what a browser
      // slot actually is: a tab being driven. It queues ahead of new pump
      // admissions for the next slot that frees.
      await acquireSlot(app.id);
    }
    await assertWorker();
    if (await isEmergencyKillSwitchActive()) {
      logger.warn({ applicationId: app.id }, '[queue] Kill switch became active before execution; stopping');
      return;
    }
    // Armed only once the browser run starts: preparing the resume has its own
    // budget (TAILOR_TIMEOUT_MS) and must not eat the run's time limit.
    armTimeout();
    run = runApplication(app.id, timeoutController.signal);
    await Promise.race([
      run,
      new Promise<never>((_, reject) => {
        if (timeoutController.signal.aborted) return reject(new Error('Application run timed out'));
        timeoutController.signal.addEventListener('abort', () => {
          reject(new Error('Application run timed out'));
        }, { once: true });
      }),
    ]);
    // The runner records expected failures and may resolve normally.
    const result = await prisma.application.findUnique({ where: { id: app.id } });
    logger.info(
      { applicationId: app.id, status: result?.status, durationMs: Date.now() - startedAt },
      '[queue] Application execution finished',
    );
    if (result?.status === 'FAILED' && !result.reconciliationRequired && retryableFailure(result.blockedReason ?? '')) {
      logger.warn(
        { applicationId: app.id, reason: result.blockedReason },
        '[queue] Failure is retryable; scheduling a retry',
      );
      await scheduleRetry(app.id, result.blockedReason ?? 'Transient failure');
    }
  } catch (error) {
    const timedOut = timeoutController.signal.aborted;
    if (timedOut) {
      // The abort closed the page; give the runner a moment to record its own
      // outcome before deciding whether anything is left to reconcile. Writing
      // over it here would lose a scheduled retry (the runner writes after us).
      await Promise.race([
        run?.catch(() => {}) ?? Promise.resolve(),
        new Promise((resolve) => { setTimeout(resolve, 20_000).unref(); }),
      ]);
    }
    const current = await prisma.application.findUnique({ where: { id: app.id } });
    if (current && current.status !== 'SUBMITTED') {
      if (current.reconciliationRequired || current.status === 'SUBMITTING') {
        logger.warn(
          { applicationId: app.id, status: current.status, reconciliationRequired: current.reconciliationRequired },
          '[queue] Execution died mid-submit; handing to a human to confirm the outcome',
        );
        await prisma.application.updateMany({ where: { id: app.id, executionOwner: workerId },
          data: { status: 'NEEDS_HUMAN', blockedReason: 'Submission may have completed. Confirm the outcome before retrying.' } });
      } else if (timedOut) {
        // Leave an outcome the runner already recorded alone; only keep its
        // retry promise alive, or hand over a run that never stopped.
        if (current.status === 'FAILED') {
          if (!current.reconciliationRequired && retryableFailure(current.blockedReason ?? '')) {
            logger.warn({ applicationId: app.id, reason: current.blockedReason }, '[queue] Failure is retryable; scheduling a retry');
            await scheduleRetry(app.id, current.blockedReason ?? 'Transient failure');
          }
        } else if (!['CANCELLED', 'NEEDS_HUMAN', 'NEEDS_INPUT', 'REVIEW'].includes(current.status)) {
          logger.warn(
            { applicationId: app.id, status: current.status },
            '[queue] Run did not stop after the time limit; handing to a human',
          );
          await prisma.application.updateMany({ where: { id: app.id, executionOwner: workerId },
            data: { status: 'NEEDS_HUMAN', blockedReason: 'The run exceeded its time limit and did not stop cleanly. Check the browser and confirm the outcome.' } });
        }
      } else {
        logger.error({ error, applicationId: app.id, durationMs: Date.now() - startedAt }, '[queue] Application execution failed');
        await prisma.application.updateMany({ where: { id: app.id, executionOwner: workerId }, data: { status: 'FAILED', blockedReason: String(error) } });
        if (retryableFailure(String(error))) {
          logger.warn({ applicationId: app.id }, '[queue] Failure is retryable; scheduling a retry');
          await scheduleRetry(app.id, String(error));
        }
      }
    }
    logger.error({ error, applicationId: app.id }, 'Application failed');
  } finally {
    releaseTailorLane();
    if (timeoutId) clearTimeout(timeoutId);
    try {
      const result = await prisma.application.findUnique({ where: { id: app.id } });
      await prisma.application.updateMany({ where: { id: app.id, executionOwner: workerId },
        data: { executionOwner: null, executionRequested: result?.status === 'QUEUED' && !!result.nextRetryAt } });
      logger.debug(
        { applicationId: app.id, status: result?.status, nextRetryAt: result?.nextRetryAt },
        '[queue] Released execution ownership',
      );
    } finally {
      // Database cleanup can fail independently of browser execution. Always
      // free local capacity so later applications can still be processed.
      active.delete(app.id);
      give(app.id);
    }
    logger.debug({ applicationId: app.id }, '[queue] Reconciling lead status');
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
  logger.info({ orphaned: rows.length }, '[recovery] Recovering applications left owned by a dead worker');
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

    logger.info(
      {
        applicationId: app.id,
        previousStatus: app.status,
        uncertain,
        terminal,
        blocked,
        requeue: shouldRequeue,
        budgetReason,
      },
      '[recovery] Classified orphaned application',
    );

    await prisma.application.updateMany({ where: { id: app.id, executionOwner: app.executionOwner }, data: {
      executionOwner: null, browserSessionId: null,
      executionRequested: shouldRequeue,
      ...(!terminal ? { status: uncertain || blocked ? 'NEEDS_HUMAN' as const : (shouldRequeue ? 'QUEUED' as const : 'FAILED' as const),
        blockedReason: uncertain ? 'Worker stopped mid-submit. Confirm the outcome before retrying.'
          : blocked ? 'Browser session ended after a worker restart. Resume this application to continue.'
          : shouldRequeue ? 'Resuming after worker restart.' : budgetReason || 'Not re-queued due to budget constraints.' } : {}),
    } });
  }
  logger.info({ orphaned: rows.length }, '[recovery] Finished classifying orphaned applications');
  await prisma.applicationCommand.updateMany({ where: { status: { in: ['PENDING', 'RUNNING'] } }, data: { status: 'FAILED', error: 'Worker restarted; command was not replayed.' } });
  await prisma.automationRun.updateMany({ where: { status: 'RUNNING' }, data: { status: 'QUEUED', startedAt: null } });
  return rows.length;
}
