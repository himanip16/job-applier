import { answerForQuestion, matchCanonical, normalizeLabel, questionKey, type QueueQuestion } from '@ja/shared';
import { prisma, type Prisma } from '../lib/db.js';
import { rememberAnswer } from './answerBank.js';
import { resumeAfterAnswers } from './resumeAfterAnswers.js';

/**
 * The one way a pending question gets answered.
 *
 * Both answering surfaces submit through here: the global queue
 * (/api/questions/*) and the per-application popup
 * (POST /api/applications/:id/answers). A submission is keyed by
 * questionKey() — the shared question identity — so answering it once
 * updates every compatible waiting form, across applications, and (when
 * `remember` is set) saves the answer to the bank exactly once.
 */

export const eligibleApplicationWhere = (profileId: string): Prisma.ApplicationWhereInput => ({
  profileId, submittedAt: null, reconciliationRequired: false,
  status: { in: ['NEEDS_INPUT', 'NEEDS_HUMAN', 'FAILED'] },
});

/** Every still-open question on eligible applications, oldest first. */
export async function loadPendingQuestions(profileId: string, applicationId?: string) {
  return prisma.pendingQuestion.findMany({
    where: { answeredAt: null, ...(applicationId ? { applicationId } : {}), application: eligibleApplicationWhere(profileId) },
    include: { application: { select: {
      id: true, prioritized: true,
      job: { select: { id: true, title: true, company: true, location: true } },
    } } },
    orderBy: { createdAt: 'asc' },
  });
}

export type PendingQuestionRow = Awaited<ReturnType<typeof loadPendingQuestions>>[number];

export const pendingField = (q: PendingQuestionRow): QueueQuestion =>
  ({ ...q, options: q.options as QueueQuestion['options'] });

export const pendingQuestionKey = (q: PendingQuestionRow): string =>
  questionKey(pendingField(q), q.application.job);

/** One row per shared question, with every application it is blocking. */
export function groupQuestions(rows: PendingQuestionRow[]) {
  const groups = new Map<string, { key: string; question: PendingQuestionRow; applications: Map<string, PendingQuestionRow['application']> }>();
  for (const row of rows) {
    const key = pendingQuestionKey(row);
    const group = groups.get(key) ?? { key, question: row, applications: new Map() };
    group.applications.set(row.applicationId, row.application);
    groups.set(key, group);
  }
  return [...groups.values()].map(g => ({
    key: g.key,
    question: { ...g.question, application: undefined },
    applications: [...g.applications.values()].map(a => ({
      id: a.id, title: a.job.title, company: a.job.company, prioritized: a.prioritized,
    })).sort((a, b) => Number(b.prioritized) - Number(a.prioritized)),
  })).sort((a, b) => Number(b.applications.some(j => j.prioritized)) - Number(a.applications.some(j => j.prioritized))
    || b.applications.length - a.applications.length);
}

/**
 * Answer every pending row sharing `key` with one value, mapped onto each
 * form's own option labels. Remembers the answer once when asked.
 * Returns the IDs of the applications that received the answer.
 */
export async function applyGroupedAnswer(
  profileId: string,
  rows: PendingQuestionRow[],
  key: string,
  value: string | string[],
  remember: boolean,
): Promise<string[]> {
  const matches = rows.filter(q => pendingQuestionKey(q) === key);
  if (!matches.length) return [];
  const mapped = matches.map(q => ({ q, value: answerForQuestion(pendingField(q), value) }));
  if (mapped.some(m => m.value === null)) throw new Error('Choose an available answer for this question.');
  if (remember) {
    const q = matches[0]!;
    const canonical = matchCanonical(q.rawLabel);
    // Save under the rule's canonical key when there is one ("contact.phone"),
    // not the form-specific key: the next application then matches it in the
    // canonical tier without waiting for identical wording and options.
    await rememberAnswer({
      profileId, canonicalKey: canonical?.key ?? key, rawLabel: q.rawLabel, value,
      displayValue: Array.isArray(value) ? value.join(', ') : value,
      fieldKind: q.fieldKind, options: pendingField(q).options ?? undefined,
      source: 'USER', confidence: 1,
      scope: canonical?.perCompany ? 'PER_COMPANY' : 'GLOBAL',
      companyKey: canonical?.perCompany ? normalizeLabel(q.application.job.company) : undefined,
    });
  }
  // Compatible forms can have differently cased option labels. Group writes
  // by the mapped value, preserving each form's exact answer representation.
  const writes = new Map<string, { ids: string[]; value: string | string[] }>();
  for (const { q, value } of mapped) {
    const serialized = JSON.stringify(value);
    const group = writes.get(serialized) ?? { ids: [], value: value! };
    group.ids.push(q.id);
    writes.set(serialized, group);
  }
  await prisma.$transaction([...writes.values()].map(({ ids, value }) => prisma.pendingQuestion.updateMany({
    where: { id: { in: ids }, answeredAt: null, application: eligibleApplicationWhere(profileId) },
    data: { answerValue: value as Prisma.InputJsonValue, answeredAt: new Date(), remember },
  })));
  return [...new Set(matches.map(q => q.applicationId))];
}

/**
 * Delete every pending row sharing `key` without answering it - the queue's
 * "don't ask me, try without it". Rows are removed outright (unlike Skip,
 * which is session-local), and the caller resumes applications left with
 * no open questions; a form that truly requires the field will ask again
 * when the worker re-reads it. Returns how many rows were deleted and the
 * applications they were blocking.
 */
export async function deleteGroupedQuestion(
  profileId: string,
  rows: PendingQuestionRow[],
  key: string,
): Promise<{ deleted: number; applicationIds: string[] }> {
  const matches = rows.filter(q => pendingQuestionKey(q) === key);
  if (!matches.length) return { deleted: 0, applicationIds: [] };
  const { count } = await prisma.pendingQuestion.deleteMany({
    where: { id: { in: matches.map(q => q.id) }, answeredAt: null, application: eligibleApplicationWhere(profileId) },
  });
  return { deleted: count, applicationIds: [...new Set(matches.map(q => q.applicationId))] };
}

/** Restart every affected application that has no open questions left. */
export async function resumeCompletedApplications(ids: string[]) {
  if (!ids.length) return { unlocked: 0, resumeFailed: [] as string[] };
  const ready = await prisma.application.findMany({
    where: { id: { in: ids }, pending: { none: { answeredAt: null } },
      status: { in: ['NEEDS_INPUT', 'NEEDS_HUMAN', 'FAILED'] }, submittedAt: null, reconciliationRequired: false },
    orderBy: [{ prioritized: 'desc' }, { createdAt: 'asc' }], select: { id: true },
  });
  const results = await Promise.allSettled(ready.map(a => resumeAfterAnswers(a.id)));
  return {
    unlocked: results.filter(r => r.status === 'fulfilled' && r.value.resumed !== 'waiting').length,
    resumeFailed: ready.filter((_, i) => results[i]!.status === 'rejected').map(a => a.id),
  };
}
