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
  // Question-specific: only a MATCHING application that is actively
  // consuming this answer blocks the edit. Unrelated running applications
  // never freeze the bank, and matching queued/waiting ones simply receive
  // the new value (the PATCH rewrites their pending questions).
  //
  // Actively consuming means this answer is already recorded for the
  // application (pending question or checkpointed field-plan MEMORY row -
  // that is what `matches` means) AND a worker owns it now, or it is in
  // REVIEW/SUBMITTING where the filled browser form is about to be sent.
  // A worker-owned QUEUED row is pre-resolve: claiming precedes resolving,
  // so it will read the edited value when it prepares.
  //
  // Residual window: a worker can hold this answer in memory between
  // resolving a step and checkpointing its plan, invisible here. That
  // window is closed at the submit boundary instead - the FIELD_PLAN
  // entry carries savedAnswerUpdatedAt and finishApplication refuses to
  // submit a value the bank no longer holds (see submission.ts).
  const active = matches.filter(app =>
    app.status === 'SUBMITTING' ||
    app.status === 'REVIEW' ||
    (app.executionOwner !== null && ['PREPARING', 'FILLING'].includes(app.status)));
  const queued = matches.filter(app => app.status === 'QUEUED' && !active.includes(app));
  const waiting = matches.filter(app => app.status !== 'QUEUED' && !active.includes(app) && !app.reconciliationRequired);
  return { queued: queued.length, waiting: waiting.length, inProgress: active.length,
    applications: [...queued, ...waiting], active };
}
