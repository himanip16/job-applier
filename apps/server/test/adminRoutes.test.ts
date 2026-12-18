import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const mocks = vi.hoisted(() => ({
  runScheduledJobDiscovery: vi.fn(),
  isSchedulerRunning: vi.fn(),
}));
vi.mock('../src/lib/scheduler.js', () => ({
  runScheduledJobDiscovery: mocks.runScheduledJobDiscovery,
  isSchedulerRunning: mocks.isSchedulerRunning,
}));

const { prisma } = await import('../src/lib/db.js');
const { registerAdminRoutes } = await import('../src/routes/admin.js');
const { makeApp, makeUser, cookieHeader } = await import('./helpers/routes.js');

const app = makeApp();
registerAdminRoutes(app);

let alice: Awaited<ReturnType<typeof makeUser>>;

beforeEach(async () => {
  mocks.runScheduledJobDiscovery.mockReset().mockResolvedValue(undefined);
  mocks.isSchedulerRunning.mockReset().mockReturnValue(true);
  await prisma.session.deleteMany({});
  await prisma.profile.deleteMany({});
  await prisma.user.deleteMany({});
  alice = await makeUser();
});

describe('admin routes', () => {
  it('requires authentication', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/admin/run-job-discovery' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/admin/scheduler-status' })).statusCode).toBe(401);
  });

  it('starts discovery for any signed-in user, with or without a profile', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/admin/run-job-discovery', headers: cookieHeader(alice.cookie) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, message: 'Job discovery started' });
    expect(mocks.runScheduledJobDiscovery).toHaveBeenCalledTimes(1);

    const noProfile = await makeUser({ profile: false });
    const again = await app.inject({ method: 'POST', url: '/api/admin/run-job-discovery', headers: cookieHeader(noProfile.cookie) });
    expect(again.statusCode).toBe(200);
    expect(mocks.runScheduledJobDiscovery).toHaveBeenCalledTimes(2);
  });

  it('reports whether the scheduler is running', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/scheduler-status', headers: cookieHeader(alice.cookie) });
    expect(res.json()).toEqual({ running: true });
    mocks.isSchedulerRunning.mockReturnValue(false);
    const stopped = await app.inject({ method: 'GET', url: '/api/admin/scheduler-status', headers: cookieHeader(alice.cookie) });
    expect(stopped.json()).toEqual({ running: false });
  });
});
