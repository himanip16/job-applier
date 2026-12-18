import { prisma } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { claimLeadInTransaction, hasScheduledInterview } from '../engine/applicationReliability.js';
import { validateApplicationEligibility } from '../engine/validation/index.js';
import { adapterFor } from '../ats/registry.js';
import { enqueue } from '../engine/queue.js';
import { researchForJob } from '../research/service.js';
import { learnFromDecision } from '../discovery/scoring.js';
import { API_SOURCES } from '../discovery/sources/index.js';
import { localDay } from './policy.js';

/**
 * The one auto-apply path.
 *
 * Applications used to be created in three places - discovery intake, the
 * legacy scheduler and policy automation - and each enforced a different
 * subset of the limits. They now all come through here, so a lead is only
 * turned into an application when the same gates pass:
 *
 *   score >= policy.minScore, no scheduled interview at the company,
 *   the global daily/weekly/monthly budget, the profile's daily limit
 *   (reserved, not just submitted), and the per-run cap.
 *
 * `allowSubmit` decides the review gate: it never blocks preparation, it only
 * decides whether the run may submit without the human's go-ahead.
 */

export type AutoApplySource = 'DISCOVERY' | 'SCHEDULER' | 'AUTOMATION';

export interface AutoApplyOptions {
  source: AutoApplySource;
  /** Link created applications to this run and count them against its per-run cap. */
  runId?: string;
  /** Refuse to queue if the schedule changed since the run was created. */
  expectedPolicyVersion?: number;
  /** Scheduled runs only run while the user has automation enabled. */
  requireEnabled?: boolean;
  /** Write a company-research cover note before executing. */
  requireResearch?: boolean;
  /** Tailor the resume before executing. */
  tailor?: boolean;
  /** Hard cap for this call. Defaults to the policy's maxPerRun. */
  limit?: number;
  /** Extra score floor on top of the policy (legacy env override). */
  minScoreFloor?: number;
}

export interface AutoApplyOutcome {
  created: number;
  skipped: number;
  stopped?: 'daily-limit' | 'per-run-limit' | 'policy-changed';
  byReason: Record<string, number>;
  applicationIds: string[];
}

/** The profile's automation policy, created with defaults on first use. */
export async function getSchedule(profileId: string) {
  return prisma.automationSchedule.upsert({ where: { profileId }, create: { profileId }, update: {} });
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Applications already reserved today: requested runs, submits in flight,
 * reconciled rows, and anything submitted on the profile's local day.
 */
export async function reservedDailyCount(tx: Tx, profileId: string, timezone: string, excludingId?: string): Promise<number> {
  const now = new Date();
  const rows = await tx.application.findMany({ where: { profileId, ...(excludingId ? { id: { not: excludingId } } : {}), OR: [
    { submittedAt: { gte: new Date(now.getTime() - 48 * 3600_000) } },
    { executionRequested: true }, { status: 'SUBMITTING' }, { reconciliationRequired: true },
  ] }, select: { submittedAt: true, executionRequested: true, status: true, reconciliationRequired: true } });
  return rows.filter(row => row.executionRequested || row.reconciliationRequired || row.status === 'SUBMITTING' || (row.submittedAt && localDay(row.submittedAt, timezone) === localDay(now, timezone))).length;
}

/** Statuses where an application already exists and must not be reset. */
const ACTIVE_STATUSES = new Set(['QUEUED', 'PREPARING', 'FILLING', 'NEEDS_INPUT', 'REVIEW', 'SUBMITTING', 'NEEDS_HUMAN']);

/**
 * Boards with a real form adapter, where a run can actually reach submit.
 * Careers pages, Workday and LinkedIn still park on the wizard's unknowns, so
 * they are left for a human until their adapters catch up.
 */
const AUTO_APPLY_SOURCES = new Set(API_SOURCES.map((source) => source.id));

export async function autoApplyLeads(
  profileId: string,
  leadIds: string[],
  opts: AutoApplyOptions,
): Promise<AutoApplyOutcome> {
  const outcome: AutoApplyOutcome = { created: 0, skipped: 0, byReason: {}, applicationIds: [] };
  const skip = (reason: string, context: Record<string, unknown> = {}) => {
    outcome.skipped++;
    outcome.byReason[reason] = (outcome.byReason[reason] ?? 0) + 1;
    logger.info({ profileId, source: opts.source, runId: opts.runId, reason, ...context }, '[autoapply] Skipped lead');
  };

  const policy = await getSchedule(profileId);
  const minScore = Math.max(policy.minScore, opts.minScoreFloor ?? 0);
  const limit = opts.limit ?? policy.maxPerRun;
  logger.info(
    { profileId, source: opts.source, runId: opts.runId, leads: leadIds.length, minScore, limit, dailyLimit: policy.dailyLimit, allowSubmit: policy.allowSubmit, enabled: policy.enabled },
    '[autoapply] Starting',
  );

  if (opts.requireEnabled && !policy.enabled) {
    skip('automation-disabled');
    logger.info({ profileId, skipped: outcome.skipped }, '[autoapply] Finished (automation disabled)');
    return outcome;
  }

  for (const leadId of leadIds) {
    if (outcome.created >= limit) {
      outcome.stopped = 'per-run-limit';
      logger.info({ profileId, created: outcome.created, limit }, '[autoapply] Per-call cap reached; stopping');
      break;
    }
    const lead = await prisma.jobLead.findUnique({ where: { id: leadId } });
    if (!lead || lead.profileId !== profileId) {
      skip('not-found', { leadId });
      continue;
    }
    // The URL decides the adapter, not lead.ats: catalog-backed leads leave
    // ats empty because their details live on the shared posting.
    const leadAdapter = adapterFor(lead.url);
    if (!AUTO_APPLY_SOURCES.has(leadAdapter.id)) {
      skip('unsupported-ats', { leadId, ats: leadAdapter.id, title: lead.title, company: lead.companyName });
      continue;
    }
    if (lead.applicationId) {
      skip('already-linked', { leadId, applicationId: lead.applicationId });
      continue;
    }
    if (lead.score < minScore) {
      skip('below-min-score', { leadId, score: lead.score, minScore, title: lead.title, company: lead.companyName });
      continue;
    }

    logger.debug({ profileId, leadId, score: lead.score, ats: lead.ats, title: lead.title, company: lead.companyName }, '[autoapply] Validating lead');
    const eligibility = await validateApplicationEligibility(
      profileId,
      {
        url: lead.url,
        company: lead.companyName,
        title: lead.title,
        location: lead.location,
        descriptionText: lead.descriptionText,
        workMode: lead.remote ? 'REMOTE' : undefined,
      },
      lead.id,
    );
    if (!eligibility.allPassed) {
      const failures = eligibility.results.filter((r) => !r.passed);
      skip('ineligible', {
        leadId,
        failures: failures.map((f) => ({ category: f.category, reason: f.reason })),
      });
      await prisma.autoApplyDecision.create({
        data: {
          profileId,
          leadId: lead.id,
          approved: false,
          score: lead.score,
          reason: `Validation failed: ${failures.map((f) => f.reason).join('; ')}`,
          failures: failures.map((f) => ({ category: f.category, reason: f.reason })),
          source: opts.source,
          dryRun: eligibility.isDryRun,
        },
      });
      continue;
    }

    const interview = await hasScheduledInterview(profileId, lead.companyName);
    if (interview.hasInterview) {
      skip('interview-scheduled', { leadId, company: lead.companyName, applicationId: interview.applicationId });
      continue;
    }

    type TxResult =
      | { kind: 'created'; applicationId: string; jobId: string; company: string; title: string }
      | { kind: 'skipped'; reason: string; context?: Record<string, unknown> }
      | { kind: 'stopped'; reason: 'daily-limit' | 'per-run-limit' | 'policy-changed' };

    let result: TxResult;
    try {
      result = await prisma.$transaction(async (tx): Promise<TxResult> => {
        // Serialize reservations with settings changes and submission checks.
        await tx.$queryRaw`SELECT "profileId" FROM "AutomationSchedule" WHERE "profileId" = ${profileId} FOR UPDATE`;
        const latest = await tx.automationSchedule.findUniqueOrThrow({ where: { profileId } });
        if (opts.expectedPolicyVersion !== undefined && latest.version !== opts.expectedPolicyVersion) {
          return { kind: 'stopped', reason: 'policy-changed' };
        }
        const used = await reservedDailyCount(tx, profileId, latest.timezone);
        if (used >= latest.dailyLimit) {
          return { kind: 'stopped', reason: 'daily-limit' };
        }
        if (opts.runId) {
          const runCount = await tx.application.count({ where: { automationRunId: opts.runId } });
          if (runCount >= latest.maxPerRun) {
            return { kind: 'stopped', reason: 'per-run-limit' };
          }
        }

        const adapter = adapterFor(lead.url);
        const job = await tx.job.upsert({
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

        // Checked before claiming: a blocked existing application must leave
        // the lead untouched, and a SUBMITTED one must never be reset.
        const existing = await tx.application.findUnique({ where: { profileId_jobId: { profileId, jobId: job.id } } });
        if (existing && (existing.status === 'SUBMITTED' || ACTIVE_STATUSES.has(existing.status))) {
          return { kind: 'skipped', reason: `existing-${existing.status.toLowerCase()}`, context: { applicationId: existing.id } };
        }

        const claim = await claimLeadInTransaction(tx, profileId, lead.id);
        if (!claim.success) {
          return { kind: 'skipped', reason: `claim-${(claim.code ?? 'failed').toLowerCase()}`, context: { detail: claim.reason } };
        }

        const data = {
          status: 'QUEUED' as const,
          blockedReason: null,
          requiresReview: !latest.allowSubmit,
          writeCoverLetter: false,
          dryRun: eligibility.isDryRun,
          executionRequested: true,
          tailorRequested: opts.tailor ?? false,
          automationRunId: opts.runId ?? null,
          deadLettered: false,
          nextRetryAt: null,
        };
        const application = existing
          ? await tx.application.update({ where: { id: existing.id }, data })
          : await tx.application.create({ data: { profileId, jobId: job.id, ...data } });
        await tx.jobLead.update({
          where: { id: lead.id },
          data: { status: 'SHORTLISTED', applicationId: application.id, decidedAt: new Date() },
        });
        await tx.autoApplyDecision.create({ data: {
          profileId,
          leadId: lead.id,
          jobId: job.id,
          applicationId: application.id,
          approved: true,
          score: lead.score,
          reason: `Queued by ${opts.source.toLowerCase()} auto-apply; all gates passed.`,
          source: opts.source,
          dryRun: eligibility.isDryRun,
        } });
        if (opts.runId) {
          await tx.automationRun.update({ where: { id: opts.runId }, data: { queuedCount: { increment: 1 } } });
        }
        return { kind: 'created', applicationId: application.id, jobId: job.id, company: job.company, title: job.title };
      });
    } catch (error) {
      skip('transaction-failed', { leadId, error: (error as Error).message });
      continue;
    }

    if (result.kind === 'stopped') {
      outcome.stopped = result.reason;
      logger.info({ profileId, runId: opts.runId, reason: result.reason }, '[autoapply] Stopping the batch');
      break;
    }
    if (result.kind === 'skipped') {
      skip(result.reason, { leadId, ...result.context });
      continue;
    }

    if (opts.requireResearch) {
      logger.info({ profileId, applicationId: result.applicationId, jobId: result.jobId }, '[autoapply] Researching the company');
      try {
        const research = await researchForJob(result.jobId, lead.descriptionText || '');
        if (research.coverNote) {
          await prisma.application.update({ where: { id: result.applicationId }, data: { coverLetter: research.coverNote } });
        }
        logger.info({ profileId, applicationId: result.applicationId, hasCoverNote: !!research.coverNote }, '[autoapply] Research finished');
      } catch (error) {
        logger.warn({ profileId, applicationId: result.applicationId, error: (error as Error).message }, '[autoapply] Research failed; continuing without it');
      }
    }

    await enqueue(result.applicationId, { tailor: opts.tailor ?? false });
    outcome.created++;
    outcome.applicationIds.push(result.applicationId);
    logger.info(
      { profileId, source: opts.source, runId: opts.runId, applicationId: result.applicationId, jobId: result.jobId, title: result.title, company: result.company, score: lead.score, requiresReview: !policy.allowSubmit, dryRun: eligibility.isDryRun },
      '[autoapply] Queued application',
    );

    void learnFromDecision({
      profileId,
      job: { title: lead.title, descriptionText: lead.descriptionText ?? '', location: lead.location ?? undefined },
      accepted: true,
      reason: `Auto-applied via ${opts.source.toLowerCase()}`,
    }).catch((error: unknown) => logger.warn({ profileId, leadId, error: (error as Error).message }, '[autoapply] Learning from decision failed'));
  }

  logger.info(
    { profileId, source: opts.source, runId: opts.runId, created: outcome.created, skipped: outcome.skipped, stopped: outcome.stopped, byReason: outcome.byReason },
    '[autoapply] Finished',
  );
  return outcome;
}
