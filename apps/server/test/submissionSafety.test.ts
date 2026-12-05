import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '../../../generated/prisma/index.js';
import { guardTransition } from '../src/lib/applicationTransitions.js';

const state = vi.hoisted(() => ({
  app: { id: 'app', profileId: 'profile', jobId: 'job', status: 'SUBMITTING', reconciliationRequired: true, submittedAt: null as Date | null, nextRetryAt: null },
  events: [] as any[],
  failOutbox: false,
  lead: vi.fn(),
  learn: vi.fn(),
  emit: vi.fn(),
  privateAnswers: new WeakSet<object>(),
}));
vi.mock('../src/lib/config.js', () => ({ config: {}, artifactsDir: '/tmp/submission-safety' }));
vi.mock('../src/lib/events.js', () => ({ bus: { emitEvent: state.emit } }));
vi.mock('../src/engine/browserEdits.js', () => ({ thisApplicationOnly: state.privateAnswers }));
vi.mock('../src/engine/leadSync.js', () => ({ markLeadApplied: state.lead }));
vi.mock('../src/engine/answerPersister.js', () => ({ persistLearnedAnswers: state.learn }));
vi.mock('../src/lib/db.js', () => {
  const db = {
    application: {
      updateMany: vi.fn(async ({ data }: any) => { Object.assign(state.app, data); return { count: 1 }; }),
      update: vi.fn(async ({ data }: any) => { Object.assign(state.app, data); return { ...state.app }; }),
    },
    outboxEvent: {
      create: vi.fn(async ({ data }: any) => {
        if (state.failOutbox) throw new Error('outbox unavailable');
        state.events.push(JSON.parse(JSON.stringify({ id: `event-${state.events.length}`, attempts: 0, deliveredAt: null, ...data })));
      }),
      findMany: vi.fn(async () => state.events.filter((e) => !e.deliveredAt)),
      update: vi.fn(async ({ where, data }: any) => { Object.assign(state.events.find((e) => e.id === where.id), data); }),
    },
  };
  return { prisma: { ...db, $transaction: async (fn: any) => {
    const app = { ...state.app };
    const events = [...state.events];
    try { return await fn(db); } catch (err) { state.app = app; state.events = events; throw err; }
  } } };
});
const { markSubmitted, SubmissionPersistenceError } = await import('../src/engine/applicationStatus.js');
const { deliverOutboxEvents } = await import('../src/engine/outbox.js');

beforeEach(() => {
  state.app = { id: 'app', profileId: 'profile', jobId: 'job', status: 'SUBMITTING', reconciliationRequired: true, submittedAt: null, nextRetryAt: null };
  state.events = [];
  state.failOutbox = false;
  state.lead.mockReset().mockResolvedValue(undefined);
  state.learn.mockReset().mockResolvedValue(undefined);
  state.emit.mockReset().mockResolvedValue(undefined);
});

function allowed(current: { status: string; reconciliationRequired: boolean; submittedAt?: Date | null }, target: string, reconcile = false) {
  const args: { where: Prisma.ApplicationWhereInput; data: Prisma.ApplicationUpdateManyMutationInput } = {
    where: { id: 'app' }, data: { status: target as any, ...(reconcile ? { reconciliationRequired: false } : {}) },
  };
  guardTransition(args);
  return (args.where.AND as Prisma.ApplicationWhereInput[]).every((clause) => {
    if (clause.status) return (clause.status as { in: string[] }).in.includes(current.status);
    if (clause.reconciliationRequired === false) return !current.reconciliationRequired;
    if (clause.submittedAt === null) return !current.submittedAt;
    return true;
  });
}

describe('central application transitions', () => {
  it.each(['FAILED', 'CANCELLED', 'QUEUED', 'PREPARING', 'FILLING', 'NEEDS_HUMAN'])('cannot turn confirmed submission into %s, even through reconciliation', (target) => {
    expect(allowed({ status: 'SUBMITTED', reconciliationRequired: false }, target, true)).toBe(false);
  });
  it('blocks every retry path until an uncertain outcome is explicitly reconciled', () => {
    for (const status of ['SUBMITTING', 'NEEDS_HUMAN']) {
      for (const target of ['QUEUED', 'PREPARING', 'FAILED', 'CANCELLED', 'REVIEW']) {
        expect(allowed({ status, reconciliationRequired: true }, target)).toBe(false);
      }
    }
    expect(allowed({ status: 'NEEDS_HUMAN', reconciliationRequired: true }, 'FAILED', true)).toBe(true);
    expect(allowed({ status: 'FAILED', reconciliationRequired: false, submittedAt: new Date() }, 'QUEUED')).toBe(false);
  });
  it('marks submit attempts for reconciliation and clears retries only on confirmed success', () => {
    const args: { where: Prisma.ApplicationWhereInput; data: Prisma.ApplicationUpdateManyMutationInput } = {
      where: { id: 'app', AND: { profileId: 'owner' } }, data: { status: 'SUBMITTING' },
    };
    guardTransition(args);
    expect(args.data.reconciliationRequired).toBe(true);
    expect(args.where.AND).toContainEqual({ profileId: 'owner' });
    args.data = { status: 'SUBMITTED' };
    guardTransition(args);
    expect(args.data).toMatchObject({ reconciliationRequired: false, nextRetryAt: null });
  });
});

describe('post-submission bookkeeping', () => {
  it('retries lead and answer failures separately while keeping SUBMITTED', async () => {
    const answer = { source: 'USER', value: 'yes', displayValue: 'yes', remember: true, confidence: 1 } as any;
    await markSubmitted('app', 'Application received', { fields: [], answers: new Map([['field', answer]]), companyKey: 'acme' });
    expect(state.app.status).toBe('SUBMITTED');
    expect(state.events).toHaveLength(1);
    state.lead.mockRejectedValueOnce(new Error('lead sync failed'));
    expect((await deliverOutboxEvents()).failed).toBe(1);
    expect(state.app.status).toBe('SUBMITTED');
    expect(state.learn).not.toHaveBeenCalled();
    state.learn.mockRejectedValueOnce(new Error('answer store failed'));
    expect((await deliverOutboxEvents()).failed).toBe(1);
    expect(state.events[0].deliveredAt).toBeNull();
    expect((await deliverOutboxEvents()).delivered).toBe(1);
    expect(state.app.status).toBe('SUBMITTED');
    expect(state.events[0].deliveredAt).toBeTruthy();
  });
  it('keeps reconciliation required if recording confirmation and outbox cannot commit', async () => {
    state.app.status = 'REVIEW';
    state.app.reconciliationRequired = false;
    state.failOutbox = true;
    await expect(markSubmitted('app', 'Application received')).rejects.toBeInstanceOf(SubmissionPersistenceError);
    expect(state.app.status).toBe('REVIEW');
    expect(state.app.reconciliationRequired).toBe(true);
    expect(state.events).toHaveLength(0);
  });
  it('does not lose confirmation when the status event fails, and excludes private answers from the outbox', async () => {
    const privateAnswer = { source: 'USER', value: 'private', remember: true } as any;
    state.privateAnswers.add(privateAnswer);
    state.emit.mockRejectedValueOnce(new Error('event stream unavailable'));
    await markSubmitted('app', 'Application received', { fields: [], answers: new Map([['private', privateAnswer]]), companyKey: 'acme' });
    expect(state.app.status).toBe('SUBMITTED');
    expect(state.events[0].payload.learned.answers).toEqual([]);
  });
});
