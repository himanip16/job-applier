import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { answerForQuestion } from '@ja/shared';
import { prisma } from '../lib/db.js';
import {
  applyGroupedAnswer, deleteGroupedQuestion, eligibleApplicationWhere, groupQuestions,
  loadPendingQuestions, pendingField, pendingQuestionKey, resumeCompletedApplications,
} from '../engine/answerSubmission.js';
import type { RequireProfile } from './types.js';

// The HTTP surface of the shared queue. All answering goes through
// engine/answerSubmission.ts — the same grouped save the per-application
// popup uses — so a question answered anywhere lands everywhere it blocks.

export function registerQuestionQueueRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  app.get('/api/questions', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const [rows, waiting] = await Promise.all([
      loadPendingQuestions(profile.id),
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
    const rows = await loadPendingQuestions(profile.id);
    const matches = rows.filter(q => pendingQuestionKey(q) === key);
    if (!matches.length) return reply.code(409).send({ error: 'This question has already been answered. Refresh the queue.' });
    if (matches.some(q => answerForQuestion(pendingField(q), value) === null)) {
      return reply.code(400).send({ error: 'Choose an available answer for this question.' });
    }
    const ids = await applyGroupedAnswer(profile.id, rows, key, value, remember);
    return { ok: true, applied: ids.length, ...(await resumeCompletedApplications(ids)) };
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
    const rows = await loadPendingQuestions(profile.id);
    const affected = new Set<string>();
    const results: { key: string; ok: boolean; error?: string }[] = [];
    for (let offset = 0; offset < answers.length; offset += 4) {
      const batch = await Promise.all(answers.slice(offset, offset + 4).map(async answer => {
        try {
          const matches = rows.filter(q => pendingQuestionKey(q) === answer.key);
          if (!matches.length) {
            return { key: answer.key, ok: false, error: 'This question has already been answered. Refresh the queue.' };
          }
          if (matches.some(q => answerForQuestion(pendingField(q), answer.value) === null)) {
            return { key: answer.key, ok: false, error: 'Choose an available answer for this question.' };
          }
          const ids = await applyGroupedAnswer(profile.id, rows, answer.key, answer.value, answer.remember);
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
    const resumed = await resumeCompletedApplications(ids).catch(error => {
      req.log.error({ err: error }, 'Answers saved but resume failed');
      return { unlocked: 0, resumeFailed: ids };
    });
    return { results, ...resumed };
  });

  // Delete a question from the queue without answering it. POST, not
  // DELETE /api/questions/:id - that route is the tracker's interview
  // questions. Scoped to one application when applicationId is given.
  app.post('/api/questions/delete', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { key, applicationId } = z.object({ key: z.string(),
      applicationId: z.string().optional(),
    }).parse(req.body);
    const rows = await loadPendingQuestions(profile.id, applicationId);
    if (!rows.some(q => pendingQuestionKey(q) === key)) {
      return reply.code(409).send({ error: 'This question is no longer waiting. Refresh the queue.' });
    }
    const { deleted, applicationIds } = await deleteGroupedQuestion(profile.id, rows, key);
    return { ok: true, deleted, applications: applicationIds.length, ...(await resumeCompletedApplications(applicationIds)) };
  });

  // Explicit mutation: opening the queue asks to reuse previously confirmed
  // answers. Suggestions and sensitive policy questions still need a person.
  app.post('/api/questions/reuse', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { applicationId } = z.object({ applicationId: z.string().optional() }).parse(req.body ?? {});
    const rows = await loadPendingQuestions(profile.id, applicationId);
    const saved = await prisma.answer.findMany({ where: { profileId: profile.id, source: 'USER',
      canonicalKey: { in: [...new Set(rows.filter(q => q.reason !== 'POLICY').map(pendingQuestionKey))] } },
      orderBy: { updatedAt: 'desc' } });
    const affected = new Set<string>();
    const used = new Set<string>();
    for (const answer of saved) {
      if (!answer.canonicalKey || used.has(answer.canonicalKey)) continue;
      used.add(answer.canonicalKey);
      const value = answer.value;
      if (typeof value !== 'string' && !(Array.isArray(value) && value.every(v => typeof v === 'string'))) continue;
      const safe = rows.filter(q => q.reason !== 'POLICY' && answerForQuestion(pendingField(q), value as string | string[]) !== null);
      for (const id of await applyGroupedAnswer(profile.id, safe, answer.canonicalKey, value as string | string[], true)) affected.add(id);
    }
    // Also retry any completed rows whose enqueue failed on a previous request.
    const completed = await prisma.application.findMany({ where: { ...eligibleApplicationWhere(profile.id),
      ...(applicationId ? { id: applicationId } : {}),
      pending: { some: { answeredAt: { not: null } }, none: { answeredAt: null } } }, select: { id: true } });
    for (const a of completed) affected.add(a.id);
    return { reused: used.size, ...(await resumeCompletedApplications([...affected])) };
  });
}
