import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { answerForQuestion, normalizeLabel, vectorize, type QueueQuestion } from '@ja/shared';
import { prisma, Prisma } from '../lib/db.js';
import { NOT_YOURS } from '../auth/ownership.js';
import { rememberAnswer } from '../engine/answerBank.js';
import type { RequireProfile } from './types.js';
import { answerImpact, loadAnswerApplications, editableApplications, questionUsesAnswer } from '../engine/answerImpact.js';

export function registerAnswerRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  app.get('/api/answers', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const answers = await prisma.answer.findMany({
      where: { profileId: profile.id },
      orderBy: [{ timesUsed: 'desc' }, { updatedAt: 'desc' }],
    });
    return { answers: answers.map(({ vector: _vector, ...rest }) => rest) };
  });

  app.post('/api/answers', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { rawLabel, displayValue } = z
      .object({ rawLabel: z.string().trim().min(1), displayValue: z.string().trim().min(1) })
      .parse(req.body);
    const { vector: _vector, ...answer } = await rememberAnswer({
      profileId: profile.id,
      rawLabel,
      value: displayValue,
      displayValue,
      fieldKind: 'TEXT',
      source: 'USER',
      confidence: 1,
    });
    return { answer };
  });

  app.get<{ Params: { id: string } }>('/api/answers/:id/impact', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const answer = await prisma.answer.findFirst({ where: { id: req.params.id, profileId: profile.id } });
    if (!answer) return reply.code(404).send(NOT_YOURS);
    const { queued, waiting, inProgress } = answerImpact(answer, await loadAnswerApplications(profile.id));
    return { queued, waiting, inProgress, updatedAt: answer.updatedAt };
  });

  app.patch<{ Params: { id: string } }>('/api/answers/:id', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const body = z.object({
      displayValue: z.string().trim().min(1), rawLabel: z.string().trim().min(1).optional(),
      value: z.union([z.string(), z.array(z.string())]).optional(),
      expectedUpdatedAt: z.string().optional(), expectedAffected: z.number().int().nonnegative().optional(),
    }).parse(req.body);
    const result = await prisma.$transaction(async tx => {
      // Serialize with worker claims. A form cannot start with the old answer
      // between counting affected queued jobs and updating their stored replies.
      await tx.$queryRaw`SELECT id FROM applications WHERE "profileId" = ${profile.id}
        AND "submittedAt" IS NULL AND status NOT IN ('SUBMITTED', 'CANCELLED') ORDER BY id FOR UPDATE`;
      const current = await tx.answer.findFirst({ where: { id: req.params.id, profileId: profile.id } });
      if (!current) return { status: 404, error: 'Not found' };
      if (body.expectedUpdatedAt && current.updatedAt.toISOString() !== body.expectedUpdatedAt) {
        return { status: 409, error: 'This answer changed elsewhere. Reopen the editor to review the latest value.' };
      }
      const apps = await tx.application.findMany({ where: editableApplications(profile.id), include: { job: true, pending: true } });
      const impact = answerImpact(current, apps);
      if (impact.inProgress) return { status: 409, error: `${impact.inProgress} application${impact.inProgress === 1 ? '' : 's'} using this answer ${impact.inProgress === 1 ? 'is' : 'are'} being filled or submitted right now. Let ${impact.inProgress === 1 ? 'it' : 'them'} finish before changing this saved answer so ${impact.inProgress === 1 ? 'it' : 'they'} cannot submit an older value.` };
      if (body.expectedAffected !== undefined && body.expectedAffected !== impact.queued + impact.waiting) {
        return { status: 409, error: 'The affected applications changed. Reopen the editor to review the new count.' };
      }
      if (current.canonicalKey?.startsWith('shared:') && body.rawLabel && body.rawLabel !== current.rawLabel) {
        return { status: 400, error: 'The question wording belongs to the form. Edit its answer instead.' };
      }
      const value = body.value ?? body.displayValue;
      const field: QueueQuestion = { rawLabel: current.rawLabel, fieldKind: current.fieldKind, options: current.options as QueueQuestion['options'] };
      const shaped = answerForQuestion(field, value);
      if (shaped === null) return { status: 400, error: 'Choose an available answer for this question.' };
      const targets = impact.applications.flatMap(app => app.pending
        .filter(q => questionUsesAnswer({ ...q, options: q.options as QueueQuestion['options'] }, app, current))
        .map(q => ({ q, value: answerForQuestion({ ...q, options: q.options as QueueQuestion['options'] }, shaped) })));
      if (targets.some(t => t.value === null)) return { status: 400, error: 'This answer is incompatible with a queued form. Answer that form separately.' };
      for (const target of targets) await tx.pendingQuestion.update({ where: { id: target.q.id }, data: { answerValue: target.value as Prisma.InputJsonValue } });
      const label = body.rawLabel ? { rawLabel: body.rawLabel, normalizedLabel: normalizeLabel(body.rawLabel),
        vector: vectorize(body.rawLabel) as unknown as Prisma.InputJsonValue } : {};
      const { vector: _vector, ...answer } = await tx.answer.update({
        where: { id: current.id }, data: { ...label, value: shaped, displayValue: Array.isArray(shaped) ? shaped.join(', ') : shaped, source: 'USER', confidence: 1 },
      });
      return { status: 200, answer, affected: { queued: impact.queued, waiting: impact.waiting } };
    });
    if (result.status !== 200) return reply.code(result.status).send({ error: result.error });
    return { answer: result.answer, affected: result.affected };
  });

  app.delete<{ Params: { id: string } }>('/api/answers/:id', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    if (!(await prisma.answer.findFirst({ where: { id: req.params.id, profileId: profile.id } }))) {
      return reply.code(404).send(NOT_YOURS);
    }
    await prisma.answer.delete({ where: { id: req.params.id } });
    return { ok: true };
  });
}
