import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const mocks = vi.hoisted(() => ({ cleanupJobs: vi.fn() }));
vi.mock('../src/cleanup/jobCleanup.js', () => ({ cleanupJobs: mocks.cleanupJobs }));

const { prisma } = await import('../src/lib/db.js');
const { cleanupRoutes } = await import('../src/routes/cleanup.js');
const { requireProfile } = await import('../src/auth/requireProfile.js');
const { makeApp, makeUser, cookieHeader } = await import('./helpers/routes.js');

const app = makeApp();
await cleanupRoutes(app, requireProfile);

let alice: Awaited<ReturnType<typeof makeUser>>;
let mallory: Awaited<ReturnType<typeof makeUser>>;

beforeEach(async () => {
  mocks.cleanupJobs.mockReset();
  await prisma.application.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.session.deleteMany({});
  await prisma.profile.deleteMany({});
  await prisma.user.deleteMany({});
  alice = await makeUser();
  mallory = await makeUser();
});

const post = (cookie: string, payload?: unknown) =>
  app.inject({ method: 'POST', url: '/api/cleanup/jobs', headers: cookieHeader(cookie), ...(payload === undefined ? {} : { payload: payload as object }) });
const stats = (cookie: string, query = '') =>
  app.inject({ method: 'GET', url: `/api/cleanup/jobs/stats${query}`, headers: cookieHeader(cookie) });

describe('cleanup routes', () => {
  it('requires a signed-in profile', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/cleanup/jobs', payload: {} })).statusCode).toBe(401);
  });

  it('runs cleanup for this profile with defaults filled in', async () => {
    mocks.cleanupJobs.mockResolvedValue({ checked: 3, deleted: 2, kept: 1 });
    const res = await post(alice.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true, checked: 3, deleted: 2, kept: 1 });
    expect(mocks.cleanupJobs).toHaveBeenCalledWith({
      profileId: alice.profile!.id,
      olderThanDays: 30,
      applicationStatus: 'ALL',
      limit: 100,
      dryRun: false,
      concurrency: 5,
    });
  });

  it('passes explicit options through', async () => {
    mocks.cleanupJobs.mockResolvedValue({});
    await post(alice.cookie, { olderThanDays: 7, applicationStatus: 'FAILED', limit: 10, dryRun: true, concurrency: 2 });
    expect(mocks.cleanupJobs).toHaveBeenCalledWith({
      profileId: alice.profile!.id,
      olderThanDays: 7,
      applicationStatus: 'FAILED',
      limit: 10,
      dryRun: true,
      concurrency: 2,
    });
  });

  it('rejects out-of-range options before touching any jobs', async () => {
    expect((await post(alice.cookie, { olderThanDays: 0 })).statusCode).toBe(400);
    expect((await post(alice.cookie, { olderThanDays: 400 })).statusCode).toBe(400);
    expect((await post(alice.cookie, { applicationStatus: 'DONE' })).statusCode).toBe(400);
    expect((await post(alice.cookie, { limit: 0 })).statusCode).toBe(400);
    expect((await post(alice.cookie, { concurrency: 21 })).statusCode).toBe(400);
    expect(mocks.cleanupJobs).not.toHaveBeenCalled();
  });

  it('counts old jobs by application status for this profile', async () => {
    const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);
    const job = (url: string, discoveredAt: Date) =>
      prisma.job.create({ data: { url, ats: 'greenhouse', company: 'Acme', title: 'Engineer', discoveredAt } });

    const oldQueued = await job('https://x.test/1', daysAgo(40));
    const oldSubmitted = await job('https://x.test/2', daysAgo(40));
    const oldNoApp = await job('https://x.test/3', daysAgo(40));
    const middle = await job('https://x.test/5', daysAgo(2));
    const fresh = await job('https://x.test/4', daysAgo(0));

    await prisma.application.create({ data: { profileId: alice.profile!.id, jobId: oldQueued.id, status: 'QUEUED' } });
    await prisma.application.create({ data: { profileId: alice.profile!.id, jobId: oldSubmitted.id, status: 'SUBMITTED' } });
    await prisma.application.create({ data: { profileId: alice.profile!.id, jobId: middle.id, status: 'FAILED' } });
    await prisma.application.create({ data: { profileId: alice.profile!.id, jobId: fresh.id, status: 'QUEUED' } });
    await prisma.application.create({ data: { profileId: mallory.profile!.id, jobId: oldNoApp.id, status: 'FAILED' } });

    const body = (await stats(alice.cookie)).json();
    expect(body.olderThanDays).toBe(30);
    expect(body.totalJobs).toBe(2);
    expect(Object.fromEntries(body.jobsByStatus.map((s: { status: string; count: number }) => [s.status, s.count]))).toEqual({ QUEUED: 1, SUBMITTED: 1 });

    // A wider window picks up the two-day-old job; the fresh one never counts.
    const wider = (await stats(alice.cookie, '?olderThanDays=1')).json();
    expect(wider.totalJobs).toBe(3);
    expect(Object.fromEntries(wider.jobsByStatus.map((s: { status: string; count: number }) => [s.status, s.count]))).toEqual({ QUEUED: 1, SUBMITTED: 1, FAILED: 1 });
  });

  it('validates the stats window', async () => {
    expect((await stats(alice.cookie, '?olderThanDays=0')).statusCode).toBe(400);
    expect((await stats(alice.cookie, '?olderThanDays=nope')).statusCode).toBe(400);
  });
});
