import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { answerForQuestion, questionKey } from '@ja/shared';

const mocks = vi.hoisted(() => ({ pending: vi.fn(), count: vi.fn(), applications: vi.fn(), update: vi.fn(),
  saved: vi.fn(), remember: vi.fn(), resume: vi.fn(), transaction: vi.fn() }));
vi.mock('../src/lib/db.js', () => ({ prisma: {
  pendingQuestion: { findMany: mocks.pending, updateMany: mocks.update },
  application: { count: mocks.count, findMany: mocks.applications },
  answer: { findMany: mocks.saved }, $transaction: mocks.transaction,
} }));
vi.mock('../src/engine/answerBank.js', () => ({ rememberAnswer: mocks.remember }));
vi.mock('../src/engine/resumeAfterAnswers.js', () => ({ resumeAfterAnswers: mocks.resume }));
const { registerQuestionQueueRoutes } = await import('../src/routes/questionQueue.js');

const job = { company: 'Acme', title: 'Engineer', location: 'India' };
const question = { rawLabel: 'Are you authorized to work in India?', helpText: null, fieldKind: 'SELECT',
  options: [{ label: 'Yes' }, { label: 'No' }] };
const row = (n: number, extra: Record<string, unknown> = {}) => ({ ...question,
  id: `question-${n}`, fieldId: `field-${n}`, applicationId: `app-${n}`, answeredAt: null, required: true,
  reason: 'NO_MATCH', answerValue: null, remember: true, createdAt: new Date(),
  application: { id: `app-${n}`, profileId: 'owner', status: 'NEEDS_INPUT', prioritized: false,
    reconciliationRequired: false, submittedAt: null, job: { ...job, id: `posting-${n}` } }, ...extra,
});
let rows: any[];

beforeEach(() => {
  vi.resetAllMocks();
  rows = Array.from({ length: 20 }, (_, i) => row(i));
  mocks.pending.mockImplementation(async ({ where }) => rows.filter(q => !q.answeredAt
    && q.application.profileId === where.application.profileId
    && where.application.status.in.includes(q.application.status)
    && !q.application.reconciliationRequired && !q.application.submittedAt));
  mocks.count.mockResolvedValue(43);
  mocks.update.mockImplementation(async ({ where, data }) => {
    const ids: string[] = typeof where.id === 'string' ? [where.id] : where.id.in;
    const matching = rows.filter(q => ids.includes(q.id) && !q.answeredAt);
    for (const q of matching) Object.assign(q, data);
    return { count: matching.length };
  });
  mocks.applications.mockImplementation(async ({ where }) => [...new Set(rows.map(q => q.applicationId))]
    .filter(id => (!where.id || where.id.in.includes(id)) && rows.filter(q => q.applicationId === id).every(q => q.answeredAt))
    .map(id => ({ id })));
  mocks.transaction.mockImplementation(async ops => Promise.all(ops));
  mocks.saved.mockResolvedValue([]);
  mocks.remember.mockResolvedValue({ id: 'remembered' });
  mocks.resume.mockResolvedValue({ resumed: 'restarted' });
});

async function request(method: 'GET' | 'POST', url: string, payload?: unknown) {
  const app = Fastify();
  registerQuestionQueueRoutes(app, async () => ({ id: 'owner' }) as any);
  const response = await app.inject({ method, url, ...(payload ? { payload } : {}) });
  await app.close();
  return response;
}

describe('shared question identity', () => {
  it('groups identical prompts across employers, selectors and compatible single-choice controls', () => {
    expect(questionKey(question, job)).toBe(questionKey({ ...question, fieldKind: 'RADIO', options: [{ label: 'no' }, { label: 'YES' }] }, { ...job, company: 'Another' }));
  });
  it('separates countries, negation, choices, help text and cardinality', () => {
    for (const change of [
      { rawLabel: 'Are you authorized to work in Canada?' },
      { rawLabel: 'Are you not authorized to work in India?' },
      { options: [{ label: 'Yes' }, { label: 'Not now' }] },
      { helpText: 'Answer about your spouse' }, { fieldKind: 'MULTISELECT' },
    ]) expect(questionKey({ ...question, ...change }, job)).not.toBe(questionKey(question, job));
  });
  it('keeps company and implicit-country answers in their job context', () => {
    for (const rawLabel of ['Why this company?', 'Are you authorized to work?', 'If yes, explain your answer']) {
      const q = { ...question, rawLabel };
      expect(questionKey(q, job)).not.toBe(questionKey(q, { ...job, company: 'Other', location: 'Canada' }));
    }
  });
  it('maps labels without sending option values from a different form', () => {
    expect(answerForQuestion({ ...question, options: [{ label: 'YES' }, { label: 'NO' }] }, 'Yes')).toBe('YES');
    expect(answerForQuestion(question, 'Sometimes')).toBeNull();
    expect(answerForQuestion(question, ['Yes'])).toBeNull();
    expect(answerForQuestion({ ...question, fieldKind: 'MULTISELECT' }, ['Yes'])).toEqual(['Yes']);
  });
});

describe('shared question routes', () => {
  it('returns one question for 20 applications and counts waiting separately', async () => {
    const res = await request('GET', '/api/questions');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ waiting: 43, unlockable: 20 });
    expect(res.json().groups).toHaveLength(1);
    expect(res.json().groups[0].applications).toHaveLength(20);
  });
  it('saves once, fills all matching forms and only resumes fully answered jobs', async () => {
    rows.push(row(20, { id: 'extra', applicationId: 'app-0', rawLabel: 'Notice period?' }));
    rows.push(row(21, { rawLabel: 'Are you authorized to work in the US?' }));
    const res = await request('POST', '/api/questions/answer', { key: questionKey(question, job), value: 'Yes', remember: true });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ applied: 20, unlocked: 19 });
    expect(mocks.remember).toHaveBeenCalledTimes(1);
    // Saved under the rule's canonical key, so the next form skips the gate
    // even when its wording and options differ.
    expect(mocks.remember.mock.calls[0]?.[0]).toMatchObject({ canonicalKey: 'work_auth.authorized' });
    expect(rows.slice(0, 20).every(q => q.answerValue === 'Yes' && q.answeredAt)).toBe(true);
    expect(rows[20].answeredAt).toBeNull();
    expect(rows[21].answeredAt).toBeNull();
    expect(rows[21].answerValue).toBeNull();
    expect(mocks.resume).not.toHaveBeenCalledWith('app-0');
  });
  it('rejects unavailable answers without writing anything', async () => {
    const res = await request('POST', '/api/questions/answer', { key: questionKey(question, job), value: 'Maybe' });
    expect(res.statusCode).toBe(400);
    expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.remember).not.toHaveBeenCalled();
  });
  it('never includes another profile, submitted, cancelled or uncertain applications', async () => {
    rows[0].application.profileId = 'someone-else';
    rows[1].application.status = 'SUBMITTED';
    rows[2].application.status = 'CANCELLED';
    rows[3].application.reconciliationRequired = true;
    const res = await request('POST', '/api/questions/answer', { key: questionKey(question, job), value: 'Yes', remember: false });
    expect(res.json().applied).toBe(16);
    expect(rows.slice(0, 4).every(q => !q.answeredAt)).toBe(true);
    expect(mocks.remember).not.toHaveBeenCalled();
  });
  it('automatically applies remembered answers but keeps new and policy questions', async () => {
    rows[0].reason = 'POLICY';
    rows.push(row(20, { rawLabel: 'What is your notice period?' }));
    mocks.saved.mockResolvedValue([{ canonicalKey: questionKey(question, job), value: 'Yes' }]);
    const res = await request('POST', '/api/questions/reuse');
    expect(res.json().reused).toBe(1);
    expect(rows[0].answeredAt).toBeNull(); expect(rows[20].answeredAt).toBeNull();
    expect(rows.slice(1, 20).every(q => q.answeredAt)).toBe(true);
    expect(mocks.saved.mock.calls[0][0].where).toMatchObject({ profileId: 'owner', source: 'USER' });
  });
  it('reports resume failures while retaining all saved answers for retry', async () => {
    mocks.resume.mockRejectedValue(new Error('Queue unavailable'));
    const res = await request('POST', '/api/questions/answer', { key: questionKey(question, job), value: 'Yes' });
    expect(res.statusCode).toBe(200);
    expect(res.json().resumeFailed).toHaveLength(20);
    expect(rows.every(q => q.answeredAt)).toBe(true);
  });
  it('never merges essays or why-this-company prompts across jobs at the same employer', async () => {
    rows = [row(1, { fieldKind: 'TEXTAREA', options: null, rawLabel: 'Describe a challenging project' }),
      row(2, { fieldKind: 'TEXTAREA', options: null, rawLabel: 'Describe a challenging project' }),
      row(3, { fieldKind: 'TEXT', options: null, rawLabel: 'Why this company?' }),
      row(4, { fieldKind: 'TEXT', options: null, rawLabel: 'Why this company?' })];
    const res = await request('GET', '/api/questions');
    expect(res.json().groups).toHaveLength(4);
    const first = res.json().groups[0];
    await request('POST', '/api/questions/answer', { key: first.key, value: 'My own answer for this role.' });
    expect(rows.filter(q => q.answeredAt)).toHaveLength(1);
  });
  it('puts questions helping priority jobs ahead of more common questions', async () => {
    rows.push(row(20, { rawLabel: 'Notice period?', application: { ...row(20).application, prioritized: true } }));
    const res = await request('GET', '/api/questions');
    expect(res.json().groups[0].question.rawLabel).toBe('Notice period?');
  });
});
