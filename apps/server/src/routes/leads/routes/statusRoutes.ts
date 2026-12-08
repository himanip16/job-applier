/**
 * Lead status change route handlers.
 *
 * This module handles routes for changing lead status: reject, shortlist, and applied.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../../lib/db.js';
import { learnFromDecision } from '../../../discovery/scoring.js';
import { rescoreLexical } from '../../../discovery/rescoring/lexicalRescoring.js';
import { adapterFor } from '../../../ats/registry.js';
import { activeRuns } from '../../../engine/queue.js';
import { NOT_YOURS, ownedLead } from '../../../auth/ownership.js';
import type { RequireProfile } from '../../types.js';
import { canTransition, VALID_TRANSITIONS } from '../validators.js';

export function registerStatusRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  /**
   * Reject a lead. The reason is optional on purpose: demanding one makes
   * people type "n/a" to get past the dialog, and "n/a" is worse than silence
   * because the learner treats it as signal.
   */
  app.post<{ Params: { id: string } }>('/api/leads/:id/reject', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { reason, category } = z
      .object({ reason: z.string().optional(), category: z.string().optional() })
      .parse(req.body ?? {});

    const lead = await ownedLead(profile.id, req.params.id);
    if (!lead) return reply.code(404).send({ error: 'Not found' });

    // Check if transition is valid
    if (!canTransition(lead.status, 'REJECTED')) {
      return reply.code(400).send({
        error: `Cannot reject a lead with status ${lead.status}. Valid transitions from ${lead.status} are: ${Array.from(VALID_TRANSITIONS[lead.status] || []).join(', ')}`,
      });
    }

    // If the lead has an active application, cancel it
    if (lead.applicationId && activeRuns().includes(lead.applicationId)) {
      await prisma.application.update({
        where: { id: lead.applicationId },
        data: {
          executionRequested: false,
          executionOwner: null,
          status: 'CANCELLED',
        },
      });
    }

    // Learn from the candidate's decision, then move the lead to Dismissed.
    // Kept, not deleted: the row is how the next crawl knows this posting was
    // already turned down. Deleting it made every crawl offer it again.
    await learnFromDecision({
      profileId: profile.id,
      job: {
        title: lead.title,
        descriptionText: lead.descriptionText ?? '',
        location: lead.location ?? undefined,
      },
      accepted: false,
      reason: [category, reason].filter(Boolean).join('. ') || undefined,
    });

    await prisma.jobLead.update({
      where: { id: lead.id },
      data: { status: 'REJECTED', rejectReason: reason?.trim() || null, rejectCategory: category || null, decidedAt: new Date() },
    });
    // Re-rank what remains so the effect of the decision is visible now.
    const reranked = await rescoreLexical(profile.id);
    return { ok: true, reranked, message: `Dismissed lead and re-ranked ${reranked} remaining lead(s).` };
  });

  app.post<{ Params: { id: string } }>('/api/leads/:id/shortlist', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const lead = await ownedLead(profile.id, req.params.id);
    if (!lead) return reply.code(404).send({ error: 'Not found' });

    // Check if transition is valid
    if (!canTransition(lead.status, 'SHORTLISTED')) {
      return reply.code(400).send({
        error: `Cannot shortlist a lead with status ${lead.status}. Valid transitions from ${lead.status} are: ${Array.from(VALID_TRANSITIONS[lead.status] || []).join(', ')}`,
      });
    }

    await prisma.jobLead.update({
      where: { id: lead.id },
      data: { status: 'SHORTLISTED', decidedAt: new Date() },
    });
    await learnFromDecision({
      profileId: profile.id,
      job: {
        title: lead.title,
        descriptionText: lead.descriptionText ?? '',
        location: lead.location ?? undefined,
      },
      accepted: true,
    });
    const reranked = await rescoreLexical(profile.id);
    return { ok: true, reranked };
  });

  /**
   * "I applied to this one myself."
   *
   * Distinct from Apply, which drives the browser. Plenty of postings are
   * quicker to fill in by hand - a two-field form, a company that wants an
   * email - and before this the only way to record one was to let the
   * automation try and fail, or to lose the fact entirely. Losing it is the
   * worst option: the job comes back in the next crawl looking untouched.
   *
   * It creates the Application the tracker needs, marked SUBMITTED because it
   * was, so rounds and outcomes hang off it like any other.
   */
  app.post<{ Params: { id: string } }>('/api/leads/:id/applied', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { note } = z.object({ note: z.string().max(2000).optional() }).parse(req.body ?? {});

    const lead = await ownedLead(profile.id, req.params.id);
    if (!lead) return reply.code(404).send(NOT_YOURS);

    const adapter = adapterFor(lead.url);
    const job = await prisma.job.upsert({
      where: { url: lead.url },
      create: {
        url: lead.url,
        ats: adapter.id,
        company: lead.companyName,
        title: lead.title,
        location: lead.location,
        descriptionText: lead.descriptionText,
      },
      update: {},
    });

    const application = await prisma.application.upsert({
      where: { profileId_jobId: { profileId: profile.id, jobId: job.id } },
      create: {
        profileId: profile.id,
        jobId: job.id,
        status: 'SUBMITTED',
        outcome: 'IN_PROGRESS',
        submittedAt: new Date(),
        requiresReview: false,
        notes: note ?? 'Applied by hand, outside the automation.',
      },
      // Always set to SUBMITTED unless it already is, and cancel any active run
      update: {
        status: 'SUBMITTED',
        blockedReason: null,
        executionRequested: false,
        executionOwner: null,
        notes: note ?? 'Applied by hand, outside the automation.',
      },
    });

    // Cancel any active run for this application
    if (application.executionOwner || activeRuns().includes(application.id)) {
      await prisma.application.update({
        where: { id: application.id },
        data: {
          executionRequested: false,
          executionOwner: null,
          status: 'SUBMITTED',
        },
      });
    }

    await prisma.jobLead.update({
      where: { id: lead.id },
      data: { status: 'APPLIED', applicationId: application.id, decidedAt: new Date() },
    });
    // Applying is the strongest "yes" there is, so it teaches like one.
    await learnFromDecision({
      profileId: profile.id,
      job: {
        title: lead.title,
        descriptionText: lead.descriptionText ?? '',
        location: lead.location ?? undefined,
      },
      accepted: true,
    });
    await rescoreLexical(profile.id);

    return { applicationId: application.id };
  });
}
