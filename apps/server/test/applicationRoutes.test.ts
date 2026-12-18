import { beforeEach, describe, expect, it } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const { prisma } = await import('../src/lib/db.js');
const { registerApplicationRoutes } = await import('../src/routes/applications.js');
const { requireProfile } = await import('../src/auth/requireProfile.js');
const { makeApp, makeUser, cookieHeader } = await import('./helpers/routes.js');

const app = makeApp();
registerApplicationRoutes(app, requireProfile);

let alice: Awaited<ReturnType<typeof makeUser>>;
let mallory: Awaited<ReturnType<typeof makeUser>>;
let urlCounter = 0;

beforeEach(async () => {
  // CASCADE covers pending questions, events, artifacts, commands, rounds, ...
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "applications" CASCADE');
  await prisma.job.deleteMany({});
  await prisma.session.deleteMany({});
  await prisma.profile.deleteMany({});
  await prisma.user.deleteMany({});
  alice = await makeUser();
  mallory = await makeUser();
});

async function seedJob(company = 'Acme') {
  return prisma.job.create({
    data: { url: `https://boards.greenhouse.io/acme/jobs/${++urlCounter}`, ats: 'greenhouse', company, title: 'Engineer' },
  });
}

async function seedApplication(profileId: string, data: Record<string, unknown> = {}, jobCompany = 'Acme') {
  const job = await seedJob(jobCompany);
  return prisma.application.create({ data: { profileId, jobId: job.id, ...data } });
}

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, cookie: string, payload?: unknown) =>
  app.inject({ method, url, headers: cookieHeader(cookie), ...(payload === undefined ? {} : { payload: payload as object }) });

describe('application routes', () => {
  it('requires a signed-in profile', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/applications' })).statusCode).toBe(401);
  });

  it('queues a pasted URL, resolving its ATS and creating the job', async () => {
    const url = 'https://boards.greenhouse.io/acme/jobs/42';
    const res = await call('POST', '/api/applications', alice.cookie, { url, autoStart: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ats: 'greenhouse', applicationId: expect.any(String) });

    const job = await prisma.job.findUniqueOrThrow({ where: { url } });
    expect(job).toMatchObject({ company: 'pending', title: 'pending' });
    const application = await prisma.application.findUniqueOrThrow({ where: { id: res.json().applicationId } });
    expect(application).toMatchObject({ profileId: alice.profile!.id, status: 'QUEUED', requiresReview: true, writeCoverLetter: false });
  });

  it('falls back to the generic adapter and honours the flags', async () => {
    const res = await call('POST', '/api/applications', alice.cookie, {
      url: 'https://example.com/careers/1',
      autoStart: true,
      requiresReview: false,
      writeCoverLetter: true,
    });
    expect(res.json().ats).toBe('generic');
    const application = await prisma.application.findUniqueOrThrow({ where: { id: res.json().applicationId } });
    expect(application).toMatchObject({ requiresReview: false, writeCoverLetter: true, executionRequested: true });
  });

  it('rejects a malformed URL', async () => {
    expect((await call('POST', '/api/applications', alice.cookie, { url: 'not a url' })).statusCode).toBe(400);
  });

  it('refuses to queue a job that is already running or submitted', async () => {
    const job = await seedJob();
    const running = await prisma.application.create({ data: { profileId: alice.profile!.id, jobId: job.id, status: 'FILLING' } });
    const busy = await call('POST', '/api/applications', alice.cookie, { url: job.url, autoStart: false });
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toMatchObject({ applicationId: running.id, status: 'FILLING' });

    await prisma.application.update({ where: { id: running.id }, data: { status: 'SUBMITTED', submittedAt: new Date() } });
    const done = await call('POST', '/api/applications', alice.cookie, { url: job.url, autoStart: false });
    expect(done.statusCode).toBe(409);
    expect(done.json().applicationId).toBe(running.id);
  });

  it('re-queues a failed application and drops only unanswered questions', async () => {
    const application = await seedApplication(alice.profile!.id, { status: 'FAILED', blockedReason: 'boom' });
    const open = await prisma.pendingQuestion.create({
      data: { applicationId: application.id, fieldId: 'f1', fieldSelector: '#f1', rawLabel: 'Q1', fieldKind: 'TEXT', reason: 'NO_MATCH' },
    });
    const answered = await prisma.pendingQuestion.create({
      data: { applicationId: application.id, fieldId: 'f2', fieldSelector: '#f2', rawLabel: 'Q2', fieldKind: 'TEXT', reason: 'NO_MATCH', answeredAt: new Date() },
    });
    const job = await prisma.job.findUniqueOrThrow({ where: { id: application.jobId } });

    const res = await call('POST', '/api/applications', alice.cookie, { url: job.url, autoStart: false, requiresReview: false });
    expect(res.statusCode).toBe(200);
    expect(res.json().applicationId).toBe(application.id);
    expect(await prisma.application.findUniqueOrThrow({ where: { id: application.id } })).toMatchObject({
      status: 'QUEUED', blockedReason: null, requiresReview: false,
    });
    expect(await prisma.pendingQuestion.findUnique({ where: { id: open.id } })).toBeNull();
    expect(await prisma.pendingQuestion.findUnique({ where: { id: answered.id } })).not.toBeNull();
  });

  it('refuses a new application while an interview is scheduled at the company', async () => {
    const existing = await seedApplication(alice.profile!.id, { status: 'SUBMITTED', submittedAt: new Date() }, 'Acme');
    await prisma.interviewRound.create({
      data: { applicationId: existing.id, name: 'Onsite', scheduledAt: new Date('2026-03-01T10:00:00Z'), status: 'SCHEDULED' },
    });
    const otherJob = await seedJob('Acme');

    const res = await call('POST', '/api/applications', alice.cookie, { url: otherJob.url, autoStart: false });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ existingApplicationId: existing.id, scheduledAt: '2026-03-01T10:00:00.000Z' });
  });

  it('lists your applications only, prioritized first, with unanswered counts', async () => {
    const low = await seedApplication(alice.profile!.id, { status: 'QUEUED' });
    const high = await seedApplication(alice.profile!.id, { status: 'QUEUED', prioritized: true });
    await seedApplication(mallory.profile!.id, { status: 'QUEUED' });
    await prisma.pendingQuestion.createMany({
      data: [
        { applicationId: low.id, fieldId: 'a', fieldSelector: '#a', rawLabel: 'A', fieldKind: 'TEXT', reason: 'NO_MATCH' },
        { applicationId: low.id, fieldId: 'b', fieldSelector: '#b', rawLabel: 'B', fieldKind: 'TEXT', reason: 'NO_MATCH', answeredAt: new Date() },
      ],
    });

    const body = (await call('GET', '/api/applications', alice.cookie)).json();
    expect(body.applications.map((a: { id: string }) => a.id)).toEqual([high.id, low.id]);
    expect(body.applications[1]._count.pending).toBe(1);
    expect(body.active).toEqual([]);
  });

  it('returns one application with its events oldest-first', async () => {
    const application = await seedApplication(alice.profile!.id, { status: 'NEEDS_HUMAN' });
    await prisma.applicationEvent.createMany({
      data: [
        { applicationId: application.id, type: 'STATUS', message: 'later', createdAt: new Date('2026-01-02') },
        { applicationId: application.id, type: 'STATUS', message: 'earlier', createdAt: new Date('2026-01-01') },
      ],
    });

    const res = await call('GET', `/api/applications/${application.id}`, alice.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().application.events.map((e: { message: string }) => e.message)).toEqual(['earlier', 'later']);
    expect(res.json()).toMatchObject({ atWall: false, handoff: 'STOPPED', tabOpen: false });
  });

  it('labels an unconfirmed submission and a tagged captcha handoff', async () => {
    const unconfirmed = await seedApplication(alice.profile!.id, {
      status: 'NEEDS_HUMAN',
      blockedReason: 'Submit was pressed but the outcome is unknown.',
    });
    expect((await call('GET', `/api/applications/${unconfirmed.id}`, alice.cookie)).json().handoff).toBe('UNCONFIRMED');

    const captcha = await seedApplication(alice.profile!.id, { status: 'NEEDS_HUMAN' });
    await prisma.applicationEvent.create({
      data: { applicationId: captcha.id, type: 'STATUS', message: 'challenge', data: { handoff: 'CAPTCHA_ON_SUBMIT' } },
    });
    expect((await call('GET', `/api/applications/${captcha.id}`, alice.cookie)).json().handoff).toBe('CAPTCHA_ON_SUBMIT');

    const queued = await seedApplication(alice.profile!.id, { status: 'QUEUED' });
    expect((await call('GET', `/api/applications/${queued.id}`, alice.cookie)).json().handoff).toBeNull();
  });

  it('hides another profile\'s application', async () => {
    const theirs = await seedApplication(mallory.profile!.id);
    expect((await call('GET', `/api/applications/${theirs.id}`, alice.cookie)).statusCode).toBe(404);
  });

  it('toggles priority only on your own application', async () => {
    const mine = await seedApplication(alice.profile!.id);
    const theirs = await seedApplication(mallory.profile!.id);
    expect((await call('PATCH', `/api/applications/${theirs.id}/priority`, alice.cookie, { prioritized: true })).statusCode).toBe(404);
    expect((await call('PATCH', `/api/applications/${mine.id}/priority`, alice.cookie, { prioritized: true })).statusCode).toBe(200);
    expect((await prisma.application.findUniqueOrThrow({ where: { id: mine.id } })).prioritized).toBe(true);
  });

  it('starts a failed application again', async () => {
    const application = await seedApplication(alice.profile!.id, { status: 'FAILED', blockedReason: 'boom' });
    const open = await prisma.pendingQuestion.create({
      data: { applicationId: application.id, fieldId: 'f', fieldSelector: '#f', rawLabel: 'Q', fieldKind: 'TEXT', reason: 'NO_MATCH' },
    });

    const res = await call('POST', `/api/applications/${application.id}/start`, alice.cookie);
    expect(res.statusCode).toBe(200);
    expect(await prisma.application.findUniqueOrThrow({ where: { id: application.id } })).toMatchObject({
      status: 'QUEUED', blockedReason: null, executionRequested: true,
    });
    expect(await prisma.pendingQuestion.findUnique({ where: { id: open.id } })).toBeNull();
  });

  it('refuses to start a submitted application', async () => {
    const application = await seedApplication(alice.profile!.id, { status: 'SUBMITTED', submittedAt: new Date() });
    expect((await call('POST', `/api/applications/${application.id}/start`, alice.cookie)).statusCode).toBe(409);
  });

  it('restarts a failed run from a clean slate', async () => {
    const application = await seedApplication(alice.profile!.id, {
      status: 'FAILED', attempts: 3, fieldPlan: [{ label: 'x' }], coverLetter: 'hi', confirmation: 'maybe',
    });
    await prisma.pendingQuestion.create({
      data: { applicationId: application.id, fieldId: 'f', fieldSelector: '#f', rawLabel: 'Q', fieldKind: 'TEXT', reason: 'NO_MATCH' },
    });
    await prisma.applicationEvent.create({ data: { applicationId: application.id, type: 'STATUS', message: 'e' } });
    await prisma.artifact.create({ data: { applicationId: application.id, kind: 'resume', label: 'r', path: '/tmp/r' } });

    const res = await call('POST', `/api/applications/${application.id}/restart`, alice.cookie);
    expect(res.statusCode).toBe(200);
    expect(await prisma.application.findUniqueOrThrow({ where: { id: application.id } })).toMatchObject({
      status: 'QUEUED', attempts: 0, fieldPlan: null, coverLetter: null, confirmation: null, executionRequested: true,
    });
    expect(await prisma.pendingQuestion.count({ where: { applicationId: application.id } })).toBe(0);
    expect(await prisma.applicationEvent.count({ where: { applicationId: application.id } })).toBe(0);
    expect(await prisma.artifact.count({ where: { applicationId: application.id } })).toBe(0);
  });

  it('refuses to restart a run that is not failed or cancelled', async () => {
    const application = await seedApplication(alice.profile!.id, { status: 'SUBMITTED', submittedAt: new Date() });
    expect((await call('POST', `/api/applications/${application.id}/restart`, alice.cookie)).statusCode).toBe(409);
  });

  it('cancels a queued application and nothing else', async () => {
    const queued = await seedApplication(alice.profile!.id, { status: 'QUEUED', executionRequested: true });
    expect((await call('POST', `/api/applications/${queued.id}/cancel`, alice.cookie)).statusCode).toBe(200);
    expect(await prisma.application.findUniqueOrThrow({ where: { id: queued.id } })).toMatchObject({
      status: 'CANCELLED', blockedReason: 'You cancelled this application.', executionRequested: false,
    });
    expect((await call('POST', `/api/applications/${queued.id}/cancel`, alice.cookie)).statusCode).toBe(409);

    const submitted = await seedApplication(alice.profile!.id, { status: 'SUBMITTED', submittedAt: new Date() });
    expect((await call('POST', `/api/applications/${submitted.id}/cancel`, alice.cookie)).statusCode).toBe(409);
  });

  it('resolves an unconfirmed outcome either way', async () => {
    const landed = await seedApplication(alice.profile!.id, { status: 'NEEDS_HUMAN', reconciliationRequired: true });
    expect((await call('POST', `/api/applications/${landed.id}/outcome`, alice.cookie, { submitted: true })).statusCode).toBe(200);
    expect(await prisma.application.findUniqueOrThrow({ where: { id: landed.id } })).toMatchObject({
      status: 'SUBMITTED', confirmation: 'You confirmed it went through.', blockedReason: null,
    });

    const lost = await seedApplication(alice.profile!.id, { status: 'NEEDS_HUMAN', reconciliationRequired: true });
    expect((await call('POST', `/api/applications/${lost.id}/outcome`, alice.cookie, { submitted: false })).statusCode).toBe(200);
    expect(await prisma.application.findUniqueOrThrow({ where: { id: lost.id } })).toMatchObject({
      status: 'FAILED', reconciliationRequired: false,
    });

    const notWaiting = await seedApplication(alice.profile!.id, { status: 'QUEUED' });
    expect((await call('POST', `/api/applications/${notWaiting.id}/outcome`, alice.cookie, { submitted: true })).statusCode).toBe(409);
  });

  it('records answers, remembers them, and resumes when nothing is left open', async () => {
    const application = await seedApplication(alice.profile!.id, { status: 'NEEDS_INPUT' });
    const question = await prisma.pendingQuestion.create({
      data: { applicationId: application.id, fieldId: 'f1', fieldSelector: '#f1', rawLabel: 'Visa?', fieldKind: 'TEXT', reason: 'NO_MATCH' },
    });

    const res = await call('POST', `/api/applications/${application.id}/answers`, alice.cookie, {
      answers: [{ fieldId: 'f1', questionId: question.id, value: 'Yes', remember: true }],
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, resumed: 'restarted' });

    const stored = await prisma.pendingQuestion.findUniqueOrThrow({ where: { id: question.id } });
    expect(stored).toMatchObject({ answeredAt: expect.any(Date), answerValue: 'Yes', remember: true });
    expect(await prisma.answer.count({ where: { profileId: alice.profile!.id } })).toBe(1);
    expect(await prisma.application.findUniqueOrThrow({ where: { id: application.id } })).toMatchObject({ status: 'QUEUED' });
  });

  it('refuses answers for another profile\'s application', async () => {
    const theirs = await seedApplication(mallory.profile!.id);
    const res = await call('POST', `/api/applications/${theirs.id}/answers`, alice.cookie, { answers: [] });
    expect(res.statusCode).toBe(404);
  });

  it('reports that review and continue have nothing parked to talk to', async () => {
    const application = await seedApplication(alice.profile!.id, { status: 'NEEDS_HUMAN' });
    expect((await call('POST', `/api/applications/${application.id}/review`, alice.cookie, { approved: true })).statusCode).toBe(409);
    expect((await call('POST', `/api/applications/${application.id}/continue`, alice.cookie, {})).statusCode).toBe(409);
  });
});
