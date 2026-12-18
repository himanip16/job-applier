import { beforeEach, describe, expect, it } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const { prisma } = await import('../src/lib/db.js');
const { registerQuestionDraftRoutes } = await import('../src/routes/questionDrafts.js');
const { requireProfile } = await import('../src/auth/requireProfile.js');
const { makeApp, makeUser, cookieHeader } = await import('./helpers/routes.js');

const app = makeApp();
registerQuestionDraftRoutes(app, requireProfile);

let alice: Awaited<ReturnType<typeof makeUser>>;
let mallory: Awaited<ReturnType<typeof makeUser>>;

beforeEach(async () => {
  await prisma.answer.deleteMany({});
  await prisma.pendingQuestion.deleteMany({});
  await prisma.applicationEvent.deleteMany({});
  await prisma.artifact.deleteMany({});
  await prisma.application.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.session.deleteMany({});
  await prisma.profile.deleteMany({});
  await prisma.user.deleteMany({});
  alice = await makeUser();
  mallory = await makeUser();
});

async function questionFor(profileId: string, extra: Record<string, unknown> = {}) {
  const job = await prisma.job.create({
    data: { url: `https://boards.greenhouse.io/acme/jobs/${Date.now()}-${Math.random()}`, ats: 'greenhouse', company: 'Acme', title: 'Engineer' },
  });
  const application = await prisma.application.create({ data: { profileId, jobId: job.id } });
  return prisma.pendingQuestion.create({
    data: {
      applicationId: application.id,
      fieldId: 'field-1',
      fieldSelector: '#q1',
      rawLabel: 'Do you require visa sponsorship?',
      fieldKind: 'SELECT',
      options: [{ label: 'Yes' }, { label: 'No' }],
      reason: 'NO_MATCH',
      ...extra,
    },
  });
}

const draft = (cookie: string, id: string, payload: unknown) =>
  app.inject({ method: 'POST', url: `/api/questions/${id}/draft`, headers: cookieHeader(cookie), payload: payload as object });

describe('question draft route', () => {
  it('requires a signed-in profile', async () => {
    const q = await questionFor(alice.profile!.id);
    expect((await app.inject({ method: 'POST', url: `/api/questions/${q.id}/draft`, payload: { value: 'Yes', remember: true } })).statusCode).toBe(401);
  });

  it('refuses a question on someone else\'s application', async () => {
    const q = await questionFor(mallory.profile!.id);
    const res = await draft(alice.cookie, q.id, { value: 'Yes', remember: true });
    expect(res.statusCode).toBe(404);
    expect(await prisma.pendingQuestion.findUniqueOrThrow({ where: { id: q.id } })).toMatchObject({ answerValue: null });
  });

  it('rejects an invalid body', async () => {
    const q = await questionFor(alice.profile!.id);
    expect((await draft(alice.cookie, q.id, { value: 42, remember: true })).statusCode).toBe(400);
    expect((await draft(alice.cookie, q.id, { value: 'Yes' })).statusCode).toBe(400);
  });

  it('keeps a draft without remembering it', async () => {
    const q = await questionFor(alice.profile!.id);
    const res = await draft(alice.cookie, q.id, { value: 'No', remember: false });
    expect(res.json()).toEqual({ ok: true, saved: false });
    expect((await prisma.pendingQuestion.findUniqueOrThrow({ where: { id: q.id } })).answerValue).toBe('No');
    expect(await prisma.answer.count()).toBe(0);
  });

  it('remembers an answer in the bank when asked', async () => {
    const q = await questionFor(alice.profile!.id);
    const res = await draft(alice.cookie, q.id, { value: 'Yes', remember: true });
    expect(res.json()).toEqual({ ok: true, saved: true });

    const stored = await prisma.pendingQuestion.findUniqueOrThrow({ where: { id: q.id } });
    expect(stored).toMatchObject({ answerValue: 'Yes', remember: true, answeredAt: null });

    const answers = await prisma.answer.findMany({ where: { profileId: alice.profile!.id } });
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ rawLabel: q.rawLabel, displayValue: 'Yes', source: 'USER', confidence: 1 });
  });

  it('joins a multi-select value for display but stores the list', async () => {
    const q = await questionFor(alice.profile!.id, { fieldKind: 'MULTISELECT' });
    const res = await draft(alice.cookie, q.id, { value: ['Yes', 'No'], remember: true });
    expect(res.json()).toEqual({ ok: true, saved: true });
    expect((await prisma.pendingQuestion.findUniqueOrThrow({ where: { id: q.id } })).answerValue).toEqual(['Yes', 'No']);
    expect((await prisma.answer.findFirstOrThrow()).displayValue).toBe('Yes, No');
  });

  it('does not remember a blank answer', async () => {
    const q = await questionFor(alice.profile!.id);
    const res = await draft(alice.cookie, q.id, { value: '   ', remember: true });
    expect(res.json()).toEqual({ ok: true, saved: false });
    expect(await prisma.answer.count()).toBe(0);
  });

  it('does nothing to an already-answered question', async () => {
    const q = await questionFor(alice.profile!.id, { answeredAt: new Date(), answerValue: 'Yes' });
    const res = await draft(alice.cookie, q.id, { value: 'No', remember: true });
    expect(res.json()).toEqual({ ok: true, saved: false });
    expect((await prisma.pendingQuestion.findUniqueOrThrow({ where: { id: q.id } })).answerValue).toBe('Yes');
    expect(await prisma.answer.count()).toBe(0);
  });
});
