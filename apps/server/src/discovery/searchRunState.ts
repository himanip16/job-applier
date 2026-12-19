/**
 * Process-wide state for search runs.
 *
 * Two things live here, both shared across the server:
 *  - the per-profile lock that stops two searches for one person at once,
 *  - the progress of the latest search, which the discover page polls.
 *
 * The lock here is a same-process fast guard. The cross-process lock is the
 * 'running' DiscoveryRun row (findRun.ts), which is what two server processes
 * sharing a database contend on.
 *
 * Keeping them out of findJobs.ts means the search logic no longer owns the
 * lifetime of these maps, and boot can clear a stale lock without importing
 * the whole search.
 */

/**
 * How far a running search has got, so the page can show jobs as they are
 * saved instead of a spinner for the whole run.
 */
export interface SearchProgress {
  phase: 'reading' | 'scoring' | 'done';
  startedAt: string;
  finishedAt?: string;
  companiesTotal: number;
  companiesDone: number;
  /** Companies being read right now. */
  reading: string[];
  newLeads: number;
}

/** TTL for in-memory search locks to prevent stale locks from hanging forever. */
const SEARCH_LOCK_TTL_MS = 30 * 60 * 1000; // 30 minutes

/** Track active searches to prevent concurrent runs for the same profile. */
const activeSearchesByProfile = new Map<string, number>(); // profileId -> timestamp

/** The latest search per profile: running, or the last one finished. */
const progressByProfile = new Map<string, SearchProgress>();

type Log = (message: string) => void;

/**
 * Take the search lock for a profile, clearing one older than the TTL.
 * Throws when a live search already holds it.
 */
export function acquireSearchLock(profileId: string, log: Log = () => {}): void {
  const now = Date.now();
  const existingLock = activeSearchesByProfile.get(profileId);
  if (existingLock && now - existingLock < SEARCH_LOCK_TTL_MS) {
    const heldFor = Math.round((now - existingLock) / 1000);
    log(`search refused: profile ${profileId} already has a search running (lock held ${heldFor}s, ttl ${SEARCH_LOCK_TTL_MS / 1000}s)`);
    // Coded so background-run handling (findRun.ts) can tell a busy profile
    // apart from a real failure and retry instead of failing the run.
    const busy = new Error('A search is already running for this profile. Please wait for it to complete.') as Error & { code?: string };
    busy.code = 'SEARCH_BUSY';
    throw busy;
  }
  // Clear a stale lock from a run that crashed or hung past the TTL.
  if (existingLock) {
    log(`clearing stale search lock for profile ${profileId} (held ${Math.round((now - existingLock) / 1000)}s, past the ${SEARCH_LOCK_TTL_MS / 1000}s ttl)`);
  }
  activeSearchesByProfile.set(profileId, now);
}

/** Release the lock a finished search held. */
export function releaseSearchLock(profileId: string): void {
  activeSearchesByProfile.delete(profileId);
}

/**
 * Clear stale in-memory search locks.
 * Called on server startup to ensure no locks remain from a crashed process.
 */
export function clearStaleSearchLocks(): void {
  const now = Date.now();
  for (const [profileId, timestamp] of activeSearchesByProfile.entries()) {
    if (now - timestamp >= SEARCH_LOCK_TTL_MS) {
      activeSearchesByProfile.delete(profileId);
    }
  }
}

/** The latest search for this profile: running, or the last one finished. */
export const searchProgress = (profileId: string): SearchProgress | null => progressByProfile.get(profileId) ?? null;

/** Publish the progress of a search that is starting, and return it to update. */
export function startSearchProgress(profileId: string, companiesTotal: number): SearchProgress {
  const progress: SearchProgress = {
    phase: 'reading',
    startedAt: new Date().toISOString(),
    companiesTotal,
    companiesDone: 0,
    reading: [],
    newLeads: 0,
  };
  progressByProfile.set(profileId, progress);
  return progress;
}

/** Mark the profile's progress finished, if a run left it open. */
export function finishSearchProgress(profileId: string): void {
  const progress = progressByProfile.get(profileId);
  if (!progress || progress.phase === 'done') return;
  progress.phase = 'done';
  progress.reading = [];
  progress.finishedAt = new Date().toISOString();
}
