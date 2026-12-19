import { prisma, Prisma } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { DEFAULT_DEEP_SCORE_TOP } from './deepScore.js';
import {
  findJobs,
  type BoardOutcome,
  type FindJobsOptions,
  type JobSearchReport,
  type SearchProgressSnapshot,
} from './findJobs.js';

/**
 * "Find new jobs" as a background job.
 *
 * The search takes tens of minutes over hundreds of companies, so it cannot
 * live inside one HTTP request: a file save restarts tsx, the socket drops,
 * and the run dies with it. Instead the route starts a DiscoveryRun row and
 * returns immediately; the run writes its progress to that row after every
 * company, and the page polls it. The running row is the cross-process lock:
 * a restart leaves it in place, and resuming re-reads only the companies that
 * never finished - the rest come back from the catalog.
 */

/** The serializable slice of FindJobsOptions a run is started with. */
export interface FindRunParams {
  maxQueries?: number;
  maxBoards?: number;
  deepScoreTop: number;
  country?: string;
  mode?: 'incremental' | 'full';
  openToIndia?: boolean;
}

/** Runs this process is actually executing; a 'running' row not in here is dead. */
const liveRuns = new Set<string>();
/** Serializes writes to a run row (progress and heartbeat) so they land in order. */
const persistChains = new Map<string, Promise<void>>();

/** How often a live run touches its row to prove it is still alive. */
const HEARTBEAT_MS = 15_000;

/**
 * A 'running' row without a heartbeat for this long is leftovers from a dead
 * process, not a live search: a live run touches its row every HEARTBEAT_MS,
 * and progress writes keep it fresh between heartbeats. Eight missed beats
 * tolerates a slow database without mistaking a live search for a dead one.
 *
 * This used to be 25 minutes keyed on progress writes alone, so a restart in
 * the middle of a search left the page showing a frozen "17/439" until the
 * window passed - and a new search could not start until then either.
 */
const RUN_STALE_MS = 2 * 60_000;

/** Whether a 'running' row has gone quiet long enough to belong to a dead process. */
export const isStaleRun = (run: { updatedAt: Date }, now = Date.now()): boolean =>
  now - run.updatedAt.getTime() > RUN_STALE_MS;

const asParams = (value: unknown): FindRunParams => {
  const p = (value ?? {}) as Partial<FindRunParams>;
  return {
    maxQueries: p.maxQueries,
    maxBoards: p.maxBoards,
    deepScoreTop: p.deepScoreTop ?? DEFAULT_DEEP_SCORE_TOP,
    country: p.country,
    mode: p.mode,
    openToIndia: p.openToIndia,
  };
};

const boardsOf = (progress: unknown): BoardOutcome[] => {
  const boards = (progress as { boards?: BoardOutcome[] } | null)?.boards;
  return Array.isArray(boards) ? boards : [];
};

/** Queue a row write behind any earlier write for the same run. */
function enqueuePersist(runId: string, work: () => Promise<unknown>): void {
  const chain = (persistChains.get(runId) ?? Promise.resolve())
    .then(work)
    .then(() => undefined)
    .catch(() => {});
  persistChains.set(runId, chain);
}

function persistProgress(runId: string, snapshot: SearchProgressSnapshot): void {
  enqueuePersist(runId, () => prisma.discoveryRun.update({ where: { id: runId }, data: { progress: snapshot as unknown as Prisma.InputJsonValue } }));
}

/**
 * Prove the run is alive by touching its row.
 *
 * `updatedAt` is how a restarted server tells a live run from a dead one, and
 * it only moves when a field is written - an empty update leaves it alone.
 * Re-writing the status the row already has is the smallest touch that works;
 * the `status: 'running'` guard makes a beat queued after the final update a
 * no-op instead of resurrecting a finished row.
 */
function persistHeartbeat(runId: string): void {
  enqueuePersist(runId, () => prisma.discoveryRun.updateMany({ where: { id: runId, status: 'running' }, data: { status: 'running' } }));
}

/**
 * A failed run's short, safe summary.
 *
 * `DiscoveryRun.error` is read by the browser, so it must not carry a driver
 * message - a missing column once reached the UI as raw Prisma text. The full
 * error still goes to the log; the row keeps a stable code the page can
 * explain in its own words.
 */
/**
 * Another search for this profile is running in this process (scheduled
 * automation discovery, or a second manual search). The per-profile lock in
 * searchRunState.ts is the only thing being refused; the run itself is fine
 * and should be retried once the lock frees, not marked failed.
 */
export const isSearchBusyError = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === 'SEARCH_BUSY' ||
  /already running for this profile/i.test(error instanceof Error ? error.message : String(error));

export function summarizeRunError(error: unknown): { code: string; message: string } {
  if (isSearchBusyError(error)) {
    return { code: 'SEARCH_BUSY', message: 'Another search is already running for this profile.' };
  }
  const text = error instanceof Error ? error.message : String(error);
  if (
    /P2021|P2022|does not exist in the current database|column .* does not exist|relation .* does not exist|table .* does not exist/i.test(
      text,
    )
  ) {
    return {
      code: 'DB_SCHEMA_MISMATCH',
      message: 'The database is missing a table or column this version of the app expects.',
    };
  }
  if (
    /P1001|P1002|P1008|P1017|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|connection (refused|closed|terminated|timed out)/i.test(
      text,
    )
  ) {
    return { code: 'DB_UNAVAILABLE', message: 'The database could not be reached.' };
  }
  return { code: 'SEARCH_FAILED', message: 'The search stopped before it finished.' };
}

/**
 * Progress is persisted in batches: after this many finished boards...
 *
 * Every write stores the whole progress snapshot (the board list grows all
 * run), so writing after every company made the payload grow quadratically.
 * Batching cuts the writes by an order of magnitude; a crash loses at most
 * one batch, and the resumed run re-reads those companies from the catalog.
 */
const PROGRESS_FLUSH_BOARDS = 20;
/** ...or after this long, whichever comes first. */
const PROGRESS_FLUSH_MS = 5_000;

async function execute(runId: string, profileId: string, params: FindRunParams, completedBoards: BoardOutcome[]): Promise<void> {
  liveRuns.add(runId);
  let latest: SearchProgressSnapshot | null = null;
  let pendingBoards = 0;
  let flushTimer: NodeJS.Timeout | undefined;
  let lastRowWriteAt = Date.now();

  // A single company read can take minutes, and a restart kills the run
  // without touching its row. The heartbeat is what lets the next process
  // tell a live run from a dead one quickly, through updatedAt. A progress
  // write moves updatedAt too, so a beat is only written when none has.
  const heartbeat = setInterval(() => {
    if (Date.now() - lastRowWriteAt < HEARTBEAT_MS) return;
    persistHeartbeat(runId);
    lastRowWriteAt = Date.now();
  }, HEARTBEAT_MS);
  heartbeat.unref();

  /** Persist the boards accumulated since the last write, if any. */
  const flushProgress = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (!latest || pendingBoards === 0) return;
    persistProgress(runId, latest);
    pendingBoards = 0;
    lastRowWriteAt = Date.now();
  };

  const scheduleFlush = () => {
    if (flushTimer) return;
    flushTimer = setTimeout(flushProgress, PROGRESS_FLUSH_MS);
    flushTimer.unref();
  };

  /** Wait for every queued write, so a final status never races a progress write. */
  const drainWrites = async () => {
    const chain = persistChains.get(runId);
    persistChains.delete(runId);
    await chain?.catch(() => {});
  };

  try {
    // The row can be interrupted between the worker's query and this call;
    // never start (or restart) a run that is no longer running.
    const row = await prisma.discoveryRun.findUnique({ where: { id: runId }, select: { status: true } });
    if (row?.status !== 'running') {
      logger.debug({ runId, status: row?.status }, '[find] run is no longer running; not starting it');
      return;
    }
    const opts: FindJobsOptions = {
      ...params,
      completedBoards,
      onProgress: (snapshot) => {
        latest = snapshot;
        pendingBoards++;
        if (pendingBoards >= PROGRESS_FLUSH_BOARDS) flushProgress();
        else scheduleFlush();
      },
    };
    const report: JobSearchReport = await findJobs(profileId, opts);
    clearInterval(heartbeat);
    flushProgress();
    await drainWrites();
    const lastSnapshot = latest as SearchProgressSnapshot | null;
    await prisma.discoveryRun.update({
      where: { id: runId },
      data: {
        status: 'done',
        report: report as unknown as Prisma.InputJsonValue,
        ...(lastSnapshot ? { progress: { ...lastSnapshot, phase: 'done' } as unknown as Prisma.InputJsonValue } : {}),
        finishedAt: new Date(),
      },
    });
  } catch (error) {
    // The failure itself must not fail the handler: a second throw here used
    // to escape as an unhandled rejection and take the whole server down.
    clearInterval(heartbeat);
    flushProgress();
    await drainWrites().catch(() => {});
    if (isSearchBusyError(error)) {
      // Not a failure: another search for this profile holds the in-process
      // lock (scheduled automation discovery runs in this same worker).
      // Leave the row 'running' and touch it so it is not flipped to
      // 'interrupted' as stale; liveRuns is cleared in finally, so the
      // worker's next poll retries this run until the lock frees.
      logger.warn({ runId, profileId }, '[find] run waiting: another search is already running for this profile');
      await prisma.discoveryRun.updateMany({
        where: { id: runId, status: 'running' },
        data: { status: 'running' },
      }).catch(() => {});
      return;
    }
    const summary = summarizeRunError(error);
    logger.error({ err: error, runId, code: summary.code }, 'Find run failed');
    await prisma.discoveryRun.update({
      where: { id: runId },
      data: { status: 'failed', error: summary.message, errorCode: summary.code, finishedAt: new Date() },
    }).catch(() => {});
  } finally {
    clearInterval(heartbeat);
    if (flushTimer) clearTimeout(flushTimer);
    liveRuns.delete(runId);
    // Let the last queued writes land before the row is done with.
    await drainWrites();
  }
}

/**
 * Start a find run, or return the one already running for this profile.
 * With `resume`, the newest interrupted/failed run's finished boards are
 * reused and its stored params are what the new run executes.
 *
 * The running DiscoveryRun row is the lock. Check-then-create runs inside a
 * transaction holding a per-profile advisory lock, so two server processes
 * cannot both see "no running row" and start one each.
 */
export async function startFindRun(
  profileId: string,
  body: { resume?: boolean } & FindRunParams,
) {
  let params = asParams(body);
  let completedBoards: BoardOutcome[] = [];
  let resumeOf: string | null = null;

  const run = await prisma.$transaction(async (tx) => {
    // Cast to text: the function returns void, which Prisma cannot deserialize.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${profileId})::bigint)::text`;
    const running = await tx.discoveryRun.findFirst({
      where: { profileId, kind: 'find', status: 'running' },
      orderBy: { createdAt: 'desc' },
    });
    if (running) {
      // Never interrupt a fresh run because this process has not seen it:
      // another server may be executing it. Only a stale row is leftovers.
      if (!isStaleRun(running)) return running;
      await tx.discoveryRun.update({
        where: { id: running.id },
        data: { status: 'interrupted', finishedAt: new Date() },
      });
    }

    if (body.resume) {
      const prior = await tx.discoveryRun.findFirst({
        where: { profileId, kind: 'find', status: { in: ['interrupted', 'failed'] } },
        orderBy: { createdAt: 'desc' },
      });
      if (prior) {
        params = asParams(prior.params);
        completedBoards = boardsOf(prior.progress);
        resumeOf = prior.id;
      }
    }

    return tx.discoveryRun.create({
      data: {
        profileId,
        kind: 'find',
        status: 'running',
        params: params as unknown as Prisma.InputJsonValue,
        // Boards finished by an earlier attempt, carried into this run: the
        // worker reads them back out of progress when it picks the run up.
        ...(completedBoards.length ? { progress: { boards: completedBoards } as unknown as Prisma.InputJsonValue } : {}),
        resumeOf,
      },
    });
  });

  // The run is executed by the worker runtime (startRunningFindRuns), not by
  // this request's process, so an API restart never kills the search.
  return run;
}

/**
 * Execute every running find run this process is not already executing.
 *
 * The worker runtime calls this, and the database lease makes it the only
 * executor. A run left 'running' by a restarted process is picked up here and
 * resumes from the boards saved in its progress, so a restart pauses a search
 * for seconds instead of losing it.
 */
export async function startRunningFindRuns(): Promise<void> {
  const runs = await prisma.discoveryRun.findMany({
    where: { kind: 'find', status: 'running', id: { notIn: [...liveRuns] } },
    orderBy: { createdAt: 'asc' },
  });
  for (const run of runs) {
    // execute() claims the id in liveRuns synchronously, so the next pass
    // cannot start the same run twice.
    void execute(run.id, run.profileId, asParams(run.params), boardsOf(run.progress)).catch((error) => {
      logger.error({ err: error, runId: run.id }, '[find] run failed outside its own handler');
    });
  }
}

/** The newest run for this profile; a stale 'running' row nobody owns is interrupted. */
export async function latestFindRun(profileId: string) {
  const run = await prisma.discoveryRun.findFirst({
    where: { profileId, kind: 'find' },
    orderBy: { createdAt: 'desc' },
  });
  if (run?.status === 'running' && !liveRuns.has(run.id) && isStaleRun(run)) {
    // Best effort: a status read should still answer if this opportunistic
    // status flip loses a race with another process (P2025) or the write
    // pool is busy under a running search.
    try {
      return await prisma.discoveryRun.update({
        where: { id: run.id },
        data: { status: 'interrupted', finishedAt: new Date() },
      });
    } catch {
      return run;
    }
  }
  return run;
}

/**
 * Boot: interrupt 'running' rows that are clearly dead.
 *
 * Only stale rows are touched. In a multi-process deployment another server may
 * still be executing a fresh run, so "this process just started" is not proof
 * that every running row is dead.
 */
export async function interruptStaleFindRuns(): Promise<void> {
  await prisma.discoveryRun.updateMany({
    where: { kind: 'find', status: 'running', updatedAt: { lt: new Date(Date.now() - RUN_STALE_MS) } },
    data: { status: 'interrupted', finishedAt: new Date() },
  });
}
