import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { answerForQuestion, matchCanonical, questionKey, type QueueQuestion } from '@ja/shared';
import { prisma, type Prisma } from '../lib/db.js';
import { rememberAnswer } from '../engine/answerBank.js';
import { resumeAfterAnswers } from '../engine/resumeAfterAnswers.js';
import type { RequireProfile } from './types.js';

const eligible = (profileId: string): Prisma.ApplicationWhereInput => ({
  profileId, submittedAt: null, reconciliationRequired: false,
  status: { in: ['NEEDS_INPUT', 'NEEDS_HUMAN', 'FAILED'] },
});

async function pending(profileId: string, applicationId?: string) {
  return prisma.pendingQuestion.findMany({
    where: { answeredAt: null, ...(applicationId ? { applicationId } : {}), application: eligible(profileId) },
    include: { application: { select: {
      id: true, prioritized: true,
      job: { select: { id: true, title: true, company: true, location: true } },
    } } },
    orderBy: { createdAt: 'asc' },
  });
}

type Row = Awaited<ReturnType<typeof pending>>[number];
const field = (q: Row): QueueQuestion => ({ ...q, options: q.options as QueueQuestion['options'] });
const keyOf = (q: Row) => questionKey(field(q), q.application.job);

export function groupQuestions(rows: Row[]) {
  const groups = new Map<string, { key: string; question: Row; applications: Map<string, Row['application']> }>();
  for (const row of rows) {
    const key = keyOf(row);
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

async function applyAnswer(profileId: string, rows: Row[], key: string, value: string | string[], remember: boolean) {
  const matches = rows.filter(q => keyOf(q) === key);
  if (!matches.length) return [];
  const mapped = matches.map(q => ({ q, value: answerForQuestion(field(q), value) }));
  if (mapped.some(m => m.value === null)) throw new Error('Choose an available answer for this question.');
  if (remember) {
    const q = matches[0]!;
    // Save under the rule's canonical key when there is one ("contact.phone"),
    // not the form-specific key: the next application then matches it in the
    // canonical tier without waiting for identical wording and options.
    await rememberAnswer({
      profileId, canonicalKey: matchCanonical(q.rawLabel)?.key ?? key, rawLabel: q.rawLabel, value,
      displayValue: Array.isArray(value) ? value.join(', ') : value,
      fieldKind: q.fieldKind, options: field(q).options ?? undefined,
      source: 'USER', confidence: 1,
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
    where: { id: { in: ids }, answeredAt: null, application: eligible(profileId) },
    data: { answerValue: value as Prisma.InputJsonValue, answeredAt: new Date(), remember },
  })));
  return [...new Set(matches.map(q => q.applicationId))];
}

async function resumeComplete(ids: string[]) {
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

export function registerQuestionQueueRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  app.get('/api/questions', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const [rows, waiting] = await Promise.all([
      pending(profile.id),
      prisma.application.count({ where: { profileId: profile.id, submittedAt: null,
        OR: [{ status: { in: ['NEEDS_INPUT', 'NEEDS_HUMAN', 'REVIEW'] } },
          { status: 'FAILED', pending: { some: { answeredAt: null } } }] } }),
    ]);
    return { groups: groupQuestions(rows), waiting, unlockable: new Set(rows.map(q => q.applicationId)).size };
  });

  app.post('/api/questions/answer', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { key, value, remember } = z.object({ key: z.string(),
      value: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)]),
      remember: z.boolean().default(true),
    }).parse(req.body);
    const rows = await pending(profile.id);
    const matches = rows.filter(q => keyOf(q) === key);
    if (!matches.length) return reply.code(409).send({ error: 'This question has already been answered. Refresh the queue.' });
    if (matches.some(q => answerForQuestion(field(q), value) === null)) {
      return reply.code(400).send({ error: 'Choose an available answer for this question.' });
    }
    const ids = await applyAnswer(profile.id, rows, key, value, remember);
    return { ok: true, applied: ids.length, ...(await resumeComplete(ids)) };
  });

  // Read the queue and resume ready applications once for the entire form,
  // rather than once per answer. Report partial failures without losing drafts.
  app.post('/api/questions/answers', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { answers } = z.object({ answers: z.array(z.object({
      key: z.string(),
      value: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)]),
      remember: z.boolean().default(true),
    })).min(1).max(100).refine(items => new Set(items.map(a => a.key)).size === items.length,
      'Each question may only be answered once per request.') }).parse(req.body);
    const rows = await pending(profile.id);
    const affected = new Set<string>();
    const results: { key: string; ok: boolean; error?: string }[] = [];
    for (let offset = 0; offset < answers.length; offset += 4) {
      const batch = await Promise.all(answers.slice(offset, offset + 4).map(async answer => {
        try {
          const matches = rows.filter(q => keyOf(q) === answer.key);
          if (!matches.length) {
            return { key: answer.key, ok: false, error: 'This question has already been answered. Refresh the queue.' };
          }
          if (matches.some(q => answerForQuestion(field(q), answer.value) === null)) {
            return { key: answer.key, ok: false, error: 'Choose an available answer for this question.' };
          }
          const ids = await applyAnswer(profile.id, rows, answer.key, answer.value, answer.remember);
          ids.forEach(id => affected.add(id));
          return { key: answer.key, ok: true };
        } catch (error) {
          req.log.error({ err: error }, 'Could not save shared answer');
          return { key: answer.key, ok: false, error: 'Could not save this answer. Please try again.' };
        }
      }));
      results.push(...batch);
    }
    const ids = [...affected];
    const resumed = await resumeComplete(ids).catch(error => {
      req.log.error({ err: error }, 'Answers saved but resume failed');
      return { unlocked: 0, resumeFailed: ids };
    });
    return { results, ...resumed };
  });

  // Explicit mutation: opening the queue asks to reuse previously confirmed
  // answers. Suggestions and sensitive policy questions still need a person.
  app.post('/api/questions/reuse', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { applicationId } = z.object({ applicationId: z.string().optional() }).parse(req.body ?? {});
    const rows = await pending(profile.id, applicationId);
    const saved = await prisma.answer.findMany({ where: { profileId: profile.id, source: 'USER',
      canonicalKey: { in: [...new Set(rows.filter(q => q.reason !== 'POLICY').map(keyOf))] } },
      orderBy: { updatedAt: 'desc' } });
    const affected = new Set<string>();
    const used = new Set<string>();
    for (const answer of saved) {
      if (!answer.canonicalKey || used.has(answer.canonicalKey)) continue;
      used.add(answer.canonicalKey);
      const value = answer.value;
      if (typeof value !== 'string' && !(Array.isArray(value) && value.every(v => typeof v === 'string'))) continue;
      const safe = rows.filter(q => q.reason !== 'POLICY' && answerForQuestion(field(q), value as string | string[]) !== null);
      for (const id of await applyAnswer(profile.id, safe, answer.canonicalKey, value as string | string[], true)) affected.add(id);
    }
    // Also retry any completed rows whose enqueue failed on a previous request.
    const completed = await prisma.application.findMany({ where: { ...eligible(profile.id),
      ...(applicationId ? { id: applicationId } : {}),
      pending: { some: { answeredAt: { not: null } }, none: { answeredAt: null } } }, select: { id: true } });
    for (const a of completed) affected.add(a.id);
    return { reused: used.size, ...(await resumeComplete([...affected])) };
  });
}
