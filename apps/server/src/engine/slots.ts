/**
 * How many applications are being driven at once.
 *
 * A slot is a browser tab actively filling a form. A run waiting on you - a
 * question, the review gate, a wall you have to clear - is not using its slot,
 * so it gives it back for the length of the wait and the next queued job starts
 * in another tab. Without that, a single run parked on a question held up
 * every application behind it, however many slots there were.
 *
 * Parallel tabs in one headed window are safe because Playwright turns on
 * Chromium's focus emulation for every page: a background tab still believes
 * it has focus, which is what comboboxes and blur-validation check.
 */
import { logger } from '../lib/logger.js';

export const CONCURRENCY = Math.max(1, Number(process.env.RUN_CONCURRENCY) || 10);

const holding = new Set<string>();
/** Runs coming back from a wait. Served before new jobs, so a half-filled form is never starved. */
const resuming: Array<{ id: string; go: () => void }> = [];
let onFree: () => void = () => {};

/** The queue's hook for starting the next job when a slot opens. */
export function whenSlotFrees(fn: () => void): () => void {
  onFree = fn;
  return () => { if (onFree === fn) onFree = () => {}; };
}

/** Take a slot for a new run if one is free. */
export function tryTake(applicationId: string): boolean {
  if (holding.size >= CONCURRENCY) {
    logger.debug({ applicationId, holding: holding.size, concurrency: CONCURRENCY }, '[slots] No slot free');
    return false;
  }
  holding.add(applicationId);
  logger.debug({ applicationId, holding: holding.size, concurrency: CONCURRENCY }, '[slots] Slot taken');
  return true;
}

/** Give a slot back. Safe to call for a run that is not holding one. */
export function give(applicationId: string, notify = true): void {
  if (!holding.delete(applicationId)) return;
  logger.debug({ applicationId, holding: holding.size, waiting: resuming.length }, '[slots] Slot released');
  const next = resuming.shift();
  if (next) {
    holding.add(next.id);
    logger.debug({ applicationId: next.id, holding: holding.size }, '[slots] Handing the slot to a resuming run');
    next.go();
    return;
  }
  // Failed queue claims release reservations without creating a retry loop.
  if (notify) onFree();
}

function reclaim(applicationId: string): Promise<void> {
  if (tryTake(applicationId)) return Promise.resolve();
  logger.debug({ applicationId, waiting: resuming.length }, '[slots] Run waiting for a slot to resume');
  return new Promise((go) => resuming.push({ id: applicationId, go }));
}

/**
 * Take a slot for browser work after a non-browser phase that never held one.
 *
 * Resume tailoring is LLM work, so the queue runs it before taking a slot at
 * all; when it finishes, this claims the slot the runner is about to drive.
 * Like a run returning from a human wait, it queues ahead of new admissions:
 * `give()` hands freed slots to resuming runs before notifying the pump.
 */
export function acquireSlot(applicationId: string): Promise<void> {
  return reclaim(applicationId);
}

/**
 * Wait on a person without holding a slot.
 *
 * Once the wait ends, the run takes a slot back before it touches the page
 * again. A wait that ends in an error (the tab closed) does not: the run is
 * over, and queueing for a slot just to exit would hold it up for nothing.
 */
export async function whileWaitingOnHuman<T>(applicationId: string, wait: Promise<T>): Promise<T> {
  logger.info({ applicationId, holding: holding.size }, '[slots] Releasing slot while waiting on a human');
  give(applicationId);
  const value = await wait;
  logger.info({ applicationId }, '[slots] Human wait finished; reclaiming a slot');
  await reclaim(applicationId);
  return value;
}

export function runningIds(): string[] {
  return [...holding];
}

/**
 * Wait until all slots are free (no applications are actively running).
 * Used during graceful shutdown to ensure in-flight submissions complete.
 */
export async function waitForIdle(timeoutMs: number): Promise<void> {
  if (holding.size === 0) return;
  const startTime = Date.now();
  while (holding.size > 0) {
    if (Date.now() - startTime > timeoutMs) {
      throw new Error(`Timeout waiting for idle after ${timeoutMs}ms; ${holding.size} applications still running`);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
