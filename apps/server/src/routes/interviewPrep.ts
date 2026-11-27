import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/db.js';
import type { RequireProfile } from './types.js';

/**
 * Interview preparation API routes.
 *
 * Provides CRUD operations for:
 * - Interview prep banks (global question banks by company/role/round)
 * - Prep questions (topics to study)
 * - Study to-dos for specific interview rounds
 * - Linking prep banks to interview rounds
 */
export function registerInterviewPrepRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  // ---------------------------------------------------------------------------
  // Prep Banks
  // ---------------------------------------------------------------------------

  /**
   * List all prep banks for a profile.
   */
  app.get('/api/interview-prep/banks', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const banks = await prisma.interviewPrepBank.findMany({
      where: {
        OR: [
          { profileId: profile.id },
          { isPublic: true },
        ],
      },
      include: {
        _count: {
          select: { questions: true },
        },
      },
      orderBy: { updatedAt: 'desc' },
    });

    return { banks };
  });

  /**
   * Get a single prep bank with its questions.
   */
  app.get<{ Params: { id: string } }>('/api/interview-prep/banks/:id', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const bank = await prisma.interviewPrepBank.findFirst({
      where: {
        id: req.params.id,
        OR: [
          { profileId: profile.id },
          { isPublic: true },
        ],
      },
      include: {
        questions: {
          orderBy: { sequence: 'asc' },
        },
      },
    });

    if (!bank) {
      return reply.code(404).send({ error: 'Prep bank not found' });
    }

    return { bank };
  });

  /**
   * Create a new prep bank.
   */
  app.post<{ Body: unknown }>('/api/interview-prep/banks', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const body = z
      .object({
        companyName: z.string(),
        role: z.string(),
        roundType: z.string(),
        description: z.string().optional(),
        resources: z.array(z.object({ title: z.string(), url: z.string(), type: z.string() })).optional(),
        isPublic: z.boolean().default(false),
      })
      .parse(req.body);

    const companyKey = body.companyName.toLowerCase().replace(/[^a-z0-9]/g, '');

    const bank = await prisma.interviewPrepBank.create({
      data: {
        profileId: profile.id,
        companyKey,
        companyName: body.companyName,
        role: body.role,
        roundType: body.roundType,
        description: body.description,
        resources: body.resources,
        isPublic: body.isPublic,
      },
    });

    return { bank };
  });

  /**
   * Update a prep bank.
   */
  app.patch<{ Params: { id: string }; Body: unknown }>('/api/interview-prep/banks/:id', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const bank = await prisma.interviewPrepBank.findFirst({
      where: { id: req.params.id, profileId: profile.id },
    });

    if (!bank) {
      return reply.code(404).send({ error: 'Prep bank not found or not owned by you' });
    }

    const body = z
      .object({
        description: z.string().optional(),
        resources: z.array(z.object({ title: z.string(), url: z.string(), type: z.string() })).optional(),
        isPublic: z.boolean().optional(),
      })
      .parse(req.body);

    const updated = await prisma.interviewPrepBank.update({
      where: { id: req.params.id },
      data: body,
    });

    return { bank: updated };
  });

  /**
   * Delete a prep bank.
   */
  app.delete<{ Params: { id: string } }>('/api/interview-prep/banks/:id', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const bank = await prisma.interviewPrepBank.findFirst({
      where: { id: req.params.id, profileId: profile.id },
    });

    if (!bank) {
      return reply.code(404).send({ error: 'Prep bank not found or not owned by you' });
    }

    await prisma.interviewPrepBank.delete({
      where: { id: req.params.id },
    });

    return { ok: true };
  });

  // ---------------------------------------------------------------------------
  // Prep Questions
  // ---------------------------------------------------------------------------

  /**
   * Add a question to a prep bank.
   */
  app.post<{ Params: { bankId: string }; Body: unknown }>('/api/interview-prep/banks/:bankId/questions', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const bank = await prisma.interviewPrepBank.findFirst({
      where: { id: req.params.bankId, profileId: profile.id },
    });

    if (!bank) {
      return reply.code(404).send({ error: 'Prep bank not found or not owned by you' });
    }

    const body = z
      .object({
        question: z.string(),
        category: z.string().optional(),
        difficulty: z.string().optional(),
        practiceUrl: z.string().optional(),
        notes: z.string().optional(),
      })
      .parse(req.body);

    // Get next sequence number
    const maxSequence = await prisma.prepQuestion.findFirst({
      where: { bankId: req.params.bankId },
      select: { sequence: true },
      orderBy: { sequence: 'desc' },
    });

    const question = await prisma.prepQuestion.create({
      data: {
        bankId: req.params.bankId,
        question: body.question,
        category: body.category,
        difficulty: body.difficulty,
        practiceUrl: body.practiceUrl,
        notes: body.notes,
        sequence: (maxSequence?.sequence ?? 0) + 1,
      },
    });

    return { question };
  });

  /**
   * Update a prep question.
   */
  app.patch<{ Params: { questionId: string }; Body: unknown }>('/api/interview-prep/questions/:questionId', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const question = await prisma.prepQuestion.findFirst({
      where: { id: req.params.questionId },
      include: { bank: true },
    });

    if (!question || question.bank.profileId !== profile.id) {
      return reply.code(404).send({ error: 'Question not found or not owned by you' });
    }

    const body = z
      .object({
        question: z.string().optional(),
        category: z.string().optional(),
        difficulty: z.string().optional(),
        practiceUrl: z.string().optional(),
        notes: z.string().optional(),
        mastered: z.boolean().optional(),
      })
      .parse(req.body);

    const updated = await prisma.prepQuestion.update({
      where: { id: req.params.questionId },
      data: body,
    });

    return { question: updated };
  });

  /**
   * Delete a prep question.
   */
  app.delete<{ Params: { questionId: string } }>('/api/interview-prep/questions/:questionId', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const question = await prisma.prepQuestion.findFirst({
      where: { id: req.params.questionId },
      include: { bank: true },
    });

    if (!question || question.bank.profileId !== profile.id) {
      return reply.code(404).send({ error: 'Question not found or not owned by you' });
    }

    await prisma.prepQuestion.delete({
      where: { id: req.params.questionId },
    });

    return { ok: true };
  });

  // ---------------------------------------------------------------------------
  // Interview Round Prep Links
  // ---------------------------------------------------------------------------

  /**
   * Link a prep bank to an interview round.
   */
  app.post<{ Params: { roundId: string }; Body: unknown }>('/api/interview-prep/rounds/:roundId/link', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const round = await prisma.interviewRound.findFirst({
      where: { id: req.params.roundId },
      include: { application: true },
    });

    if (!round || round.application.profileId !== profile.id) {
      return reply.code(404).send({ error: 'Interview round not found or not owned by you' });
    }

    const body = z
      .object({
        bankId: z.string(),
        isOverride: z.boolean().default(false),
      })
      .parse(req.body);

    const bank = await prisma.interviewPrepBank.findFirst({
      where: {
        id: body.bankId,
        OR: [
          { profileId: profile.id },
          { isPublic: true },
        ],
      },
    });

    if (!bank) {
      return reply.code(404).send({ error: 'Prep bank not found' });
    }

    const link = await prisma.interviewRoundPrep.create({
      data: {
        roundId: req.params.roundId,
        bankId: body.bankId,
        isOverride: body.isOverride,
      },
    });

    return { link };
  });

  /**
   * Unlink a prep bank from an interview round.
   */
  app.delete<{ Params: { roundId: string; bankId: string } }>('/api/interview-prep/rounds/:roundId/links/:bankId', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const round = await prisma.interviewRound.findFirst({
      where: { id: req.params.roundId },
      include: { application: true },
    });

    if (!round || round.application.profileId !== profile.id) {
      return reply.code(404).send({ error: 'Interview round not found or not owned by you' });
    }

    await prisma.interviewRoundPrep.deleteMany({
      where: {
        roundId: req.params.roundId,
        bankId: req.params.bankId,
      },
    });

    return { ok: true };
  });

  // ---------------------------------------------------------------------------
  // Study To-Dos
  // ---------------------------------------------------------------------------

  /**
   * Get to-dos for an interview round.
   */
  app.get<{ Params: { roundId: string } }>('/api/interview-prep/rounds/:roundId/todos', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const round = await prisma.interviewRound.findFirst({
      where: { id: req.params.roundId },
      include: { application: true },
    });

    if (!round || round.application.profileId !== profile.id) {
      return reply.code(404).send({ error: 'Interview round not found or not owned by you' });
    }

    const todos = await prisma.prepToDo.findMany({
      where: { roundId: req.params.roundId },
      orderBy: [{ completed: 'asc' }, { dueAt: 'asc' }, { sequence: 'asc' }],
    });

    return { todos };
  });

  /**
   * Add a to-do for an interview round.
   */
  app.post<{ Params: { roundId: string }; Body: unknown }>('/api/interview-prep/rounds/:roundId/todos', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const round = await prisma.interviewRound.findFirst({
      where: { id: req.params.roundId },
      include: { application: true },
    });

    if (!round || round.application.profileId !== profile.id) {
      return reply.code(404).send({ error: 'Interview round not found or not owned by you' });
    }

    const body = z
      .object({
        task: z.string(),
        priority: z.string().default('medium'),
        dueAt: z.string().optional(),
      })
      .parse(req.body);

    // Get next sequence number
    const maxSequence = await prisma.prepToDo.findFirst({
      where: { roundId: req.params.roundId },
      select: { sequence: true },
      orderBy: { sequence: 'desc' },
    });

    const todo = await prisma.prepToDo.create({
      data: {
        roundId: req.params.roundId,
        task: body.task,
        priority: body.priority,
        dueAt: body.dueAt ? new Date(body.dueAt) : null,
        sequence: (maxSequence?.sequence ?? 0) + 1,
      },
    });

    return { todo };
  });

  /**
   * Update a to-do.
   */
  app.patch<{ Params: { todoId: string }; Body: unknown }>('/api/interview-prep/todos/:todoId', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const todo = await prisma.prepToDo.findFirst({
      where: { id: req.params.todoId },
      include: { round: { include: { application: true } } },
    });

    if (!todo || todo.round.application.profileId !== profile.id) {
      return reply.code(404).send({ error: 'To-do not found or not owned by you' });
    }

    const body = z
      .object({
        task: z.string().optional(),
        priority: z.string().optional(),
        dueAt: z.string().optional(),
        completed: z.boolean().optional(),
      })
      .parse(req.body);

    const updated = await prisma.prepToDo.update({
      where: { id: req.params.todoId },
      data: {
        ...body,
        dueAt: body.dueAt ? new Date(body.dueAt) : undefined,
      },
    });

    return { todo: updated };
  });

  /**
   * Delete a to-do.
   */
  app.delete<{ Params: { todoId: string } }>('/api/interview-prep/todos/:todoId', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const todo = await prisma.prepToDo.findFirst({
      where: { id: req.params.todoId },
      include: { round: { include: { application: true } } },
    });

    if (!todo || todo.round.application.profileId !== profile.id) {
      return reply.code(404).send({ error: 'To-do not found or not owned by you' });
    }

    await prisma.prepToDo.delete({
      where: { id: req.params.todoId },
    });

    return { ok: true };
  });
}
