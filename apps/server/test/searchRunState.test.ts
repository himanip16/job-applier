import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireSearchLock,
  clearStaleSearchLocks,
  finishSearchProgress,
  releaseSearchLock,
  searchProgress,
  startSearchProgress,
} from '../src/discovery/searchRunState.js';

/**
 * The process-wide state behind a search: the per-profile lock and the
 * progress the page polls. Both outlive one run, so their lifecycle is
 * worth pinning down on its own.
 */
describe('search run state', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });

  afterEach(() => {
    releaseSearchLock('p1');
    releaseSearchLock('p2');
    vi.useRealTimers();
  });

  it('refuses a second search while the first holds the lock', () => {
    acquireSearchLock('p1');
    expect(() => acquireSearchLock('p1')).toThrow(/already running/i);
  });

  it('keeps different profiles independent', () => {
    acquireSearchLock('p1');
    expect(() => acquireSearchLock('p2')).not.toThrow();
  });

  it('clears a stale lock instead of blocking forever', () => {
    acquireSearchLock('p1');
    vi.advanceTimersByTime(30 * 60 * 1000);
    expect(() => acquireSearchLock('p1')).not.toThrow();
  });

  it('releases the lock after a run, and a second release is harmless', () => {
    acquireSearchLock('p1');
    releaseSearchLock('p1');
    releaseSearchLock('p1');
    expect(() => acquireSearchLock('p1')).not.toThrow();
  });

  it('drops only the locks past their ttl at boot', () => {
    acquireSearchLock('p1');
    vi.advanceTimersByTime(30 * 60 * 1000 - 1);
    acquireSearchLock('p2'); // fresh, one ms before p1 expires
    vi.advanceTimersByTime(1);
    clearStaleSearchLocks();
    // p1's lock is gone, so it can start; p2 still holds its own.
    expect(() => acquireSearchLock('p1')).not.toThrow();
    expect(() => acquireSearchLock('p2')).toThrow(/already running/i);
  });

  it('publishes progress until the run finishes it', () => {
    const progress = startSearchProgress('p1', 3);
    expect(searchProgress('p1')).toBe(progress);
    progress.companiesDone = 2;
    progress.reading = ['Acme'];
    finishSearchProgress('p1');
    expect(searchProgress('p1')).toMatchObject({ phase: 'done', reading: [], companiesDone: 2 });
    expect(searchProgress('p1')?.finishedAt).toBeTruthy();
    // Finishing twice must not move the timestamp or reopen the run.
    finishSearchProgress('p1');
    expect(searchProgress('p1')?.phase).toBe('done');
  });

  it('has no progress for a profile that never searched', () => {
    expect(searchProgress('p2')).toBeNull();
  });
});
