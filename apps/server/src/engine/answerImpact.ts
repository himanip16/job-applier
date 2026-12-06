import { normalizeLabel, questionKey, type QueueQuestion } from '@ja/shared';
import { prisma, type Answer, type Prisma } from '../lib/db.js';

export const editableApplications = (profileId: string): Prisma.ApplicationWhereInput => ({
  profileId, submittedAt: null, status: { notIn: ['SUBMITTED', 'CANCELLED'] },
});

export async function loadAnswerApplications(profileId: string, db: Pick<typeof prisma, 'application'> = prisma) {
  return db.application.findMany({ where: editableApplications(profileId), include: { job: true, pending: true } });
}
type Application = Awaited<ReturnType<typeof loadAnswerApplications>>[number];

export function questionUsesAnswer(q: QueueQuestion, app: Application, answer: Answer): boolean {
  if (answer.canonicalKey?.startsWith('shared:')) return questionKey(q, app.job) === answer.canonicalKey;
  return normalizeLabel(q.rawLabel) === answer.normalizedLabel
    && (!answer.companyKey || answer.companyKey === normalizeLabel(app.job.company));
}

export function answerImpact(answer: Answer, applications: Application[]) {
  const matches = applications.filter(app => app.pending.some(q => questionUsesAnswer({ ...q, options: q.options as QueueQuestion['options'] }, app, answer))
    || (Array.isArray(app.fieldPlan) && app.fieldPlan.some(row => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
      return row.savedAnswerId === answer.id || (typeof row.label === 'string'
        && normalizeLabel(row.label) === answer.normalizedLabel && /^MEMORY_/.test(String(row.source)));
    })));
  // A worker may have read this answer without having checkpointed its field
  // plan yet. Edits wait while a live worker can still submit an older value.
  const active = applications.filter(app => app.executionOwner !== null || ['PREPARING', 'FILLING', 'SUBMITTING', 'REVIEW'].includes(app.status));
  const queued = matches.filter(app => app.status === 'QUEUED' && !active.includes(app));
  const waiting = matches.filter(app => app.status !== 'QUEUED' && !active.includes(app) && !app.reconciliationRequired);
  return { queued: queued.length, waiting: waiting.length, inProgress: active.length,
    applications: [...queued, ...waiting], active };
}
