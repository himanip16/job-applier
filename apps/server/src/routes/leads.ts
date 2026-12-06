import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/db.js';
import { listLeads } from '../discovery/leadListing.js';
import { cleanQuery } from '../discovery/leadQuery.js';
import { backCheck } from '../discovery/backCheck.js';
import { learnFromDecision } from '../discovery/scoring.js';
import { cleanupLeads } from '../discovery/rescoring/leadCleanup.js';
import { rescoreByIds, rescoreLeadsBatch } from '../discovery/rescoring/llmRescoring.js';
import { rescoreLexically } from '../discovery/rescoring/lexicalRescoring.js';
import { NOT_YOURS, ownedLead } from '../auth/ownership.js';
import { adapterFor } from '../ats/registry.js';
import { activeRuns, enqueue, queuedRuns } from '../engine/queue.js';
import { CONCURRENCY } from '../engine/slots.js';
import { TAILOR_LATER_NOTE, tailorForApplication } from '../engine/tailorForApplication.js';
import { bus } from '../lib/events.js';
import type { RequireProfile } from './types.js';
import {
  claimLeadForApplication,
  checkDuplicateApplication,
  excludeCompany,
  removeCompanyExclusion,
  getExcludedCompanies,
  validateProfile,
  hasScheduledInterview,
} from '../engine/applicationReliability.js';
import { validateApplicationEligibility } from '../engine/validation/index.js';
import { writeOutboxEvent } from '../engine/outbox.js';
import { companyDirectory } from '../discovery/topCompanies.js';
import { leetcodeReports } from '../discovery/leetcode/store.js';
import { formatLeads } from '../discovery/leadPresentation.js';

/**
 * How many leads one "rescore selected" press may read.
 *
 * Each one is a model call taking seconds, run in series, and the browser is
 * holding the request open the whole time. Twenty-five is about a minute of
 * waiting, which is the most a button press should ever ask for.
 */
export const MAX_RESCORE_BATCH = 25;

/** The most jobs one bulk apply queues. Queueing is quick; the runs are not. */
export const MAX_APPLY_BATCH = 500;

export function registerLeadRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  /**
   * Read one posting properly.
   *
   * A crawl only sends its top slice to a model, so most leads carry a keyword
   * score and a list of matched words - which is honest but thin, and next to
   * a lead that did get read it looks broken. This is the "actually look at
   * this one" button.
   */
  app.post<{ Params: { id: string } }>('/api/leads/:id/rescore', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const [outcome] = await rescoreByIds(profile.id, [req.params.id]);
    if (!outcome) return reply.code(404).send({ error: 'Not found' });
    if (!outcome.ok) {
      const code =
        outcome.reason === 'not-found' ? 404 : outcome.reason === 'declined' ? 502 : 400;
      return reply.code(code).send({ error: outcome.error });
    }

    const lead = await ownedLead(profile.id, req.params.id);
    return { lead: lead && { ...lead, descriptionText: undefined } };
  });

  /**
   * Read the postings the candidate picked.
   *
   * Deliberately by id rather than "rescore everything": a model pass costs
   * money and a minute of waiting per lead, and most of a queue is jobs you
   * have already decided you do not want. Ticking four boxes and pressing the
   * button spends four calls, not sixty.
   */
  app.post('/api/leads/rescore', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { ids } = z
      .object({ ids: z.array(z.string().min(1)).min(1).max(MAX_RESCORE_BATCH) })
      .parse(req.body ?? {});

    const results = await rescoreByIds(profile.id, ids);
    return { results, rescored: results.filter((r) => r.ok).length };
  });

  /**
   * Read the top of the queue in full, a batch of leads per model call
   * rather than one call each.
   */
  app.post('/api/leads/rescore-all', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { status, limit } = z
      .object({
        status: z.enum(['NEW', 'ALL']).default('NEW'),
        limit: z.number().min(1).max(200).default(50),
      })
      .parse(req.body ?? {});

    const leads = await prisma.jobLead.findMany({
      where: { profileId: profile.id, ...(status === 'ALL' ? {} : { status }) },
      orderBy: [{ score: 'desc' }, { discoveredAt: 'desc' }],
      take: limit,
    });
    if (!leads.length) return { results: [], rescored: 0, failed: 0, message: 'No jobs to rescore.' };

    const results = await rescoreLeadsBatch(profile.id, leads);
    const rescored = results.filter((r) => r.ok).length;
    const failed = results.length - rescored;
    return {
      results,
      rescored,
      failed,
      message: `Rescored ${rescored} job${rescored === 1 ? '' : 's'}.${failed ? ` ${failed} failed.` : ''}`,
    };
  });

  /** Delete old, low-scoring leads in bulk. `dryRun` counts them and deletes nothing. */
  app.post('/api/leads/cleanup', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const body = z
      .object({
        olderThanDays: z.number().min(1).max(365).default(20),
        status: z.enum(['NEW', 'SHORTLISTED', 'REJECTED', 'APPLIED', 'EXPIRED', 'ALL']).default('ALL'),
        maxScore: z.number().min(0).max(100).default(40),
        quickScoreOnly: z.boolean().default(false),
        dryRun: z.boolean().default(false),
      })
      .parse(req.body ?? {});
    return cleanupLeads(profile.id, body);
  });

  const flag = z.enum(['true', 'false', '1', '0']).optional().transform((v) => v === 'true' || v === '1');
  const optionalNumber = z.preprocess((v) => (v === '' || v === undefined ? undefined : v), z.coerce.number().min(0).optional());
  const LeadQuery = z.object({
    status: z.enum(['NEW', 'SHORTLISTED', 'REJECTED', 'APPLIED', 'EXPIRED', 'ALL', 'PROCESSING']).default('NEW'),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    sort: z.enum(['recommended', 'score', 'pay', 'hiring', 'posted', 'discovered']).catch('recommended'),
    q: z.string().trim().default(''),
    remote: z.enum(['any', 'yes', 'no']).default('any'),
    minScore: optionalNumber,
    depth: z.enum(['any', 'deep', 'quick']).default('any'),
    postedWithin: optionalNumber,
    country: z.string().length(2).optional().or(z.literal('').transform(() => undefined)),
    city: z.string().optional(),
    company: z.string().optional(),
    // Repeated in the query string, one per company; a single one arrives as a string.
    notCompanies: z.union([z.string(), z.array(z.string())]).optional()
      .transform((v) => (v === undefined ? [] : [v].flat().filter(Boolean))),
    tier: z.string().optional(),
    minPay: optionalNumber,
    autoApply: flag,
    excludeSenior: flag,
    hiring: flag,
    maxYears: optionalNumber,
  });

  app.get('/api/leads', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const query = LeadQuery.parse(req.query ?? {});
    const cleaned = cleanQuery(query);
    const result = await listLeads(profile.id, { ...cleaned, city: cleaned.city || undefined, company: cleaned.company || undefined, tier: cleaned.tier || undefined });
    // A posting that has closed since it was found is not listed: the shown
    // cards are back-checked, and the ones found closed are removed.
    if (cleaned.status === 'NEW' || cleaned.status === 'SHORTLISTED') {
      const closed = await backCheck(profile.id, result.leads);
      if (closed.size) {
        result.leads = result.leads.filter((l) => !closed.has(l.id));
        result.total = Math.max(0, result.total - closed.size);
      }
    }
    return {
      ...result,
      maxRescoreBatch: MAX_RESCORE_BATCH,
      // The same numbers under the shape the first paginated build returned,
      // so nothing that already reads `pagination` breaks on the way past.
      pagination: { page: result.page, pageSize: result.limit, total: result.total, totalPages: result.pages },
    };
  });

  app.get<{ Params: { id: string } }>('/api/leads/:id', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const lead = await ownedLead(profile.id, req.params.id);
    if (!lead) return reply.code(404).send(NOT_YOURS);
    return { lead };
  });

  /**
   * Fetch multiple leads by their IDs.
   *
   * Used for auto-apply when jobs are selected across multiple pages.
   */
  app.post('/api/leads/by-ids', async (req, reply) => {
    try {
      const profile = await requireProfile(req, reply);
      if (!profile) return;
      const { ids } = z
        .object({ ids: z.array(z.string().min(1)).min(1).max(MAX_APPLY_BATCH) })
        .parse(req.body ?? {});

      const leads = await prisma.jobLead.findMany({
        where: { id: { in: ids }, profileId: profile.id },
      });
      req.log.info({ count: leads.length }, 'by-ids: leads loaded');

      const directory = companyDirectory();
      req.log.info('by-ids: directory ok');

      const reports = leetcodeReports();
      req.log.info('by-ids: reports ok');

      const formattedLeads = formatLeads(leads as any, directory, reports);
      req.log.info('by-ids: formatted ok');

      // Merge the formatted leads with the original leads to get all fields
      const fullLeads = leads.map((lead) => {
        const formatted = formattedLeads.find((f) => f.id === lead.id);
        return {
          id: lead.id,
          url: lead.url,
          ats: lead.ats,
          title: lead.title,
          companyName: lead.companyName,
          location: lead.location,
          postedAt: lead.postedAt?.toISOString() ?? null,
          discoveredAt: lead.discoveredAt.toISOString(),
          remote: lead.remote,
          descriptionText: lead.descriptionText,
          score: lead.score,
          deepScored: lead.deepScored,
          scoreReasons: lead.scoreReasons,
          status: lead.status,
          applicationId: lead.applicationId,
          // Computed fields from formatLeads
          tier: formatted?.tier ?? null,
          autoApply: formatted?.autoApply ?? false,
          experience: formatted?.experience ?? null,
          pay: formatted?.pay ?? null,
          interviews90d: formatted?.interviews90d ?? 0,
          leetcode: formatted?.leetcode ?? [],
        };
      });

      return { leads: fullLeads };
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({ error: 'Invalid request', details: error.issues });
      }
      req.log.error({ err: error }, 'Error in /api/leads/by-ids');
      return reply.code(500).send({ error: (error as Error).message });
    }
  });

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
    const reranked = await rescoreLexically(profile.id);
    return { ok: true, reranked, message: `Dismissed lead and re-ranked ${reranked} remaining lead(s).` };
  });

  app.post<{ Params: { id: string } }>('/api/leads/:id/shortlist', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const lead = await ownedLead(profile.id, req.params.id);
    if (!lead) return reply.code(404).send({ error: 'Not found' });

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
    const reranked = await rescoreLexically(profile.id);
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
      // Never downgrade a real run. If the automation already submitted this,
      // the run's own record of what it sent is worth more than this flag.
      update: {},
    });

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
    await rescoreLexically(profile.id);

    return { applicationId: application.id };
  });

  const applyOptions = z.object({
    requiresReview: z.boolean().default(true),
    // Off unless asked for. Most applications do not need one.
    writeCoverLetter: z.boolean().default(false),
    // Automatically tailor resume for this job
    autoTailorResume: z.boolean().default(true),
  });

  /**
   * Turn a lead into a QUEUED application, without starting it. Returns an
   * error and status code instead when it cannot be applied to.
   */
  async function prepareApplication(
    profileId: string,
    leadId: string,
    opts: { requiresReview: boolean; writeCoverLetter: boolean },
  ): Promise<
    | { applicationId: string; alreadyRunning?: boolean }
    | { code: number; error: string; applicationId?: string; submittedAt?: Date | null; existingApplicationId?: string; scheduledAt?: Date }
  > {
    // Validate profile before proceeding
    const validation = await validateProfile(profileId);
    if (!validation.valid) {
      return { code: 400, error: `Profile incomplete: ${validation.missing.join(', ')}` };
    }

    const lead = await ownedLead(profileId, leadId);
    if (!lead) return { code: 404, error: 'Not found' };

    // Run comprehensive validation checks (skip blocking for manual applications)
    const eligibilityCheck = await validateApplicationEligibility(
      profileId,
      {
        url: lead.url,
        company: lead.companyName,
        title: lead.title,
        location: lead.location,
        descriptionText: lead.descriptionText,
        workMode: lead.remote ? 'REMOTE' : undefined,
      },
      leadId,
      undefined,
      true, // skipValidation - allow manual applications regardless of preferences
    );

    if (!eligibilityCheck.allPassed) {
      const failures = eligibilityCheck.results.filter((r) => !r.passed);
      return {
        code: 400,
        error: `Application validation failed: ${failures.map((f) => f.reason).join('; ')}`,
      };
    }

    // Atomically claim the lead to prevent race conditions
    const claim = await claimLeadForApplication(profileId, leadId);
    if (!claim.success) {
      if (claim.reason?.includes('Already applied')) {
        // Find the existing application
        const existing = await prisma.application.findFirst({
          where: {
            profileId,
            job: { url: lead.url },
          },
          select: { id: true, status: true, submittedAt: true },
        });
        if (existing?.status === 'SUBMITTED') {
          return {
            code: 409,
            error: 'You already applied to this job.',
            applicationId: existing.id,
            submittedAt: existing.submittedAt,
          };
        }
      }
      return { code: 409, error: claim.reason || 'Cannot apply to this job' };
    }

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
      update: { descriptionText: lead.descriptionText ?? undefined },
    });

    const already = await prisma.application.findUnique({
      where: { profileId_jobId: { profileId, jobId: job.id } },
      select: { id: true, status: true, submittedAt: true },
    });
    if (already?.status === 'SUBMITTED') {
      return {
        code: 409,
        error: 'You already applied to this job.',
        applicationId: already.id,
        submittedAt: already.submittedAt,
      };
    }
    // Mid-run: resetting it to QUEUED would misreport a form being filled.
    if (already && activeRuns().includes(already.id)) return { applicationId: already.id, alreadyRunning: true };

    // Check for scheduled interviews at the same company
    const interviewCheck = await hasScheduledInterview(profileId, job.company);
    if (interviewCheck.hasInterview) {
      return {
        code: 409,
        error: 'You already have a scheduled interview at this company.',
        existingApplicationId: interviewCheck.applicationId,
        scheduledAt: interviewCheck.scheduledAt,
      };
    }

    const { requiresReview, writeCoverLetter } = opts;
    const application = await prisma.application.upsert({
      where: { profileId_jobId: { profileId, jobId: job.id } },
      create: { profileId, jobId: job.id, requiresReview, writeCoverLetter },
      update: { status: 'QUEUED', blockedReason: null, requiresReview, writeCoverLetter },
    });

    await prisma.jobLead.update({
      where: { id: lead.id },
      // Processing (Saved with a run attached), not Applied: the run has only
      // started. syncLead moves it on when the run ends.
      data: { status: 'SHORTLISTED', applicationId: application.id, decidedAt: new Date() },
    });
    await learnFromDecision({
      profileId,
      job: {
        title: lead.title,
        descriptionText: lead.descriptionText ?? '',
        location: lead.location ?? undefined,
      },
      accepted: true,
    });
    return { applicationId: application.id };
  }

  /** Start an application run. The card sits in Processing until it submits. */
  app.post<{ Params: { id: string } }>('/api/leads/:id/apply', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { requiresReview, writeCoverLetter, autoTailorResume } = applyOptions.parse(req.body ?? {});

    const prepared = await prepareApplication(profile.id, req.params.id, { requiresReview, writeCoverLetter });
    if ('code' in prepared) {
      const { code, ...body } = prepared;
      return reply.code(code).send(body);
    }
    if (prepared.alreadyRunning) return { applicationId: prepared.applicationId, tailoredResumeId: null };

    await rescoreLexically(profile.id);

    // One job: tailor now, so the tab that opens shows the run with its resume.
    const tailoredResumeId = autoTailorResume ? await tailorForApplication(prepared.applicationId) : null;

    await enqueue(prepared.applicationId);
    return { applicationId: prepared.applicationId, tailoredResumeId };
  });

  /**
   * Apply to many jobs in one go. Everything is queued here, on the server,
   * before this returns - the page can be closed straight after - and the
   * queue works through them RUN_CONCURRENCY at a time. Each tailors its
   * resume when its turn comes, not now.
   */
  app.post('/api/leads/apply-bulk', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { ids, requiresReview, writeCoverLetter, autoTailorResume } = applyOptions
      .extend({ ids: z.array(z.string().min(1)).min(1).max(MAX_APPLY_BATCH) })
      .parse(req.body ?? {});

    const queued: Array<{ id: string; applicationId: string }> = [];
    const failed: Array<{ id: string; error: string }> = [];
    for (const id of [...new Set(ids)]) {
      try {
        const prepared = await prepareApplication(profile.id, id, { requiresReview, writeCoverLetter });
        if ('code' in prepared) {
          failed.push({ id, error: prepared.error });
          continue;
        }
        if (!prepared.alreadyRunning) {
          if (autoTailorResume) await bus.emitEvent(prepared.applicationId, 'LOG', TAILOR_LATER_NOTE);
          await enqueue(prepared.applicationId, { tailor: autoTailorResume });
        }
        queued.push({ id, applicationId: prepared.applicationId });
      } catch (err) {
        failed.push({ id, error: (err as Error).message });
      }
    }

    // Once for the batch, not once per job: it re-reads every unscored lead.
    void rescoreLexically(profile.id).catch(() => {});
    return { queued, failed, concurrency: CONCURRENCY, waiting: queuedRuns().length };
  });

  /**
   * Get all excluded companies for the current profile.
   */
  app.get('/api/leads/exclusions', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const exclusions = await getExcludedCompanies(profile.id);
    return { exclusions };
  });

  /**
   * Validate that the profile is ready for applications.
   */
  app.get('/api/leads/validate-profile', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const validation = await validateProfile(profile.id);
    return validation;
  });

  /**
   * Get application audit logs and statistics for the dashboard.
   */
  app.get('/api/leads/audit', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const { limit, offset } = z
      .object({
        limit: z.coerce.number().int().min(1).max(100).default(50),
        offset: z.coerce.number().int().min(0).default(0),
      })
      .parse(req.query ?? {});

    // Get recent applications with their events
    const applications = await prisma.application.findMany({
      where: { profileId: profile.id },
      include: {
        job: {
          select: {
            company: true,
            title: true,
            url: true,
          },
        },
        events: {
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset,
    });

    // Get statistics
    const [total, submitted, failed, processing] = await Promise.all([
      prisma.application.count({ where: { profileId: profile.id } }),
      prisma.application.count({ where: { profileId: profile.id, status: 'SUBMITTED' } }),
      prisma.application.count({ where: { profileId: profile.id, status: 'FAILED' } }),
      prisma.application.count({
        where: {
          profileId: profile.id,
          status: { in: ['QUEUED', 'PREPARING', 'FILLING', 'NEEDS_INPUT', 'REVIEW', 'SUBMITTING'] },
        },
      }),
    ]);

    // Get dead-lettered applications
    const deadLettered = await prisma.application.findMany({
      where: {
        profileId: profile.id,
        deadLettered: true,
      },
      select: {
        id: true,
        status: true,
        deadLetterReason: true,
        retryCount: true,
        job: {
          select: {
            company: true,
            title: true,
          },
        },
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    return {
      applications,
      statistics: {
        total,
        submitted,
        failed,
        processing,
        successRate: total > 0 ? ((submitted / total) * 100).toFixed(1) : '0',
      },
      deadLettered,
    };
  });

  /**
   * Add a company to the exclusion list.
   */
  app.post('/api/leads/exclusions', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const { companyName, reason } = z
      .object({
        companyName: z.string().min(1).max(200),
        reason: z.string().max(500).optional(),
      })
      .parse(req.body ?? {});

    await excludeCompany(profile.id, companyName, reason);
    return { ok: true, message: `Added ${companyName} to exclusion list` };
  });

  /**
   * Remove a company from the exclusion list.
   */
  app.delete<{ Params: { companyName: string } }>('/api/leads/exclusions/:companyName', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    await removeCompanyExclusion(profile.id, req.params.companyName);
    return { ok: true, message: `Removed ${req.params.companyName} from exclusion list` };
  });
}
