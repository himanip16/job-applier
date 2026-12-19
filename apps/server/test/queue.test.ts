import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  candidates: vi.fn(), update: vi.fn(), result: vi.fn(), run: vi.fn(),
  assert: vi.fn(), tailor: vi.fn(), retry: vi.fn(), sync: vi.fn(), error: vi.fn(), killSwitch: vi.fn(),
}));
vi.mock('../src/lib/db.js', () => ({ prisma: {
  application: { findMany: mocks.candidates, updateMany: mocks.update, findUnique: mocks.result },
  emergencyKillSwitch: { findFirst: mocks.killSwitch },
} }));
vi.mock('../src/engine/runner.js', () => ({ runApplication: mocks.run }));
vi.mock('../src/engine/leadSync.js', () => ({ syncLead: mocks.sync }));
vi.mock('../src/resume/applicationResumeService.js', () => ({ prepareApplicationResume: mocks.tailor }));
vi.mock('../src/engine/applicationReliability.js', () => ({ scheduleRetry: mocks.retry }));
vi.mock('../src/automation/workerLease.js', () => ({ assertWorker: mocks.assert, workerId: 'worker' }));
vi.mock('../src/lib/logger.js', () => ({ logger: { error: mocks.error, info: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

// Use real slot accounting: leaked slots must prevent the next application
// from starting for these tests to detect the regression.
const { pumpQueue, activeRuns, PREP_CONCURRENCY } = await import('../src/engine/queue.js');
const { CONCURRENCY, runningIds, whileWaitingOnHuman } = await import('../src/engine/slots.js');
const application = (id: string, tailorRequested = false) => ({ id, profileId: 'same-person', tailorRequested });

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset().mockResolvedValue(undefined);
  mocks.candidates.mockResolvedValue([application('first')]);
  mocks.update.mockResolvedValue({ count: 1 });
  mocks.result.mockResolvedValue({ status: 'NEEDS_HUMAN', nextRetryAt: null });
});

async function expectNextApplicationToRun() {
  mocks.candidates.mockResolvedValue([application('next')]);
  await pumpQueue();
  await vi.waitFor(() => {
    expect(mocks.run).toHaveBeenCalledWith('next', expect.any(AbortSignal));
    expect(activeRuns()).toEqual([]);
    expect(runningIds()).toEqual([]);
  });
}

describe('application queue capacity', () => {
  it('fills all available slots with applications from the same profile', async () => {
    let finish!: () => void;
    const work = new Promise<void>(resolve => { finish = resolve; });
    mocks.run.mockReturnValue(work);
    mocks.candidates.mockResolvedValue(Array.from({ length: CONCURRENCY + 2 }, (_, i) => application(`job-${i}`)));
    try {
      await pumpQueue();
      await vi.waitFor(() => {
        expect(mocks.run).toHaveBeenCalledTimes(CONCURRENCY);
        expect(runningIds()).toHaveLength(CONCURRENCY);
      });
      await pumpQueue();
      expect(mocks.run).toHaveBeenCalledTimes(CONCURRENCY);
    } finally {
      finish();
      await vi.waitFor(() => expect(activeRuns()).toEqual([]));
    }
  });

  it('uses a released slot even with a full batch waiting for human input', async () => {
    let answer!: () => void;
    const human = new Promise<void>(resolve => { answer = resolve; });
    mocks.run.mockImplementation((id: string) => whileWaitingOnHuman(id, human));
    mocks.candidates.mockResolvedValue(Array.from({ length: CONCURRENCY }, (_, i) => application(`waiting-${i}`)));
    try {
      await pumpQueue();
      await vi.waitFor(() => expect(activeRuns()).toHaveLength(CONCURRENCY));
      await vi.waitFor(() => expect(runningIds()).toEqual([]));
      mocks.run.mockResolvedValue(undefined);
      mocks.candidates.mockResolvedValue([application('next')]);
      await pumpQueue();
      await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledWith('next', expect.any(AbortSignal)));
    } finally {
      answer();
      await vi.waitFor(() => expect(activeRuns()).toEqual([]));
      expect(runningIds()).toEqual([]);
    }
  });

  it('returns slots after failed claims and keeps polling after the database recovers', async () => {
    mocks.update.mockRejectedValue(new Error('database unavailable'));
    for (let i = 0; i <= CONCURRENCY; i++) {
      await expect(pumpQueue()).rejects.toThrow('database unavailable');
      expect(runningIds()).toEqual([]);
    }
    expect(mocks.run).not.toHaveBeenCalled();
    mocks.update.mockResolvedValue({ count: 1 });
    await expectNextApplicationToRun();
  });

  it.each(['read', 'write'])('releases the profile and slot when cleanup %s fails', async failure => {
    if (failure === 'read') {
      mocks.result.mockResolvedValueOnce({ status: 'NEEDS_HUMAN' })
        .mockRejectedValueOnce(new Error('cleanup unavailable'));
    } else {
      mocks.update.mockResolvedValueOnce({ count: 1 })
        .mockRejectedValueOnce(new Error('cleanup unavailable'));
    }
    await pumpQueue();
    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalledWith(
      expect.objectContaining({ applicationId: 'first' }), 'Application execution failed',
    ));
    expect(activeRuns()).toEqual([]);
    expect(runningIds()).toEqual([]);
    await expectNextApplicationToRun();
  });

  it('does not execute an application whose claim belongs to another worker', async () => {
    mocks.update.mockResolvedValueOnce({ count: 0 });
    await pumpQueue();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(runningIds()).toEqual([]);
    await expectNextApplicationToRun();
  });

  it('tailors without holding a browser slot, then takes one for the runner', async () => {
    let finishTailor!: (value: { tailoredResumeId: string; reused: boolean }) => void;
    const tailoringWork = new Promise<{ tailoredResumeId: string; reused: boolean }>(resolve => { finishTailor = resolve; });
    mocks.tailor.mockReturnValue(tailoringWork);
    mocks.run.mockResolvedValue(undefined);
    mocks.candidates.mockResolvedValue([application('tailor-first', true)]);
    try {
      await pumpQueue();
      await vi.waitFor(() => expect(mocks.tailor).toHaveBeenCalledWith('tailor-first'));
      // Tailoring is model work: the run is active, but no browser slot is held
      // and the runner has not started yet.
      expect(activeRuns()).toEqual(['tailor-first']);
      expect(runningIds()).toEqual([]);
      expect(mocks.run).not.toHaveBeenCalled();

      finishTailor({ tailoredResumeId: 'tr1', reused: false });
      await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledWith('tailor-first', expect.any(AbortSignal)));
      await vi.waitFor(() => {
        expect(activeRuns()).toEqual([]);
        expect(runningIds()).toEqual([]);
      });
    } finally {
      finishTailor({ tailoredResumeId: 'tr1', reused: false });
      await vi.waitFor(() => expect(activeRuns()).toEqual([]));
    }
  });

  it('bounds concurrent preparation to its own lanes (default 2), not the browser slots', async () => {
    expect(PREP_CONCURRENCY).toBe(2);
    const finishes = new Map<string, (value: { tailoredResumeId: string | null; reused: boolean }) => void>();
    mocks.tailor.mockImplementation((id: string) => new Promise(resolve => finishes.set(id, resolve)));
    mocks.run.mockResolvedValue(undefined);
    mocks.candidates.mockResolvedValue([
      application('tailor-1', true), application('tailor-2', true), application('tailor-3', true),
    ]);
    const finishAll = () => { for (const finish of finishes.values()) finish({ tailoredResumeId: null, reused: false }); };
    try {
      await pumpQueue();
      await vi.waitFor(() => expect(mocks.tailor).toHaveBeenCalledTimes(PREP_CONCURRENCY));
      expect(mocks.tailor.mock.calls.map(call => call[0]).sort()).toEqual(['tailor-1', 'tailor-2']);
      expect(runningIds()).toEqual([]);

      finishes.get('tailor-1')!({ tailoredResumeId: null, reused: false });
      finishes.get('tailor-2')!({ tailoredResumeId: null, reused: false });
      await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(activeRuns()).toEqual([]));

      // A lane freed by a finished tailoring lets the next job tailor.
      mocks.candidates.mockResolvedValue([application('tailor-3', true)]);
      await pumpQueue();
      await vi.waitFor(() => expect(mocks.tailor).toHaveBeenCalledWith('tailor-3'));
      expect(runningIds()).toEqual([]);

      finishes.get('tailor-3')!({ tailoredResumeId: null, reused: false });
      await vi.waitFor(() => {
        expect(activeRuns()).toEqual([]);
        expect(runningIds()).toEqual([]);
      });
    } finally {
      finishAll();
      await vi.waitFor(() => expect(activeRuns()).toEqual([]));
      expect(runningIds()).toEqual([]);
    }
  });

  it('prepares resumes while every browser slot is busy, then runs once a slot frees', async () => {
    const running = new Map<string, () => void>();
    const tailoring = new Map<string, (value: { tailoredResumeId: null; reused: false }) => void>();
    mocks.run.mockImplementation((id: string) => {
      if (id.startsWith('tailored-')) return Promise.resolve(undefined);
      return new Promise<void>(resolve => running.set(id, resolve));
    });
    mocks.tailor.mockImplementation((id: string) => new Promise(resolve => tailoring.set(id, resolve)));
    const plain = Array.from({ length: CONCURRENCY }, (_, i) => application(`plain-${i}`));
    mocks.candidates.mockResolvedValue([
      ...plain, application('tailored-a', true), application('tailored-b', true),
    ]);
    try {
      await pumpQueue();
      await vi.waitFor(() => {
        expect(mocks.run).toHaveBeenCalledTimes(CONCURRENCY);
        expect(runningIds()).toHaveLength(CONCURRENCY);
        expect(mocks.tailor).toHaveBeenCalledTimes(2);
      });
      expect(mocks.tailor.mock.calls.map(call => call[0]).sort()).toEqual(['tailored-a', 'tailored-b']);
      expect(runningIds()).not.toContain('tailored-a');

      // Preparation finishes, but no browser tab is free to run on yet.
      for (const finish of tailoring.values()) finish({ tailoredResumeId: null, reused: false });
      await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'tailored-a', status: 'PREPARING', executionOwner: 'worker' },
      })));
      expect(mocks.run).toHaveBeenCalledTimes(CONCURRENCY);

      // One freed tab goes to a prepared run; both prepared runs drain in turn.
      running.get('plain-0')!();
      await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledWith('tailored-a', expect.any(AbortSignal)));
      await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledWith('tailored-b', expect.any(AbortSignal)));
      await vi.waitFor(() => {
        expect(activeRuns()).toEqual(plain.slice(1).map(app => app.id));
        expect(runningIds()).toEqual(plain.slice(1).map(app => app.id));
      });
    } finally {
      for (const finish of tailoring.values()) finish({ tailoredResumeId: null, reused: false });
      for (const finish of running.values()) finish();
      await vi.waitFor(() => {
        expect(activeRuns()).toEqual([]);
        expect(runningIds()).toEqual([]);
      });
    }
  });

  it('executes jobs that need no preparation while the preparation lanes are full', async () => {
    const tailoring = new Map<string, (value: { tailoredResumeId: null; reused: false }) => void>();
    mocks.tailor.mockImplementation((id: string) => new Promise(resolve => tailoring.set(id, resolve)));
    mocks.run.mockResolvedValue(undefined);
    mocks.candidates.mockResolvedValue([
      ...Array.from({ length: PREP_CONCURRENCY }, (_, i) => application(`tailored-${i}`, true)),
      application('plain-next'),
    ]);
    try {
      await pumpQueue();
      await vi.waitFor(() => expect(mocks.tailor).toHaveBeenCalledTimes(PREP_CONCURRENCY));
      await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledWith('plain-next', expect.any(AbortSignal)));
      expect(mocks.run).toHaveBeenCalledTimes(1);

      for (const finish of tailoring.values()) finish({ tailoredResumeId: null, reused: false });
      await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(PREP_CONCURRENCY + 1));
      await vi.waitFor(() => {
        expect(activeRuns()).toEqual([]);
        expect(runningIds()).toEqual([]);
      });
    } finally {
      for (const finish of tailoring.values()) finish({ tailoredResumeId: null, reused: false });
      await vi.waitFor(() => {
        expect(activeRuns()).toEqual([]);
        expect(runningIds()).toEqual([]);
      });
    }
  });

  it('does not abort a run parked on a person, and clears the timer when the run ends', async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const work = new Promise<void>(resolve => { finish = resolve; });
      let signal!: AbortSignal;
      mocks.run.mockImplementation((_id: string, runSignal: AbortSignal) => {
        signal = runSignal;
        return work;
      });
      // First read: the parked check while waiting. Later reads: a run that
      // would be aborted if the timer outlived it.
      mocks.result
        .mockResolvedValueOnce({ status: 'NEEDS_HUMAN' })
        .mockResolvedValue({ status: 'FILLING', nextRetryAt: null });

      await pumpQueue();
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(signal.aborted).toBe(false);

      finish();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      expect(signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
