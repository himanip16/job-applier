import { prisma, Prisma } from '../lib/db.js';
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
/** Serializes progress writes per run so they land in order. */
const persistChains = new Map<string, Promise<void>>();

/**
 * A 'running' row untouched for this long is leftovers from a dead process,
 * not a live search: the search itself is capped at 20 minutes and progress is
 * written as companies finish. Until then another process may own it.
 */
const RUN_STALE_MS = 25 * 60_000;

const isStaleRun = (run: { updatedAt: Date }, now = Date.now()): boolean =>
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

function persistProgress(runId: string, snapshot: SearchProgressSnapshot): void {
  const chain = (persistChains.get(runId) ?? Promise.resolve())
    .then(() => prisma.discoveryRun.update({ where: { id: runId }, data: { progress: snapshot as unknown as Prisma.InputJsonValue } }))
    .then(() => undefined)
    .catch(() => {});
  persistChains.set(runId, chain);
}

async function execute(runId: string, profileId: string, params: FindRunParams, completedBoards: BoardOutcome[]): Promise<void> {
  liveRuns.add(runId);
  let latest: SearchProgressSnapshot | null = null;
  try {
    const opts: FindJobsOptions = {
      ...params,
      completedBoards,
      onProgress: (snapshot) => {
        latest = snapshot;
        persistProgress(runId, snapshot);
      },
    };
    const report: JobSearchReport = await findJobs(profileId, opts);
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
    await prisma.discoveryRun.update({
      where: { id: runId },
      data: { status: 'failed', error: (error as Error).message, finishedAt: new Date() },
    }).catch(() => {});
  } finally {
    liveRuns.delete(runId);
    // Let the last queued progress write land before the row is done with.
    const chain = persistChains.get(runId);
    persistChains.delete(runId);
    await chain?.catch(() => {});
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

  const { run, started } = await prisma.$transaction(async (tx) => {
    // Cast to text: the function returns void, which Prisma cannot deserialize.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${profileId})::bigint)::text`;
    const running = await tx.discoveryRun.findFirst({
      where: { profileId, kind: 'find', status: 'running' },
      orderBy: { createdAt: 'desc' },
    });
    if (running) {
      // Never interrupt a fresh run because this process has not seen it:
      // another server may be executing it. Only a stale row is leftovers.
      if (!isStaleRun(running)) return { run: running, started: false };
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

    const created = await tx.discoveryRun.create({
      data: { profileId, kind: 'find', status: 'running', params: params as unknown as Prisma.InputJsonValue, resumeOf },
    });
    return { run: created, started: true };
  });

  if (started) {
    // Background work is never awaited, so its rejection has no owner. Without
    // this catch an unhandled rejection kills the process and every API call
    // 500s until it restarts.
    void execute(run.id, profileId, params, completedBoards).catch((error) => {
      console.error('[find] run failed outside its own handler', error);
    });
  }
  return run;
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
