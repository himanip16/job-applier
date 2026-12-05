import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  settings: vi.fn(), worker: vi.fn(), stop: vi.fn(), scheduler: vi.fn(),
  schema: vi.fn(), reconcile: vi.fn(), profiles: vi.fn(), rescore: vi.fn(),
}));
vi.mock('../src/lib/db.js', () => ({ prisma: { profile: { findMany: mocks.profiles } } }));
vi.mock('../src/lib/logger.js', () => ({ logger: { info: vi.fn(), error: vi.fn() } }));
vi.mock('../src/lib/schemaCheck.js', () => ({ schemaProblem: mocks.schema }));
vi.mock('../src/lib/secrets.js', () => ({ loadSettings: mocks.settings }));
vi.mock('../src/lib/scheduler.js', () => ({ startScheduler: mocks.scheduler }));
vi.mock('../src/engine/leadSync.js', () => ({ reconcileLeads: mocks.reconcile }));
vi.mock('../src/discovery/rescoring/lexicalRescoring.js', () => ({ rescoreLexically: mocks.rescore }));
vi.mock('../src/automation/workerRuntime.js', () => ({ startApplicationWorker: mocks.worker }));
const { prepareRuntime, startBackgroundWork } = await import('../src/app/startup.js');

beforeEach(() => {
  vi.clearAllMocks();
  mocks.schema.mockResolvedValue(null);
  mocks.settings.mockResolvedValue(1);
  mocks.reconcile.mockResolvedValue({});
  mocks.profiles.mockResolvedValue([]);
  mocks.worker.mockReturnValue(mocks.stop);
});

describe('API worker startup', () => {
  it('loads settings before starting the queue worker and exposes its cleanup', async () => {
    await prepareRuntime();
    expect(mocks.settings).toHaveBeenCalledOnce();
    expect(mocks.worker).not.toHaveBeenCalled();
    const stop = startBackgroundWork();
    expect(mocks.worker).toHaveBeenCalledOnce();
    expect(mocks.scheduler).toHaveBeenCalledOnce();
    stop();
    expect(mocks.stop).toHaveBeenCalledOnce();
  });
});
