import { beforeEach, describe, expect, it } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const { prisma } = await import('../src/lib/db.js');
const { registerAutomationRoutes } = await import('../src/routes/automation.js');
const { requireProfile } = await import('../src/auth/requireProfile.js');
const { makeApp, makeUser, cookieHeader } = await import('./helpers/routes.js');

const app = makeApp();
registerAutomationRoutes(app, requireProfile);

let alice: Awaited<ReturnType<typeof makeUser>>;
let mallory: Awaited<ReturnType<typeof makeUser>>;

beforeEach(async () => {
  await prisma.application.deleteMany({});
  await prisma.automationRun.deleteMany({});
  await prisma.automationSchedule.deleteMany({});
  await prisma.schedulerLease.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.session.deleteMany({});
  await prisma.profile.deleteMany({});
  await prisma.user.deleteMany({});
  alice = await makeUser();
  mallory = await makeUser();
});

const call = (method: 'GET' | 'PUT' | 'POST', url: string, cookie: string, payload?: unknown) =>
  app.inject({ method, url, headers: cookieHeader(cookie), ...(payload === undefined ? {} : { payload: payload as object }) });

const scheduleBody = {
  enabled: true,
  allowSubmit: false,
  cadenceMinutes: 720,
  timezone: 'Asia/Kolkata',
  minScore: 70,
  maxPerRun: 5,
  dailyLimit: 20,
  requireResearch: false,
};

describe('automation routes', () => {
  it('requires a signed-in profile', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/automation' })).statusCode).toBe(401);
  });

  it('returns the default schedule and no runs on first read', async () => {
    const res = await call('GET', '/api/automation', alice.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      schedule: { profileId: alice.profile!.id, enabled: false, allowSubmit: false },
      runs: [],
      workerOnline: false,
    });
  });

  it('reports the worker online only for an active, unexpired lease', async () => {
    const get = async () => (await call('GET', '/api/automation', alice.cookie)).json().workerOnline;

    await prisma.schedulerLease.create({
      data: { leaseKey: 'application-worker', instanceId: 'host:1', expiresAt: new Date(Date.now() + 60_000), status: 'ACTIVE' },
    });
    expect(await get()).toBe(true);

    await prisma.schedulerLease.update({ where: { leaseKey: 'application-worker' }, data: { expiresAt: new Date(Date.now() - 1_000) } });
    expect(await get()).toBe(false);

    await prisma.schedulerLease.update({ where: { leaseKey: 'application-worker' }, data: { expiresAt: new Date(Date.now() + 60_000), status: 'EXPIRED' } });
    expect(await get()).toBe(false);
  });

  it('lists runs for this profile only, newest first, with their applications', async () => {
    const older = await prisma.automationRun.create({
      data: { profileId: alice.profile!.id, source: 'SCHEDULED', idempotencyKey: 'a:1', policyVersion: 1, createdAt: new Date('2026-01-01') },
    });
    const newer = await prisma.automationRun.create({
      data: { profileId: alice.profile!.id, source: 'MANUAL', idempotencyKey: 'a:2', policyVersion: 1, createdAt: new Date('2026-01-02') },
    });
    await prisma.automationRun.create({ data: { profileId: mallory.profile!.id, source: 'MANUAL', idempotencyKey: 'm:1', policyVersion: 1 } });
    const job = await prisma.job.create({ data: { url: 'https://x.test/1', ats: 'greenhouse', company: 'Acme', title: 'Engineer' } });
    await prisma.application.create({ data: { profileId: alice.profile!.id, jobId: job.id, automationRunId: older.id, status: 'QUEUED', blockedReason: 'waiting' } });

    const runs = (await call('GET', '/api/automation', alice.cookie)).json().runs;
    expect(runs.map((r: { id: string }) => r.id)).toEqual([newer.id, older.id]);
    expect(runs[1].applications).toEqual([
      { id: expect.any(String), status: 'QUEUED', blockedReason: 'waiting', job: { title: 'Engineer', company: 'Acme' } },
    ]);
  });

  it('saves a schedule and computes the next run', async () => {
    const res = await call('PUT', '/api/automation', alice.cookie, scheduleBody);
    expect(res.statusCode).toBe(200);
    const schedule = res.json().schedule;
    expect(schedule).toMatchObject({ ...scheduleBody, version: 1 });
    expect(new Date(schedule.nextRunAt).getTime()).toBeGreaterThan(Date.now());

    const paused = (await call('PUT', '/api/automation', alice.cookie, { ...scheduleBody, enabled: false })).json().schedule;
    expect(paused.nextRunAt).toBeNull();
    expect(paused.version).toBe(2);
  });

  it('validates the schedule', async () => {
    expect((await call('PUT', '/api/automation', alice.cookie, { ...scheduleBody, timezone: 'Mars/Olympus' })).statusCode).toBe(400);
    expect((await call('PUT', '/api/automation', alice.cookie, { ...scheduleBody, cadenceMinutes: 5 })).statusCode).toBe(400);
    expect((await call('PUT', '/api/automation', alice.cookie, {})).statusCode).toBe(400);
  });

  it('requests a run idempotently per request id', async () => {
    const requestId = '123e4567-e89b-42d3-a456-426614174000';
    expect((await call('POST', '/api/automation/run', alice.cookie, { requestId: 'nope' })).statusCode).toBe(400);

    const first = await call('POST', '/api/automation/run', alice.cookie, { requestId });
    expect(first.statusCode).toBe(202);
    expect(first.json().run).toMatchObject({ profileId: alice.profile!.id, source: 'MANUAL', status: 'QUEUED' });

    const again = await call('POST', '/api/automation/run', alice.cookie, { requestId });
    expect(again.json().run.id).toBe(first.json().run.id);

    // One active run per profile: a second request joins it instead of queueing another.
    const second = await call('POST', '/api/automation/run', alice.cookie, { requestId: '123e4567-e89b-42d3-a456-426614174001' });
    expect(second.json().run.id).toBe(first.json().run.id);

    expect(await prisma.automationRun.count({ where: { profileId: alice.profile!.id } })).toBe(1);
  });

  it('pauses an enabled schedule', async () => {
    await call('PUT', '/api/automation', alice.cookie, scheduleBody);
    const res = await call('POST', '/api/automation/pause', alice.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().schedule).toMatchObject({ enabled: false, allowSubmit: false, nextRunAt: null, version: 2 });
  });
});
