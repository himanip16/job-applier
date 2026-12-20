import { beforeEach, describe, expect, it } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const { normalizeLabel, vectorize } = await import('@ja/shared');
const { prisma } = await import('../src/lib/db.js');
const { registerAnswerRoutes } = await import('../src/routes/answers.js');
const { requireProfile } = await import('../src/auth/requireProfile.js');
const { makeApp, makeUser, cookieHeader } = await import('./helpers/routes.js');

const app = makeApp();
registerAnswerRoutes(app, requireProfile);

let alice: Awaited<ReturnType<typeof makeUser>>;
let mallory: Awaited<ReturnType<typeof makeUser>>;
let urlCounter = 0;

beforeEach(async () => {
  await prisma.pendingQuestion.deleteMany({});
  await prisma.applicationEvent.deleteMany({});
  await prisma.artifact.deleteMany({});
  await prisma.application.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.answer.deleteMany({});
  await prisma.session.deleteMany({});
  await prisma.profile.deleteMany({});
  await prisma.user.deleteMany({});
  alice = await makeUser();
  mallory = await makeUser();
});

type Seed = {
  fieldKind?: 'TEXT' | 'SELECT' | 'MULTISELECT';
  options?: { label: string }[] | null;
  canonicalKey?: string | null;
  companyKey?: string | null;
  timesUsed?: number;
};

async function seedAnswer(profileId: string, rawLabel: string, displayValue: string, seed: Seed = {}) {
  return prisma.answer.create({
    data: {
      profileId,
      rawLabel,
      normalizedLabel: normalizeLabel(rawLabel),
      vector: vectorize(rawLabel) as object,
      value: displayValue,
      displayValue,
      fieldKind: seed.fieldKind ?? 'TEXT',
      options: seed.options ?? undefined,
      canonicalKey: seed.canonicalKey ?? null,
      companyKey: seed.companyKey ?? null,
      source: 'USER',
      confidence: 1,
      timesUsed: seed.timesUsed ?? 0,
    },
  });
}

async function seedApplication(profileId: string, opts: {
  company?: string;
  status?: 'QUEUED' | 'NEEDS_INPUT' | 'FILLING' | 'SUBMITTED';
  executionOwner?: string | null;
  pending?: { rawLabel: string; fieldKind?: 'TEXT' | 'SELECT'; options?: { label: string }[] }[];
} = {}) {
  const job = await prisma.job.create({
    data: { url: `https://boards.greenhouse.io/acme/jobs/${++urlCounter}`, ats: 'greenhouse', company: opts.company ?? 'Acme', title: 'Engineer' },
  });
  const application = await prisma.application.create({
    data: { profileId, jobId: job.id, status: opts.status ?? 'QUEUED', executionOwner: opts.executionOwner ?? null },
  });
  for (const p of opts.pending ?? []) {
    await prisma.pendingQuestion.create({
      data: {
        applicationId: application.id,
        fieldId: 'field-1',
        fieldSelector: '#q1',
        rawLabel: p.rawLabel,
        fieldKind: p.fieldKind ?? 'TEXT',
        options: p.options,
        reason: 'NO_MATCH',
      },
    });
  }
  return application;
}

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, cookie: string, payload?: unknown) =>
  app.inject({ method, url, headers: cookieHeader(cookie), ...(payload === undefined ? {} : { payload: payload as object }) });

describe('answer routes', () => {
  it('requires a signed-in profile', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/answers' })).statusCode).toBe(401);
  });

  it('lists only your answers, most used first, without the vector', async () => {
    await seedAnswer(alice.profile!.id, 'Rare', 'a', { timesUsed: 1 });
    await seedAnswer(alice.profile!.id, 'Common', 'b', { timesUsed: 9 });
    await seedAnswer(mallory.profile!.id, 'Theirs', 'c', { timesUsed: 99 });

    const res = await call('GET', '/api/answers', alice.cookie);
    expect(res.statusCode).toBe(200);
    const answers = res.json().answers;
    expect(answers.map((a: { rawLabel: string }) => a.rawLabel)).toEqual(['Common', 'Rare']);
    expect(answers[0]).not.toHaveProperty('vector');
  });

  it('creates an answer from a label and value', async () => {
    const res = await call('POST', '/api/answers', alice.cookie, { rawLabel: '  Notice period? ', displayValue: ' 30 days ' });
    expect(res.statusCode).toBe(200);
    expect(res.json().answer).toMatchObject({ rawLabel: 'Notice period?', displayValue: '30 days', source: 'USER' });
    expect(await prisma.answer.count({ where: { profileId: alice.profile!.id } })).toBe(1);
  });

  it('rejects a blank label or value', async () => {
    expect((await call('POST', '/api/answers', alice.cookie, { rawLabel: ' ', displayValue: 'x' })).statusCode).toBe(400);
    expect((await call('POST', '/api/answers', alice.cookie, { rawLabel: 'x', displayValue: '' })).statusCode).toBe(400);
  });

  it('counts the applications an answer would affect', async () => {
    const answer = await seedAnswer(alice.profile!.id, 'Visa?', 'Yes');
    await seedApplication(alice.profile!.id, { status: 'QUEUED', pending: [{ rawLabel: 'Visa?' }] });
    await seedApplication(alice.profile!.id, { status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Visa?' }] });
    // Actively consuming THIS answer: worker-owned FILLING with a matching
    // pending question. The unrelated QUEUED row below must not count.
    await seedApplication(alice.profile!.id, { status: 'FILLING', executionOwner: 'worker-1', pending: [{ rawLabel: 'Visa?' }] });
    await seedApplication(alice.profile!.id, { status: 'QUEUED' });
    await seedApplication(mallory.profile!.id, { status: 'QUEUED', pending: [{ rawLabel: 'Visa?' }] });

    const res = await call('GET', `/api/answers/${answer.id}/impact`, alice.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ queued: 1, waiting: 1, inProgress: 1 });

    expect((await call('GET', `/api/answers/${answer.id}/impact`, mallory.cookie)).statusCode).toBe(404);
  });

  it('updates your own answer', async () => {
    const answer = await seedAnswer(alice.profile!.id, 'Visa?', 'Yes');
    const res = await call('PATCH', `/api/answers/${answer.id}`, alice.cookie, { displayValue: 'No, I do not' });
    expect(res.statusCode).toBe(200);
    expect(res.json().answer).toMatchObject({ displayValue: 'No, I do not', value: 'No, I do not', source: 'USER' });
  });

  it('refuses to edit someone else\'s answer', async () => {
    const theirs = await seedAnswer(mallory.profile!.id, 'Visa?', 'Yes');
    expect((await call('PATCH', `/api/answers/${theirs.id}`, alice.cookie, { displayValue: 'x' })).statusCode).toBe(404);
    expect((await call('DELETE', `/api/answers/${theirs.id}`, alice.cookie)).statusCode).toBe(404);
    expect(await prisma.answer.findUnique({ where: { id: theirs.id } })).not.toBeNull();
  });

  it('rejects an edit based on a stale updatedAt', async () => {
    const answer = await seedAnswer(alice.profile!.id, 'Visa?', 'Yes');
    const res = await call('PATCH', `/api/answers/${answer.id}`, alice.cookie, {
      displayValue: 'No',
      expectedUpdatedAt: new Date('2000-01-01').toISOString(),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/changed elsewhere/i);
  });

  it('rejects an edit when the affected count changed', async () => {
    const answer = await seedAnswer(alice.profile!.id, 'Visa?', 'Yes');
    await seedApplication(alice.profile!.id, { status: 'QUEUED', pending: [{ rawLabel: 'Visa?' }] });
    const res = await call('PATCH', `/api/answers/${answer.id}`, alice.cookie, { displayValue: 'No', expectedAffected: 5 });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/affected applications changed/i);
  });

  it('rejects an edit only while a matching application is active', async () => {
    const answer = await seedAnswer(alice.profile!.id, 'Visa?', 'Yes');
    // An unrelated application being filled must not freeze this answer.
    await seedApplication(alice.profile!.id, { status: 'FILLING', executionOwner: 'worker-1' });
    expect((await call('PATCH', `/api/answers/${answer.id}`, alice.cookie, { displayValue: 'No' })).statusCode).toBe(200);

    // The same state on an application that actually uses this answer blocks.
    await seedApplication(alice.profile!.id, { status: 'FILLING', executionOwner: 'worker-1', pending: [{ rawLabel: 'Visa?' }] });
    const res = await call('PATCH', `/api/answers/${answer.id}`, alice.cookie, { displayValue: 'Yes' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/using this answer/i);
  });

  it('will not rename a shared canonical question', async () => {
    const answer = await seedAnswer(alice.profile!.id, 'Are you authorized?', 'Yes', { canonicalKey: 'shared:work_authorization' });
    expect((await call('PATCH', `/api/answers/${answer.id}`, alice.cookie, { displayValue: 'Yes', rawLabel: 'Different wording' })).statusCode).toBe(400);
    expect((await call('PATCH', `/api/answers/${answer.id}`, alice.cookie, { displayValue: 'No' })).statusCode).toBe(200);
  });

  it('rejects an answer the question\'s options cannot express', async () => {
    const answer = await seedAnswer(alice.profile!.id, 'Authorized?', 'Yes', {
      fieldKind: 'SELECT',
      options: [{ label: 'Yes' }, { label: 'No' }],
    });
    const res = await call('PATCH', `/api/answers/${answer.id}`, alice.cookie, { displayValue: 'Maybe' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/available answer/i);
  });

  it('carries an edited answer into queued forms', async () => {
    const answer = await seedAnswer(alice.profile!.id, 'Visa?', 'Yes');
    const application = await seedApplication(alice.profile!.id, { status: 'QUEUED', pending: [{ rawLabel: 'Visa?' }] });

    const res = await call('PATCH', `/api/answers/${answer.id}`, alice.cookie, { displayValue: 'No' });
    expect(res.statusCode).toBe(200);
    expect(res.json().affected).toEqual({ queued: 1, waiting: 0 });
    const pending = await prisma.pendingQuestion.findFirstOrThrow({ where: { applicationId: application.id } });
    expect(pending.answerValue).toBe('No');
  });

  it('deletes your own answer', async () => {
    const answer = await seedAnswer(alice.profile!.id, 'Visa?', 'Yes');
    expect((await call('DELETE', `/api/answers/${answer.id}`, alice.cookie)).statusCode).toBe(200);
    expect(await prisma.answer.findUnique({ where: { id: answer.id } })).toBeNull();
  });
});
