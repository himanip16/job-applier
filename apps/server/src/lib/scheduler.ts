import { discoverEmployers } from '../discovery/employerDiscovery.js';
import { refreshPostings, runBackground } from '../discovery/background.js';
import cron from 'node-cron';
import { prisma } from './db.js';
import { findJobs } from '../discovery/findJobs.js';
import { config } from './config.js';
import { adapterFor } from '../ats/registry.js';
import { learnFromDecision } from '../discovery/signalLearning.js';
import { API_SOURCES } from '../discovery/sources/index.js';
import { claimLeadForApplication, markExpiredLeads, hasScheduledInterview, sweepExpiredApplications } from '../engine/applicationReliability.js';
import { validateApplicationEligibility } from '../engine/validation/index.js';
import { writeOutboxEvent } from '../engine/outbox.js';
import { bestEffort, BestEffortError, RecoverableError, CriticalError } from './errorHandler.js';
import { withSchedulerLock, isLockHeld } from './distributedLock.js';
import { logger, createProfileLogger, createApplicationLogger } from './logger.js';

/**
 * Scheduler for periodic job discovery and auto-apply.
 *
 * Runs findJobs for all profiles every 12 hours (at 0, 12, 24 UTC).
 * If auto-apply is enabled, automatically applies to high-scoring discovered jobs.
 * Can also be triggered manually via an admin endpoint.
 */

const scheduledTasks: ReturnType<typeof cron.schedule>[] = [];
let isRunning = false;

/** The boards the app has form adapters for (can auto-apply). */
const AUTO_APPLY_BOARDS = new Set(API_SOURCES.map((s) => s.id));

/**
 * Run job discovery for all active profiles.
 *
 * This function:
 * - Acquires a distributed lock to prevent concurrent execution across multiple instances
 * - Prevents overlapping execution (in-memory check as a fast path)
 * - Finds all profiles in the database
 * - Runs findJobs for each profile
 * - Marks expired leads
 * - If auto-apply is enabled, creates and queues applications for high-scoring jobs
 * - Logs results and errors
 */
export async function runScheduledJobDiscovery(): Promise<void> {
  if (isRunning) return;
  await runBackground('matches', runJobDiscoveryInternal);

}

/**
 * Internal implementation of job discovery (assumes lock is already held).
 */
async function runJobDiscoveryInternal(): Promise<void> {
  isRunning = true;
  try {
    const profiles = await prisma.profile.findMany({
      select: { id: true, email: true, discoveryCountry: true, discoveryOpenToIndia: true },
    });

    if (!profiles.length) {
      logger.info('[scheduler] No profiles found - skipping scheduled job discovery');
      return;
    }

    logger.info({ profileCount: profiles.length }, '[scheduler] Starting job discovery');

    // Mark expired leads first
    const expiredCount = await markExpiredLeads();
    if (expiredCount > 0) {
      logger.info({ expiredCount }, '[scheduler] Marked expired leads');
    }

    for (const profile of profiles) {
      const profileLogger = createProfileLogger(profile.id, profile.email);
      try {
        profileLogger.info('[scheduler] Running job discovery');
        const report = await findJobs(profile.id, {
          catalogOnly: true,
          country: profile.discoveryCountry ?? undefined,
          openToIndia: profile.discoveryOpenToIndia,
          deepScoreTop: 20,
        });
        profileLogger.info(
          { newLeads: report.newLeads, deepScored: report.deepScored },
          '[scheduler] Job discovery completed',
        );

        // Auto-apply to high-scoring jobs if enabled
        if (config.autoApplyEnabled) {
          await autoApplyToHighScoringJobs(profile.id, profile.email);
        }
      } catch (err) {
        profileLogger.error({ err }, '[scheduler] Job discovery failed');
      }
    }

    logger.info('[scheduler] Scheduled job discovery completed');
  } finally {
    isRunning = false;
  }
}

/**
 * Auto-apply to high-scoring discovered jobs.
 *
 * Finds NEW leads that:
 * - Have a score >= AUTO_APPLY_MIN_SCORE
 * - Are on boards we can auto-apply to
 * - Have not already been applied to
 * - Limits to AUTO_APPLY_MAX_PER_RUN per run
 *
 * Creates applications and enqueues them for processing.
 */
async function autoApplyToHighScoringJobs(profileId: string, email: string): Promise<void> {
  const profileLogger = createProfileLogger(profileId, email);
  profileLogger.info('[scheduler] Auto-apply enabled');

  // Find NEW leads that meet criteria
  const leads = await prisma.jobLead.findMany({
    where: {
      profileId,
      status: 'NEW',
      score: { gte: config.autoApplyMinScore },
      ats: { in: [...AUTO_APPLY_BOARDS] },
    },
    orderBy: { score: 'desc' },
    take: config.autoApplyMaxPerRun,
    select: {
      id: true,
      url: true,
      title: true,
      companyName: true,
      location: true,
      descriptionText: true,
      score: true,
      ats: true,
    },
  });

  if (!leads.length) {
    profileLogger.info(
      { minScore: config.autoApplyMinScore },
      '[scheduler] No leads meeting auto-apply criteria',
    );
    return;
  }

  profileLogger.info(
    { leadCount: leads.length, minScore: config.autoApplyMinScore },
    '[scheduler] Found leads meeting auto-apply criteria',
  );

  let appliedCount = 0;
  let skippedCount = 0;
  for (const lead of leads) {
    const appLogger = createApplicationLogger(undefined, undefined, lead.companyName, lead.ats);
    appLogger.info(
      { title: lead.title, score: lead.score, location: lead.location },
      '[scheduler] Evaluating lead for auto-apply',
    );
    try {
      // Run comprehensive validation checks before auto-apply
      const eligibilityCheck = await validateApplicationEligibility(
        profileId,
        {
          url: lead.url,
          company: lead.companyName,
          title: lead.title,
          location: lead.location,
          descriptionText: lead.descriptionText,
          workMode: undefined,
        },
        lead.id,
      );

      if (!eligibilityCheck.allPassed) {
        const failures = eligibilityCheck.results.filter((r) => !r.passed);
        skippedCount++;
        appLogger.warn(
          { title: lead.title, failures: failures.map((f) => ({ category: f.category, reason: f.reason })) },
          '[scheduler] Skipping lead - validation failed',
        );

        // Record the auto-apply decision (rejected)
        await prisma.autoApplyDecision.create({
          data: {
            profileId,
            leadId: lead.id,
            approved: false,
            score: lead.score,
            reason: `Validation failed: ${failures.map((f) => f.reason).join('; ')}`,
            failures: failures.map((f) => ({ category: f.category, reason: f.reason })),
            source: 'SCHEDULER',
            dryRun: eligibilityCheck.isDryRun,
          },
        });

        continue;
      }
      appLogger.info({ title: lead.title, dryRun: eligibilityCheck.isDryRun }, '[scheduler] Lead passed validation');

      // Atomically claim the lead to prevent race conditions
      const claim = await claimLeadForApplication(profileId, lead.id);
      if (!claim.success) {
        skippedCount++;
        appLogger.warn(
          { title: lead.title, reason: claim.reason },
          '[scheduler] Skipping lead - claim failed',
        );
        continue;
      }
      appLogger.info({ title: lead.title }, '[scheduler] Lead claimed');

      // Create or update job record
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
      appLogger.info({ title: lead.title, jobId: job.id, ats: adapter.id }, '[scheduler] Job record ready');

      // Check for scheduled interviews at the same company
      const interviewCheck = await hasScheduledInterview(profileId, job.company);
      if (interviewCheck.hasInterview) {
        skippedCount++;
        appLogger.info(
          { title: lead.title, company: job.company, existingApplicationId: interviewCheck.applicationId },
          '[scheduler] Skipping lead - already has scheduled interview at this company',
        );
        continue;
      }

      // Create application with requiresReview=false for auto-apply
      const application = await prisma.application.upsert({
        where: { profileId_jobId: { profileId, jobId: job.id } },
        create: {
          profileId,
          jobId: job.id,
          requiresReview: false, // Auto-apply: no review gate
          writeCoverLetter: false,
          dryRun: eligibilityCheck.isDryRun,
          executionRequested: true,
          tailorRequested: false,
        },
        update: {
          status: 'QUEUED',
          blockedReason: null,
          requiresReview: false,
          writeCoverLetter: false,
          dryRun: eligibilityCheck.isDryRun,
          executionRequested: true,
          tailorRequested: false,
          deadLettered: false,
          nextRetryAt: null,
        },
      });
      appLogger.info(
        { title: lead.title, applicationId: application.id, dryRun: eligibilityCheck.isDryRun },
        '[scheduler] Application created and marked executable',
      );

      // Update lead status
      await prisma.jobLead.update({
        where: { id: lead.id },
        data: {
          status: 'SHORTLISTED',
          applicationId: application.id,
          decidedAt: new Date(),
        },
      });

      // Learn from this decision
      await bestEffort(
        () => learnFromDecision({
          profileId,
          job: {
            title: lead.title,
            descriptionText: lead.descriptionText ?? '',
            location: lead.location ?? undefined,
          },
          accepted: true,
          reason: 'Auto-applied by scheduler',
        }),
        { operation: 'learnFromDecision', entityId: profileId, jobId: job.id },
      );

      // Record the auto-apply decision (approved)
      await prisma.autoApplyDecision.create({
        data: {
          profileId,
          leadId: lead.id,
          jobId: job.id,
          applicationId: application.id,
          approved: true,
          score: lead.score,
          reason: 'Auto-applied by scheduler - all validations passed',
          source: 'SCHEDULER',
          dryRun: eligibilityCheck.isDryRun,
        },
      });

      appliedCount++;
      appLogger.info(
        { title: lead.title, score: lead.score, applicationId: application.id, dryRun: eligibilityCheck.isDryRun },
        '[scheduler] Auto-applied to lead',
      );
    } catch (err) {
      skippedCount++;
      appLogger.error(
        { err, title: lead.title },
        '[scheduler] Failed to auto-apply to lead',
      );
    }
  }

  profileLogger.info({ appliedCount, skippedCount, considered: leads.length }, '[scheduler] Auto-apply completed');
}

/**
 * Start the scheduler.
 *
 * Schedules the job to run every 12 hours at 0, 12, 24 UTC.
 * Only one scheduler can be active at a time.
 */
export function startScheduler(): void {
  if (scheduledTasks.length) return;
  const schedule = (expression: string, name: string, task: () => Promise<unknown>) => {
    scheduledTasks.push(cron.schedule(expression, async () => {
      try { await task(); } catch (error) { logger.error({ error }, `[scheduler] ${name} failed`); }
    }, { timezone: 'UTC' }));
  };
  schedule('0 3 * * *', 'employer discovery', () => runBackground('employers', discoverEmployers));
  schedule('15 */4 * * *', 'posting refresh', () => runBackground('postings', refreshPostings));
  schedule('45 4 * * *', 'digest', runScheduledJobDiscovery);
  // Run application sweep every 5 minutes instead of daily
  schedule('*/5 * * * *', 'application sweep', async () => {
    const { applicationsProcessed, leadsReleased, byState } = await sweepExpiredApplications();
    if (applicationsProcessed > 0 || leadsReleased > 0) {
      logger.info({ applicationsProcessed, leadsReleased, byState }, '[scheduler] Application sweep completed');
    }
  });
  logger.info('[scheduler] Started independent employer discovery, posting refresh, digest delivery, and application sweep');
}

/**
 * Stop the scheduler.
 */
export function stopScheduler(): void {
  for (const task of scheduledTasks) task.stop();
  scheduledTasks.length = 0;
}

/**
 * Check if the scheduler is currently running.
 */
export function isSchedulerRunning(): boolean {
  return scheduledTasks.length > 0;
}
