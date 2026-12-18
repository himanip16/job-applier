import { beforeEach, describe, expect, it } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const { prisma } = await import('../src/lib/db.js');
const { registerInterviewPrepRoutes } = await import('../src/routes/interviewPrep.js');
const { requireProfile } = await import('../src/auth/requireProfile.js');
const { makeApp, makeUser, cookieHeader } = await import('./helpers/routes.js');

const app = makeApp();
registerInterviewPrepRoutes(app, requireProfile);

let alice: Awaited<ReturnType<typeof makeUser>>;
let mallory: Awaited<ReturnType<typeof makeUser>>;

beforeEach(async () => {
  await prisma.prepToDo.deleteMany({});
  await prisma.interviewRoundPrep.deleteMany({});
  await prisma.prepQuestion.deleteMany({});
  await prisma.interviewQuestion.deleteMany({});
  await prisma.lesson.deleteMany({});
  await prisma.interviewPrepBank.deleteMany({});
  await prisma.interviewRound.deleteMany({});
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

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, cookie: string, payload?: unknown) =>
  app.inject({ method, url, headers: cookieHeader(cookie), ...(payload === undefined ? {} : { payload: payload as object }) });

async function bankFor(profileId: string, extra: Record<string, unknown> = {}) {
  return prisma.interviewPrepBank.create({
    data: {
      profileId,
      companyKey: `acme${extra.isPublic ? 'pub' : 'priv'}`,
      companyName: 'Acme',
      role: 'Backend',
      roundType: 'DSA',
      ...extra,
    },
  });
}

async function roundFor(profileId: string) {
  const job = await prisma.job.create({
    data: { url: `https://boards.greenhouse.io/acme/jobs/${Date.now()}-${Math.random()}`, ats: 'greenhouse', company: 'Acme', title: 'Engineer' },
  });
  const application = await prisma.application.create({ data: { profileId, jobId: job.id } });
  return prisma.interviewRound.create({ data: { applicationId: application.id, name: 'Tech screen', sequence: 1 } });
}

describe('interview prep routes', () => {
  it('requires a signed-in profile', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/interview-prep/banks' })).statusCode).toBe(401);
  });

  it('creates a bank with a normalised company key and lists own plus public banks', async () => {
    const created = await call('POST', '/api/interview-prep/banks', alice.cookie, {
      companyName: 'Acme Corp.', role: 'Backend', roundType: 'DSA',
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().bank.companyKey).toBe('acmecorp');

    const own = await bankFor(alice.profile!.id, { companyKey: 'own', companyName: 'Own' });
    const publicOther = await bankFor(mallory.profile!.id, { companyKey: 'pub', isPublic: true });
    await bankFor(mallory.profile!.id, { companyKey: 'private' });

    const listed = (await call('GET', '/api/interview-prep/banks', alice.cookie)).json().banks;
    const ids = listed.map((b: { id: string }) => b.id);
    expect(ids).toContain(created.json().bank.id);
    expect(ids).toContain(own.id);
    expect(ids).toContain(publicOther.id);
    expect(ids).toHaveLength(3);
    expect(listed.find((b: { id: string }) => b.id === own.id)._count.questions).toBe(0);
  });

  it('reads a public bank but not someone else\'s private one', async () => {
    const shared = await bankFor(mallory.profile!.id, { companyKey: 'shared', isPublic: true });
    const hidden = await bankFor(mallory.profile!.id, { companyKey: 'hidden' });
    await prisma.prepQuestion.create({ data: { bankId: shared.id, question: 'Two sum', sequence: 2 } });
    await prisma.prepQuestion.create({ data: { bankId: shared.id, question: 'Reverse list', sequence: 1 } });

    const ok = await call('GET', `/api/interview-prep/banks/${shared.id}`, alice.cookie);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().bank.questions.map((q: { question: string }) => q.question)).toEqual(['Reverse list', 'Two sum']);
    expect((await call('GET', `/api/interview-prep/banks/${hidden.id}`, alice.cookie)).statusCode).toBe(404);
  });

  it('updates and deletes only your own banks', async () => {
    const mine = await bankFor(alice.profile!.id, { companyKey: 'mine' });
    const theirs = await bankFor(mallory.profile!.id, { companyKey: 'theirs' });

    expect((await call('PATCH', `/api/interview-prep/banks/${theirs.id}`, alice.cookie, { description: 'x' })).statusCode).toBe(404);
    expect((await call('DELETE', `/api/interview-prep/banks/${theirs.id}`, alice.cookie)).statusCode).toBe(404);

    const patched = await call('PATCH', `/api/interview-prep/banks/${mine.id}`, alice.cookie, { description: 'Graphs', isPublic: true });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().bank).toMatchObject({ description: 'Graphs', isPublic: true });

    expect((await call('DELETE', `/api/interview-prep/banks/${mine.id}`, alice.cookie)).statusCode).toBe(200);
    expect(await prisma.interviewPrepBank.findUnique({ where: { id: mine.id } })).toBeNull();
  });

  it('adds questions with increasing sequence and enforces bank ownership', async () => {
    const mine = await bankFor(alice.profile!.id, { companyKey: 'mine' });
    const theirs = await bankFor(mallory.profile!.id, { companyKey: 'theirs' });

    const first = await call('POST', `/api/interview-prep/banks/${mine.id}/questions`, alice.cookie, { question: 'Two sum' });
    const second = await call('POST', `/api/interview-prep/banks/${mine.id}/questions`, alice.cookie, { question: 'LRU cache' });
    expect(first.json().question.sequence).toBe(1);
    expect(second.json().question.sequence).toBe(2);

    expect((await call('POST', `/api/interview-prep/banks/${theirs.id}/questions`, alice.cookie, { question: 'x' })).statusCode).toBe(404);
  });

  it('updates and deletes questions only through your own bank', async () => {
    const mine = await bankFor(alice.profile!.id, { companyKey: 'mine' });
    const theirs = await bankFor(mallory.profile!.id, { companyKey: 'theirs' });
    const myQ = await prisma.prepQuestion.create({ data: { bankId: mine.id, question: 'Heap', sequence: 1 } });
    const theirQ = await prisma.prepQuestion.create({ data: { bankId: theirs.id, question: 'Trie', sequence: 1 } });

    expect((await call('PATCH', `/api/interview-prep/questions/${theirQ.id}`, alice.cookie, { mastered: true })).statusCode).toBe(404);
    expect((await call('DELETE', `/api/interview-prep/questions/${theirQ.id}`, alice.cookie)).statusCode).toBe(404);

    const patched = await call('PATCH', `/api/interview-prep/questions/${myQ.id}`, alice.cookie, { mastered: true, notes: 'know it' });
    expect(patched.json().question).toMatchObject({ mastered: true, notes: 'know it' });
    expect((await call('DELETE', `/api/interview-prep/questions/${myQ.id}`, alice.cookie)).statusCode).toBe(200);
    expect(await prisma.prepQuestion.findUnique({ where: { id: myQ.id } })).toBeNull();
  });

  it('links banks to your rounds only, allowing public banks, and unlinks them', async () => {
    const round = await roundFor(alice.profile!.id);
    const theirRound = await roundFor(mallory.profile!.id);
    const mine = await bankFor(alice.profile!.id, { companyKey: 'mine' });
    const publicBank = await bankFor(mallory.profile!.id, { companyKey: 'pub', isPublic: true });
    const privateBank = await bankFor(mallory.profile!.id, { companyKey: 'priv' });

    expect((await call('POST', `/api/interview-prep/rounds/${theirRound.id}/link`, alice.cookie, { bankId: mine.id })).statusCode).toBe(404);
    expect((await call('POST', `/api/interview-prep/rounds/${round.id}/link`, alice.cookie, { bankId: privateBank.id })).statusCode).toBe(404);

    const linked = await call('POST', `/api/interview-prep/rounds/${round.id}/link`, alice.cookie, { bankId: publicBank.id, isOverride: true });
    expect(linked.statusCode).toBe(200);
    expect(linked.json().link).toMatchObject({ roundId: round.id, bankId: publicBank.id, isOverride: true });

    const unlinked = await call('DELETE', `/api/interview-prep/rounds/${round.id}/links/${publicBank.id}`, alice.cookie);
    expect(unlinked.statusCode).toBe(200);
    expect(await prisma.interviewRoundPrep.count({ where: { roundId: round.id } })).toBe(0);
  });

  it('manages study to-dos for your own rounds', async () => {
    const round = await roundFor(alice.profile!.id);
    const theirRound = await roundFor(mallory.profile!.id);

    expect((await call('GET', `/api/interview-prep/rounds/${theirRound.id}/todos`, alice.cookie)).statusCode).toBe(404);
    expect((await call('POST', `/api/interview-prep/rounds/${theirRound.id}/todos`, alice.cookie, { task: 'x' })).statusCode).toBe(404);

    const first = await call('POST', `/api/interview-prep/rounds/${round.id}/todos`, alice.cookie, { task: 'Practice trees', priority: 'high', dueAt: '2026-01-02T00:00:00.000Z' });
    const second = await call('POST', `/api/interview-prep/rounds/${round.id}/todos`, alice.cookie, { task: 'Read design doc' });
    expect(first.json().todo).toMatchObject({ task: 'Practice trees', priority: 'high', sequence: 1 });
    expect(second.json().todo.sequence).toBe(2);

    const listed = (await call('GET', `/api/interview-prep/rounds/${round.id}/todos`, alice.cookie)).json().todos;
    expect(listed).toHaveLength(2);

    const todoId = first.json().todo.id;
    const patched = await call('PATCH', `/api/interview-prep/todos/${todoId}`, alice.cookie, { completed: true, dueAt: '2026-02-01T00:00:00.000Z' });
    expect(patched.json().todo.completed).toBe(true);
    expect(new Date(patched.json().todo.dueAt).toISOString()).toBe('2026-02-01T00:00:00.000Z');

    // Mallory cannot touch Alice's to-do.
    expect((await call('PATCH', `/api/interview-prep/todos/${todoId}`, mallory.cookie, { completed: false })).statusCode).toBe(404);
    expect((await call('DELETE', `/api/interview-prep/todos/${todoId}`, mallory.cookie)).statusCode).toBe(404);

    expect((await call('DELETE', `/api/interview-prep/todos/${todoId}`, alice.cookie)).statusCode).toBe(200);
    expect(await prisma.prepToDo.findUnique({ where: { id: todoId } })).toBeNull();
  });
});
