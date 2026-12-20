import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma, Prisma } from '../lib/db.js';
import { enqueue, activeRuns } from '../engine/queue.js';
import { submitAnswers, decideReview, continueRun } from '../engine/runner.js';
import { resumeAfterAnswers } from '../engine/resumeAfterAnswers.js';
export { resumeAfterAnswers } from '../engine/resumeAfterAnswers.js';
import { answerForQuestion } from '@ja/shared';
import {
  applyGroupedAnswer, loadPendingQuestions, pendingField, pendingQuestionKey, resumeCompletedApplications,
} from '../engine/answerSubmission.js';
import { isParked, blockerKey } from '../engine/waiters.js';
import { syncLead } from '../engine/leadSync.js';
import { adapterFor } from '../ats/registry.js';
import { NOT_YOURS, ownedApplication } from '../auth/ownership.js';
import { config } from '../lib/config.js';
import { tabLeftOpen } from '../browser/session.js';
import type { RequireProfile } from './types.js';
import { hasScheduledInterview } from '../engine/applicationReliability.js';
import { workerLeaseStatus } from '../automation/workerLease.js';

export function registerApplicationRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  app.post<{ Body: unknown }>('/api/applications', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const { url, autoStart, requiresReview, writeCoverLetter } = z
      .object({
        url: z.string().url(),
        autoStart: z.boolean().default(true),
        requiresReview: z.boolean().default(config.requireReview),
        writeCoverLetter: z.boolean().default(false),
      })
      .parse(req.body);

    const adapter = adapterFor(url);
    const job = await prisma.job.upsert({
      where: { url },
      create: { url, ats: adapter.id, company: 'pending', title: 'pending' },
      update: {},
    });

    const existing = await prisma.application.findUnique({
      where: { profileId_jobId: { profileId: profile.id, jobId: job.id } },
    });

    // Already submitted - cannot re-apply
    if (existing && (existing.status === 'SUBMITTED' || existing.submittedAt || existing.reconciliationRequired)) {
      return reply.code(409).send({
        error: 'This application is running, submitted, or needs its submission outcome checked.',
        applicationId: existing.id,
        submittedAt: existing.submittedAt,
      });
    }

    // Currently being processed - prevent dual-worker collision
    if (existing && ['FILLING', 'PREPARING', 'SUBMITTING', 'QUEUED'].includes(existing.status)) {
      return reply.code(409).send({
        error: 'This application is currently being processed. Please wait for it to complete.',
        applicationId: existing.id,
        status: existing.status,
      });
    }

    // Check for scheduled interviews at the same company
    const interviewCheck = await hasScheduledInterview(profile.id, job.company);
    if (interviewCheck.hasInterview) {
      return reply.code(409).send({
        error: 'You already have a scheduled interview at this company.',
        existingApplicationId: interviewCheck.applicationId,
        scheduledAt: interviewCheck.scheduledAt,
      });
    }

    const application =
      existing ??
      (await prisma.application.create({
        data: { profileId: profile.id, jobId: job.id, requiresReview, writeCoverLetter },
      }));

    // Re-queue if application exists in a terminal/blocked state
    if (existing) {
      await prisma.application.update({
        where: { id: existing.id },
        data: { status: 'QUEUED', blockedReason: null, requiresReview, writeCoverLetter },
      });
      await prisma.pendingQuestion.deleteMany({ where: { applicationId: existing.id, answeredAt: null } });
    }

    if (autoStart) await enqueue(application.id);
    return { applicationId: application.id, ats: adapter.id, notes: adapter.notes };
  });

  app.get('/api/applications', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const applications = await prisma.application.findMany({
      where: { profileId: profile.id },
      include: { job: true, _count: { select: { pending: { where: { answeredAt: null } } } } },
      orderBy: [{ prioritized: 'desc' }, { updatedAt: 'desc' }],
      take: 100,
    });
    return { applications, active: activeRuns() };
  });

  app.patch<{ Params: { id: string } }>('/api/applications/:id/priority', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { prioritized } = z.object({ prioritized: z.boolean() }).parse(req.body);
    const changed = await prisma.application.updateMany({
      where: { id: req.params.id, profileId: profile.id }, data: { prioritized },
    });
    if (!changed.count) return reply.code(404).send(NOT_YOURS);
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>('/api/applications/:id', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const application = await prisma.application.findFirst({
      where: { id: req.params.id, profileId: profile.id },
      include: {
        job: true,
        // The newest 500, not the oldest: an application retried a few times
        // otherwise shows only its first runs and never the one that matters.
        events: { orderBy: { createdAt: 'desc' }, take: 500 },
        pending: { orderBy: { createdAt: 'asc' } },
        artifacts: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!application) return reply.code(404).send({ error: 'Not found' });
    application.events.reverse();
    const atWall = isParked(blockerKey(application.id));
    return {
      application: {
        ...application,
        // Ensure submittedAt is included even if null
        submittedAt: application.submittedAt,
      },
      atWall,
      handoff: application.reconciliationRequired ? 'UNCONFIRMED' : application.status === 'NEEDS_HUMAN' ? handoffKind(application, atWall) : null,
      tabOpen: tabLeftOpen(application.id),
      // Separate from the SSE connection: a reachable API says nothing about
      // whether a worker is running, and a dead worker says nothing about
      // whether the page is still connected.
      worker: await workerLeaseStatus(),
    };
  });

  app.post<{ Params: { id: string } }>('/api/applications/:id/start', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    if (!(await ownedApplication(profile.id, req.params.id))) return reply.code(404).send(NOT_YOURS);
    // Re-queueing a submitted application applies to the same job twice.
    const requeued = await prisma.application.updateMany({
      where: { id: req.params.id, status: { in: ['QUEUED', 'FAILED', 'CANCELLED', 'NEEDS_INPUT', 'NEEDS_HUMAN'] }, reconciliationRequired: false },
      data: { status: 'QUEUED', blockedReason: null },
    });
    if (requeued.count === 0) return reply.code(409).send({ error: 'This application is running, submitted, or needs its submission outcome checked.' });
    // Unanswered questions belong to the run that died; the new one re-reads
    // the form and asks again. Answered ones are kept and reused.
    await prisma.pendingQuestion.deleteMany({ where: { applicationId: req.params.id, answeredAt: null } });
    await enqueue(req.params.id);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/applications/:id/restart', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    if (!(await ownedApplication(profile.id, req.params.id))) return reply.code(404).send(NOT_YOURS);
    
    // Clear all state and start fresh - only for a run that ended without submitting.
    const reset = await prisma.application.updateMany({
      where: { id: req.params.id, status: { in: ['FAILED', 'CANCELLED'] } },
      data: {
        status: 'QUEUED',
        blockedReason: null,
        attempts: 0,
        fieldPlan: Prisma.DbNull,
        coverLetter: null,
        confirmation: null,
      },
    });
    if (reset.count === 0) return reply.code(409).send({ error: 'Only a failed or cancelled run can be restarted.' });
    
    // Clear pending questions, events, and artifacts
    await prisma.pendingQuestion.deleteMany({ where: { applicationId: req.params.id } });
    await prisma.applicationEvent.deleteMany({ where: { applicationId: req.params.id } });
    await prisma.artifact.deleteMany({ where: { applicationId: req.params.id } });
    
    await enqueue(req.params.id);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/applications/:id/answers', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    if (!(await ownedApplication(profile.id, req.params.id))) return reply.code(404).send(NOT_YOURS);

    const { answers } = z
      .object({
        answers: z.array(
          z.object({
            fieldId: z.string(),
            questionId: z.string().optional(),
            value: z.union([z.string(), z.array(z.string())]),
            remember: z.boolean().default(true),
          }),
        ),
      })
      .parse(req.body);

    // The popup is just a scoped view of the shared queue: resolve each
    // answer to its questionKey and submit through the same grouped save
    // as /api/questions/*, so answering here also fills every other
    // application blocked on the same question and remembers once.
    const rows = await loadPendingQuestions(profile.id);
    const mine = rows.filter(r => r.applicationId === req.params.id);
    const byId = new Map(mine.map(r => [r.id, r]));
    const submissions = new Map<string, { key: string; value: string | string[]; remember: boolean }>();
    const submittedMine: typeof mine = [];
    for (const a of answers) {
      const row = a.questionId ? byId.get(a.questionId) : undefined;
      if (!row) continue;
      submittedMine.push(row);
      const key = pendingQuestionKey(row);
      const existing = submissions.get(key);
      if (existing) {
        existing.remember = existing.remember || a.remember;
        continue;
      }
      submissions.set(key, { key, value: a.value, remember: a.remember });
    }
    if (!submissions.size) {
      return reply.code(409).send({ error: 'These questions have already been answered. Refresh to continue.' });
    }
    // Validate every group before writing any of them, as the queue route does.
    for (const s of submissions.values()) {
      const matches = rows.filter(q => pendingQuestionKey(q) === s.key);
      if (matches.some(q => answerForQuestion(pendingField(q), s.value) === null)) {
        return reply.code(400).send({ error: 'Choose an available answer for this question.' });
      }
    }
    const affected = new Set<string>();
    for (const s of submissions.values()) {
      const ids = await applyGroupedAnswer(profile.id, rows, s.key, s.value, s.remember);
      ids.forEach(id => affected.add(id));
    }
    const others = [...affected].filter(id => id !== req.params.id);

    // Fast path unchanged: a run parked in this process is released at once
    // with this application's own mapped answers.
    const delivered = submitAnswers(req.params.id, submittedMine.map((row) => {
      const key = pendingQuestionKey(row);
      const value = submissions.get(key)!.value;
      return {
        fieldId: row.fieldId,
        value: answerForQuestion(pendingField(row), value) ?? value,
        remember: submissions.get(key)!.remember,
      };
    }));

    if (delivered) {
      await resumeCompletedApplications(others);
      return { ok: true };
    }

    // Not parked in this process. The run may be alive in another one (started
    // from the terminal), which watches the database and carries on within a
    // poll or two; or it may be gone, in which case starting it again is what
    // you wanted - a fresh run reuses every answer already on this application.
    const resumed = await resumeAfterAnswers(req.params.id);
    await resumeCompletedApplications(others);
    return { ok: true, resumed: resumed.resumed };
  });


  /**
   * Stop an application that has not started yet.
   *
   * Only a row still QUEUED can be stopped safely here: the worker claims work
   * with `where status = QUEUED`, so whichever update lands first wins and the
   * other finds nothing. A run already driving the browser is stopped from its
   * own question/review prompt, and one that may have submitted has to be
   * reconciled through /outcome instead.
   */
  app.post<{ Params: { id: string } }>('/api/applications/:id/cancel', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    if (!(await ownedApplication(profile.id, req.params.id))) return reply.code(404).send(NOT_YOURS);
    const cancelled = await prisma.application.updateMany({
      where: { id: req.params.id, status: 'QUEUED', reconciliationRequired: false, submittedAt: null },
      data: {
        status: 'CANCELLED',
        blockedReason: 'You cancelled this application.',
        executionRequested: false,
      },
    });
    if (!cancelled.count) {
      return reply.code(409).send({
        error:
          'Only an application that has not started yet can be cancelled here. If it is running, ' +
          'stop it from its prompt in the run; if it may have submitted, resolve the outcome first.',
      });
    }
    await syncLead(req.params.id);
    return { ok: true };
  });

  /** "I checked: it did / did not go through" - for a submit nobody could confirm. */
  app.post<{ Params: { id: string } }>('/api/applications/:id/outcome', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    if (!(await ownedApplication(profile.id, req.params.id))) return reply.code(404).send(NOT_YOURS);
    const { submitted } = z.object({ submitted: z.boolean() }).parse(req.body);
    const reconciled = await prisma.application.updateMany({
      where: { id: req.params.id, status: 'NEEDS_HUMAN' },
      data: submitted
        ? { status: 'SUBMITTED', submittedAt: new Date(), confirmation: 'You confirmed it went through.', blockedReason: null }
        : { status: 'FAILED', reconciliationRequired: false, blockedReason: 'Not submitted - you checked. Resume to fill it in again.' },
    });
    if (!reconciled.count) return reply.code(409).send({ error: 'Only an application awaiting reconciliation can be resolved.' });
    await syncLead(req.params.id);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/applications/:id/review', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    if (!(await ownedApplication(profile.id, req.params.id))) return reply.code(404).send(NOT_YOURS);
    const { approved, note } = z
      .object({ approved: z.boolean(), note: z.string().optional() })
      .parse(req.body);
    const delivered = decideReview(req.params.id, approved, note);
    if (!delivered) return reply.code(409).send({ error: 'That run is not waiting for review.' });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/applications/:id/continue', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    if (!(await ownedApplication(profile.id, req.params.id))) return reply.code(404).send(NOT_YOURS);
    const { carryOn, note } = z
      .object({ carryOn: z.boolean().default(true), note: z.string().optional() })
      .parse(req.body ?? {});
    const delivered = continueRun(req.params.id, carryOn, note);
    if (!delivered) {
      return reply.code(409).send({
        error:
          'That run is not waiting at a wall. If it stopped before this server started, the ' +
          'browser page is gone — start it again and it will pick up the signed-in session.',
      });
    }
    return { ok: true };
  });
}

/**
 * NEEDS_HUMAN means four different things, and each wants a different button.
 * The UI used to guess which from the log text; the run says so instead.
 *
 *  - WALL               a live run is parked at a sign-in or captcha; it carries on
 *  - CAPTCHA_ON_SUBMIT  a live run pressed submit and the captcha challenged
 *  - UNCONFIRMED        submit was pressed and nobody could see whether it landed
 *  - SET_ASIDE          autopilot left the form in a tab for you and moved on
 *  - STOPPED            the run ended before the form (no form found, a wall)
 */
export type Handoff = 'WALL' | 'CAPTCHA_ON_SUBMIT' | 'UNCONFIRMED' | 'SET_ASIDE' | 'STOPPED';

function handoffKind(
  app: { blockedReason: string | null; events: Array<{ type: string; data: Prisma.JsonValue }> },
  atWall: boolean,
): Handoff {
  if (atWall) return 'WALL';
  // A restart mid-submit leaves no event behind, only this reason.
  if (/Submit was pressed|mid-submit|may have gone through/i.test(app.blockedReason ?? '')) return 'UNCONFIRMED';
  const last = [...app.events].reverse().find((e) => e.type === 'STATUS' || e.type === 'BLOCKED');
  const tagged = (last?.data as { handoff?: Handoff } | null)?.handoff;
  return tagged ?? 'STOPPED';
}

