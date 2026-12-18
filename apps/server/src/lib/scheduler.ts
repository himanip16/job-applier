import { discoverEmployers } from '../discovery/employerDiscovery.js';
import { refreshPostings, runBackground } from '../discovery/background.js';
import cron from 'node-cron';
import { prisma } from './db.js';
import { findJobs } from '../discovery/findJobs.js';
import { config } from './config.js';
import { markExpiredLeads, sweepExpiredApplications } from '../engine/applicationReliability.js';
import { logger, createProfileLogger } from './logger.js';
import { autoApplyLeads, getSchedule } from '../automation/autoApply.js';

/**
 * Scheduler for periodic job discovery and auto-apply.
 *
 * Runs findJobs for all profiles every 12 hours (at 0, 12, 24 UTC).
 * If auto-apply is enabled, automatically applies to high-scoring discovered jobs.
 * Can also be triggered manually via an admin endpoint.
 */

const scheduledTasks: ReturnType<typeof cron.schedule>[] = [];
let isRunning = false;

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
 * All limits now come from the profile's automation policy, enforced inside
 * the shared auto-apply service: score floor, scheduled interviews, the global
 * budget, the profile's daily limit and the per-run cap. `allowSubmit` decides
 * whether queued applications may submit without review.
 */
async function autoApplyToHighScoringJobs(profileId: string, email: string): Promise<void> {
  const profileLogger = createProfileLogger(profileId, email);
  const policy = await getSchedule(profileId);
  profileLogger.info(
    { minScore: policy.minScore, maxPerRun: policy.maxPerRun, dailyLimit: policy.dailyLimit, allowSubmit: policy.allowSubmit, enabled: policy.enabled },
    '[scheduler] Auto-apply enabled; selecting leads',
  );

  const leads = await prisma.jobLead.findMany({
    where: { profileId, status: 'NEW', applicationId: null },
    orderBy: { score: 'desc' },
    take: policy.maxPerRun,
    select: { id: true },
  });
  if (!leads.length) {
    profileLogger.info({ minScore: policy.minScore }, '[scheduler] No leads available for auto-apply');
    return;
  }
  profileLogger.info({ leadCount: leads.length, minScore: policy.minScore }, '[scheduler] Found candidate leads');

  const outcome = await autoApplyLeads(profileId, leads.map((lead) => lead.id), {
    source: 'SCHEDULER',
    tailor: false,
    minScoreFloor: config.autoApplyMinScore,
  });
  profileLogger.info(
    { created: outcome.created, skipped: outcome.skipped, stopped: outcome.stopped, byReason: outcome.byReason },
    '[scheduler] Auto-apply completed',
  );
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
    const { applicationsProcessed, leadsReleased, leadsDismissed, byState } = await sweepExpiredApplications();
    if (applicationsProcessed > 0 || leadsReleased > 0 || leadsDismissed > 0) {
      logger.info({ applicationsProcessed, leadsReleased, leadsDismissed, byState }, '[scheduler] Application sweep completed');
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
