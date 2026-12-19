import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  acquire: vi.fn(), renew: vi.fn(), assert: vi.fn(), recover: vi.fn(), pump: vi.fn(),
  due: vi.fn(), process: vi.fn(), finish: vi.fn(), outbox: vi.fn(), findRun: vi.fn(), findRuns: vi.fn(), queued: vi.fn(),
  staleSubmits: vi.fn(),
}));
vi.mock('../src/lib/db.js', () => ({ prisma: {
  automationRun: { findFirst: mocks.findRun },
  application: { updateMany: mocks.staleSubmits },
} }));
vi.mock('../src/lib/logger.js', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('../src/automation/workerLease.js', () => ({ acquireWorker: mocks.acquire, renewWorker: mocks.renew, assertWorker: mocks.assert }));
vi.mock('../src/engine/queue.js', () => ({ pumpQueue: mocks.pump, recoverInterruptedRuns: mocks.recover, onApplicationQueued: mocks.queued }));
vi.mock('../src/engine/outbox.js', () => ({ deliverOutboxEvents: mocks.outbox }));
vi.mock('../src/automation/service.js', () => ({ enqueueDueSchedules: mocks.due, processAutomationRun: mocks.process, finishDispatchedRuns: mocks.finish }));
vi.mock('../src/discovery/findRun.js', () => ({ startRunningFindRuns: mocks.findRuns }));
const { startApplicationWorker } = await import('../src/automation/workerRuntime.js');
const { tryTake, give } = await import('../src/engine/slots.js');

let stop: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  for (const mock of Object.values(mocks)) mock.mockReset().mockResolvedValue(undefined);
  mocks.acquire.mockResolvedValue(true);
  mocks.renew.mockResolvedValue(true);
  mocks.recover.mockResolvedValue(0);
  mocks.staleSubmits.mockResolvedValue({ count: 0 });
  mocks.findRun.mockResolvedValue({ id: 'run-1' });
  mocks.queued.mockReturnValue(vi.fn());
});
afterEach(() => { stop?.(); vi.useRealTimers(); });

describe('application worker runtime', () => {
  it('recovers and drains queued applications and automation runs without a separate worker command', async () => {
    stop = startApplicationWorker(vi.fn());
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.recover).toHaveBeenCalledOnce();
    expect(mocks.pump).toHaveBeenCalledTimes(2);
    expect(mocks.due).toHaveBeenCalledOnce();
    expect(mocks.process).toHaveBeenCalledWith('run-1');
    expect(mocks.finish).toHaveBeenCalledOnce();
    expect(mocks.outbox).toHaveBeenCalledOnce();
    expect(mocks.findRuns).toHaveBeenCalledOnce();
  });

  it('waits for the previous owner to expire before recovering or processing anything', async () => {
    mocks.acquire.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    stop = startApplicationWorker(vi.fn());
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.recover).not.toHaveBeenCalled();
    expect(mocks.pump).not.toHaveBeenCalled();
    expect(mocks.due).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.recover).toHaveBeenCalledOnce();
    expect(mocks.pump).toHaveBeenCalled();
  });

  it('keeps renewing during slow recovery and does not run jobs until recovery finishes', async () => {
    let complete!: (count: number) => void;
    mocks.recover.mockImplementation(() => new Promise<number>(resolve => { complete = resolve; }));
    stop = startApplicationWorker(vi.fn());
    await vi.advanceTimersByTimeAsync(65_000);
    expect(mocks.renew).toHaveBeenCalledTimes(3);
    expect(mocks.pump).not.toHaveBeenCalled();
    expect(mocks.due).not.toHaveBeenCalled();
    complete(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.pump).toHaveBeenCalled();
  });

  it('keeps the queue and heartbeat moving during long discovery without overlapping discovery runs', async () => {
    let complete!: () => void;
    mocks.process.mockImplementation(() => new Promise<void>(resolve => { complete = resolve; }));
    stop = startApplicationWorker(vi.fn());
    await vi.advanceTimersByTimeAsync(65_000);
    expect(mocks.process).toHaveBeenCalledOnce();
    expect(mocks.renew).toHaveBeenCalledTimes(3);
    expect(mocks.pump).toHaveBeenCalledTimes(14);
    expect(mocks.finish).toHaveBeenCalledTimes(13);
    complete();
  });

  it.each(['expired', 'database error'])('stops all polling and exits on renewal failure: %s', async reason => {
    if (reason === 'expired') mocks.renew.mockResolvedValue(false);
    else mocks.renew.mockRejectedValue(new Error('database unavailable'));
    const exit = vi.fn();
    stop = startApplicationWorker(exit);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(exit).toHaveBeenCalledOnce();
    const calls = mocks.pump.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.pump).toHaveBeenCalledTimes(calls);
    expect(mocks.acquire).toHaveBeenCalledOnce();
  });

  it('retries transient polling failures without abandoning the queue', async () => {
    mocks.acquire.mockRejectedValueOnce(new Error('database unavailable'));
    mocks.pump.mockRejectedValueOnce(new Error('temporary failure'));
    stop = startApplicationWorker(vi.fn());
    await vi.advanceTimersByTimeAsync(15_000);
    expect(mocks.recover).toHaveBeenCalledOnce();
    expect(mocks.pump.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('stops timers and cannot start processing when an outstanding recovery finishes after shutdown', async () => {
    let complete!: (count: number) => void;
    mocks.recover.mockImplementation(() => new Promise<number>(resolve => { complete = resolve; }));
    stop = startApplicationWorker(vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    stop();
    complete(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.pump).not.toHaveBeenCalled();
    expect(mocks.process).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('picks up queued jobs immediately when a slot is freed or a job is enqueued', async () => {
    stop = startApplicationWorker(vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.pump).toHaveBeenCalledOnce();
    expect(tryTake('finished')).toBe(true);
    give('finished');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.pump).toHaveBeenCalledTimes(2);
    const queued = mocks.queued.mock.calls[0]![0] as () => void;
    queued();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.pump).toHaveBeenCalledTimes(3);
    stop();
    queued();
    expect(tryTake('after-stop')).toBe(true);
    give('after-stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.pump).toHaveBeenCalledTimes(3);
  });

  it('does another pass if a slot becomes free during a queue query', async () => {
    let complete!: () => void;
    mocks.pump.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
    stop = startApplicationWorker(vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.pump).toHaveBeenCalledOnce();
    expect(tryTake('finishing')).toBe(true);
    give('finishing');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.pump).toHaveBeenCalledOnce();
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.pump).toHaveBeenCalledTimes(2);
  });
});
