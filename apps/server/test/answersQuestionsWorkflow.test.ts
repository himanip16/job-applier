import { beforeEach, describe, expect, it } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const { normalizeLabel, vectorize, questionKey } = await import('@ja/shared');
const { prisma } = await import('../src/lib/db.js');
const { registerAnswerRoutes } = await import('../src/routes/answers.js');
const { registerQuestionQueueRoutes } = await import('../src/routes/questionQueue.js');
const { requireProfile } = await import('../src/auth/requireProfile.js');
const { makeApp, makeUser, cookieHeader } = await import('./helpers/routes.js');

const app = makeApp();
registerAnswerRoutes(app, requireProfile);
registerQuestionQueueRoutes(app, requireProfile);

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

async function seedAnswer(profileId: string, rawLabel: string, displayValue: string, seed: {
  fieldKind?: 'TEXT' | 'SELECT' | 'MULTISELECT';
  options?: { label: string }[] | null;
  canonicalKey?: string | null;
  companyKey?: string | null;
  timesUsed?: number;
} = {}) {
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

describe('Answers Library (/answers) - Answer Library', () => {
  it('shows only saved answers, not pending questions', async () => {
    // Alice has saved answers
    await seedAnswer(alice.profile!.id, 'Notice period?', '30 days');
    await seedAnswer(alice.profile!.id, 'Work authorization?', 'Yes');

    // Alice also has pending questions in applications
    await seedApplication(alice.profile!.id, { status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Preferred location?' }] });

    const res = await call('GET', '/api/answers', alice.cookie);
    expect(res.statusCode).toBe(200);
    const answers = res.json().answers;
    expect(answers).toHaveLength(2);
    expect(answers.map((a: { rawLabel: string }) => a.rawLabel)).toEqual(['Notice period?', 'Work authorization?']);
    // Pending question should NOT appear in answers
    expect(answers.some((a: { rawLabel: string }) => a.rawLabel === 'Preferred location?')).toBe(false);
  });

  it('allows manual addition of a question and answer', async () => {
    const res = await call('POST', '/api/answers', alice.cookie, { rawLabel: 'Expected salary?', displayValue: '150000' });
    expect(res.statusCode).toBe(200);
    expect(res.json().answer).toMatchObject({ rawLabel: 'Expected salary?', displayValue: '150000', source: 'USER' });

    const listRes = await call('GET', '/api/answers', alice.cookie);
    expect(listRes.json().answers).toHaveLength(1);
  });

  it('allows editing an existing answer', async () => {
    const answer = await seedAnswer(alice.profile!.id, 'Notice period?', '30 days');
    const res = await call('PATCH', `/api/answers/${answer.id}`, alice.cookie, { displayValue: '60 days' });
    expect(res.statusCode).toBe(200);
    expect(res.json().answer.displayValue).toBe('60 days');
  });

  it('allows deleting an answer', async () => {
    const answer = await seedAnswer(alice.profile!.id, 'Notice period?', '30 days');
    const res = await call('DELETE', `/api/answers/${answer.id}`, alice.cookie);
    expect(res.statusCode).toBe(200);
    expect(await prisma.answer.findUnique({ where: { id: answer.id } })).toBeNull();
  });

  it('does not show answers from other profiles', async () => {
    await seedAnswer(alice.profile!.id, 'Alice answer', 'Alice value');
    await seedAnswer(mallory.profile!.id, 'Mallory answer', 'Mallory value');

    const res = await call('GET', '/api/answers', alice.cookie);
    expect(res.json().answers).toHaveLength(1);
    expect(res.json().answers[0].rawLabel).toBe('Alice answer');
  });

  it('shows answers sorted by times used, then by updated', async () => {
    await seedAnswer(alice.profile!.id, 'Rare', 'a', { timesUsed: 1 });
    await seedAnswer(alice.profile!.id, 'Common', 'b', { timesUsed: 9 });
    await seedAnswer(alice.profile!.id, 'Newer common', 'c', { timesUsed: 9 });

    const res = await call('GET', '/api/answers', alice.cookie);
    const answers = res.json().answers;
    expect(answers.map((a: { rawLabel: string }) => a.rawLabel)).toEqual(['Common', 'Newer common', 'Rare']);
  });
});

describe('Questions Queue (/questions) - Questions Needing Answers', () => {
  it('shows only unanswered questions blocking applications', async () => {
    // Alice has saved answers
    await seedAnswer(alice.profile!.id, 'Notice period?', '30 days');

    // Alice has pending questions
    await seedApplication(alice.profile!.id, { status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Preferred location?' }] });
    await seedApplication(alice.profile!.id, { status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Work authorization?' }] });

    const res = await call('GET', '/api/questions', alice.cookie);
    expect(res.statusCode).toBe(200);
    const groups = res.json().groups;
    expect(groups).toHaveLength(2);
    // Saved answer should NOT appear in questions queue
    expect(groups.some((g: { question: { rawLabel: string } }) => g.question.rawLabel === 'Notice period?')).toBe(false);
  });

  it('does not show questions from submitted or cancelled applications', async () => {
    await seedApplication(alice.profile!.id, { status: 'SUBMITTED', pending: [{ rawLabel: 'Should not show?' }] });
    await seedApplication(alice.profile!.id, { status: 'CANCELLED', pending: [{ rawLabel: 'Should not show?' }] });

    const res = await call('GET', '/api/questions', alice.cookie);
    expect(res.json().groups).toHaveLength(0);
  });

  it('groups identical questions across applications', async () => {
    await seedApplication(alice.profile!.id, { company: 'Acme', status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Notice period?' }] });
    await seedApplication(alice.profile!.id, { company: 'Another Co', status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Notice period?' }] });

    const res = await call('GET', '/api/questions', alice.cookie);
    expect(res.json().groups).toHaveLength(1);
    expect(res.json().groups[0].applications).toHaveLength(2);
  });

  it('separates different questions even on the same application', async () => {
    await seedApplication(alice.profile!.id, { status: 'NEEDS_INPUT', pending: [
      { rawLabel: 'Notice period?' },
      { rawLabel: 'Work authorization?' },
    ] });

    const res = await call('GET', '/api/questions', alice.cookie);
    expect(res.json().groups).toHaveLength(2);
  });
});

describe('Answer Lifecycle - Questions to Answers', () => {
  it('answering a question saves it to the answer library when remember=true', async () => {
    const application = await seedApplication(alice.profile!.id, { status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Notice period?' }] });

    const key = questionKey({ rawLabel: 'Notice period?', fieldKind: 'TEXT', options: null }, { company: 'Acme', title: 'Engineer', location: 'US' });
    const res = await call('POST', '/api/questions/answer', alice.cookie, { key, value: '30 days', remember: true });
    expect(res.statusCode).toBe(200);

    // Answer should now be in the library
    const answersRes = await call('GET', '/api/answers', alice.cookie);
    expect(answersRes.json().answers).toHaveLength(1);
    expect(answersRes.json().answers[0].rawLabel).toBe('Notice period?');
    expect(answersRes.json().answers[0].displayValue).toBe('30 days');
  });

  it('answering a question does NOT save to library when remember=false', async () => {
    const application = await seedApplication(alice.profile!.id, { status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Notice period?' }] });

    const key = questionKey({ rawLabel: 'Notice period?', fieldKind: 'TEXT', options: null }, { company: 'Acme', title: 'Engineer', location: 'US' });
    const res = await call('POST', '/api/questions/answer', alice.cookie, { key, value: '30 days', remember: false });
    expect(res.statusCode).toBe(200);

    // Answer should NOT be in the library
    const answersRes = await call('GET', '/api/answers', alice.cookie);
    expect(answersRes.json().answers).toHaveLength(0);
  });

  it('reusing saved answers applies them to pending questions', async () => {
    // Save an answer
    await seedAnswer(alice.profile!.id, 'Notice period?', '30 days', { canonicalKey: 'notice_period' });

    // Create pending question with same canonical key
    const application = await seedApplication(alice.profile!.id, { status: 'NEEDS_INPUT', pending: [{ rawLabel: 'What is your notice period?' }] });
    await prisma.pendingQuestion.updateMany({
      where: { applicationId: application.id },
      data: { canonicalKey: 'notice_period' },
    });

    const res = await call('POST', '/api/questions/reuse', alice.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().reused).toBeGreaterThan(0);

    // Question should no longer be in the queue
    const queueRes = await call('GET', '/api/questions', alice.cookie);
    expect(queueRes.json().groups).toHaveLength(0);
  });

  it('deleting an answer removes it from the library', async () => {
    const answer = await seedAnswer(alice.profile!.id, 'Notice period?', '30 days');

    const res = await call('DELETE', `/api/answers/${answer.id}`, alice.cookie);
    expect(res.statusCode).toBe(200);

    const answersRes = await call('GET', '/api/answers', alice.cookie);
    expect(answersRes.json().answers).toHaveLength(0);
  });

  it('editing an answer updates the reusable value', async () => {
    const answer = await seedAnswer(alice.profile!.id, 'Notice period?', '30 days');

    const res = await call('PATCH', `/api/answers/${answer.id}`, alice.cookie, { displayValue: '60 days' });
    expect(res.statusCode).toBe(200);

    const answersRes = await call('GET', '/api/answers', alice.cookie);
    expect(answersRes.json().answers[0].displayValue).toBe('60 days');
  });
});

describe('No Duplicate Questions in Queue', () => {
  it('does not show the same question twice', async () => {
    await seedApplication(alice.profile!.id, { company: 'Acme', status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Notice period?' }] });
    await seedApplication(alice.profile!.id, { company: 'Another Co', status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Notice period?' }] });

    const res = await call('GET', '/api/questions', alice.cookie);
    expect(res.json().groups).toHaveLength(1);
    expect(res.json().groups[0].applications).toHaveLength(2);
  });

  it('separates questions with different meanings', async () => {
    await seedApplication(alice.profile!.id, { status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Are you authorized to work in the US?' }] });
    await seedApplication(alice.profile!.id, { status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Are you authorized to work in Canada?' }] });

    const res = await call('GET', '/api/questions', alice.cookie);
    expect(res.json().groups).toHaveLength(2);
  });
});

describe('One Answer Reusable Across Applications', () => {
  it('one saved answer can be reused for multiple applications', async () => {
    // Save an answer
    await seedAnswer(alice.profile!.id, 'Notice period?', '30 days', { canonicalKey: 'notice_period' });

    // Create multiple applications with the same question
    const app1 = await seedApplication(alice.profile!.id, { company: 'Acme', status: 'NEEDS_INPUT', pending: [{ rawLabel: 'What is your notice period?' }] });
    const app2 = await seedApplication(alice.profile!.id, { company: 'Another Co', status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Notice period?' }] });
    await prisma.pendingQuestion.updateMany({
      where: { applicationId: { in: [app1.id, app2.id] } },
      data: { canonicalKey: 'notice_period' },
    });

    const res = await call('POST', '/api/questions/reuse', alice.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().reused).toBe(1);
    expect(res.json().unlocked).toBe(2);
  });
});

describe('Policy Questions Require Human Input', () => {
  it('policy questions are not auto-reused from saved answers', async () => {
    // Save an answer
    await seedAnswer(alice.profile!.id, 'Consent?', 'Yes', { canonicalKey: 'policy_consent' });

    // Create pending policy question
    const application = await seedApplication(alice.profile!.id, { status: 'NEEDS_INPUT', pending: [{ rawLabel: 'Do you agree to terms?' }] });
    await prisma.pendingQuestion.updateMany({
      where: { applicationId: application.id },
      data: { canonicalKey: 'policy_consent', reason: 'POLICY' },
    });

    const res = await call('POST', '/api/questions/reuse', alice.cookie);
    expect(res.statusCode).toBe(200);
    // Policy questions should NOT be auto-reused
    expect(res.json().reused).toBe(0);

    // Question should still be in the queue
    const queueRes = await call('GET', '/api/questions', alice.cookie);
    expect(queueRes.json().groups).toHaveLength(1);
  });
});
