import { Prisma, type AppStatus } from '../../../../generated/prisma/index.js';

// Applied as atomic SQL predicates, including updates inside transactions. A
// read followed by an unconditional write would race manual confirmation.
const sources: Record<AppStatus, AppStatus[]> = {
  QUEUED: ['QUEUED', 'FAILED', 'CANCELLED', 'NEEDS_INPUT', 'NEEDS_HUMAN', 'PREPARING', 'FILLING', 'REVIEW'],
  PREPARING: ['QUEUED'],
  FILLING: ['PREPARING', 'FILLING', 'NEEDS_INPUT', 'NEEDS_HUMAN', 'REVIEW'],
  NEEDS_INPUT: ['PREPARING', 'FILLING', 'NEEDS_INPUT', 'NEEDS_HUMAN'],
  NEEDS_HUMAN: ['QUEUED', 'PREPARING', 'FILLING', 'NEEDS_INPUT', 'NEEDS_HUMAN', 'REVIEW', 'SUBMITTING', 'FAILED'],
  REVIEW: ['PREPARING', 'FILLING', 'NEEDS_INPUT', 'NEEDS_HUMAN', 'REVIEW', 'SUBMITTING'],
  SUBMITTING: ['PREPARING', 'FILLING', 'REVIEW', 'SUBMITTING'],
  SUBMITTED: ['QUEUED', 'PREPARING', 'FILLING', 'NEEDS_INPUT', 'NEEDS_HUMAN', 'REVIEW', 'SUBMITTING', 'FAILED', 'CANCELLED', 'SUBMITTED'],
  FAILED: ['QUEUED', 'PREPARING', 'FILLING', 'NEEDS_INPUT', 'NEEDS_HUMAN', 'REVIEW', 'SUBMITTING', 'FAILED'],
  CANCELLED: ['QUEUED', 'PREPARING', 'FILLING', 'NEEDS_INPUT', 'NEEDS_HUMAN', 'REVIEW', 'CANCELLED'],
};

export function guardTransition(args: {
  where?: Prisma.ApplicationWhereInput;
  data: Prisma.ApplicationUpdateManyMutationInput;
}): void {
  const status = typeof args.data.status === 'string' ? args.data.status : args.data.status?.set;
  if (!status) return;
  const predicates: Prisma.ApplicationWhereInput[] = [{ status: { in: sources[status] } }];
  if (!['SUBMITTED', 'NEEDS_HUMAN', 'SUBMITTING'].includes(status) && args.data.reconciliationRequired !== false) {
    predicates.push({ reconciliationRequired: false });
  }
  const existingAnd = args.where?.AND;
  args.where = { ...args.where, AND: [
    ...(Array.isArray(existingAnd) ? existingAnd : existingAnd ? [existingAnd] : []),
    ...predicates, ...(status === 'SUBMITTED' ? [] : [{ submittedAt: null }]),
  ] };
  if (status === 'SUBMITTING') args.data.reconciliationRequired = true;
  if (status === 'SUBMITTED') {
    args.data.reconciliationRequired = false;
    args.data.nextRetryAt = null;
  }
}

export const applicationTransitions = Prisma.defineExtension({
  name: 'application-transitions',
  query: {
    application: {
      async update({ args, query }) { guardTransition(args); return query(args); },
      async updateMany({ args, query }) { guardTransition(args); return query(args); },
      async upsert({ args, query }) {
        const guarded = { where: args.where, data: args.update };
        guardTransition(guarded);
        args.where = guarded.where;
        return query(args);
      },
    },
  },
});
