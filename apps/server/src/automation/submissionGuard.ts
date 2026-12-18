import { prisma } from '../lib/db.js';
import { config } from '../lib/config.js';
import { isEmergencyKillSwitchActive } from '../engine/killSwitch.js';
import { assertWorker, workerId } from './workerLease.js';
import { localDay } from './policy.js';
import { logger } from '../lib/logger.js';

/** Called immediately before every automated final click, including validation retries. */
export async function authorizeSubmission(applicationId: string) {
  logger.info({ applicationId, workerId }, '[guard] Authorizing final submission');
  await assertWorker();
  if (await isEmergencyKillSwitchActive()) {
    logger.warn({ applicationId }, '[guard] Rejected: emergency kill switch is active');
    throw new Error('Applications are paused by the server operator.');
  }
  return prisma.$transaction(async tx => {
    const app = await tx.application.findUniqueOrThrow({ where: { id: applicationId }, include: { automationRun: true } });
    if (app.executionOwner !== workerId) {
      logger.warn({ applicationId, executionOwner: app.executionOwner, workerId }, '[guard] Rejected: another worker owns the application');
      throw new Error('This worker no longer owns the application.');
    }
    if (config.dryRunMode || app.dryRun) {
      logger.warn({ applicationId, dryRunMode: config.dryRunMode, appDryRun: app.dryRun }, '[guard] Rejected: dry run');
      throw new Error('Dry run: final submission is disabled.');
    }
    if (app.submittedAt || app.status === 'SUBMITTED') {
      logger.warn({ applicationId, status: app.status, submittedAt: app.submittedAt }, '[guard] Rejected: already submitted');
      throw new Error('Application was already submitted.');
    }
    if (app.automationRun) {
      await tx.$queryRaw`SELECT "profileId" FROM "AutomationSchedule" WHERE "profileId" = ${app.profileId} FOR UPDATE`;
      const policy = await tx.automationSchedule.findUniqueOrThrow({ where: { profileId: app.profileId } });
      if (policy.version !== app.automationRun.policyVersion) {
        logger.warn({ applicationId, policyVersion: policy.version, runPolicyVersion: app.automationRun.policyVersion }, '[guard] Rejected: policy changed mid-run');
        throw new Error('Automation settings changed; submission stopped.');
      }
      // Review-only runs have an explicit approval gate. Autopilot needs standing consent.
      if (!app.requiresReview && !policy.allowSubmit) {
        logger.warn({ applicationId }, '[guard] Rejected: automatic submission is disabled for this user');
        throw new Error('Automatic submission is disabled for this user.');
      }
      if (app.automationRun.source === 'SCHEDULED' && !policy.enabled) {
        logger.warn({ applicationId }, '[guard] Rejected: scheduled automation was paused');
        throw new Error('Scheduled automation was paused.');
      }
      const recent = await tx.application.findMany({ where: { profileId: app.profileId, id: { not: app.id }, OR: [
        { submittedAt: { gte: new Date(Date.now() - 48 * 3600_000) } }, { reconciliationRequired: true },
      ] }, select: { submittedAt: true, reconciliationRequired: true } });
      const day = localDay(new Date(), policy.timezone);
      const usedToday = recent.filter(item => item.reconciliationRequired || (item.submittedAt && localDay(item.submittedAt, policy.timezone) === day)).length;
      if (usedToday >= policy.dailyLimit) {
        logger.warn({ applicationId, usedToday, dailyLimit: policy.dailyLimit, timezone: policy.timezone }, '[guard] Rejected: daily limit reached');
        throw new Error('Your daily application limit has been reached.');
      }
      logger.info({ applicationId, usedToday, dailyLimit: policy.dailyLimit, allowSubmit: policy.allowSubmit, requiresReview: app.requiresReview }, '[guard] Policy checks passed');
    }
    // A prior click must be reconciled, unless the site explicitly rejected it.
    if (app.reconciliationRequired && app.status !== 'SUBMITTING') {
      logger.warn({ applicationId, status: app.status }, '[guard] Rejected: a previous submission needs reconciliation');
      throw new Error('Previous submission needs reconciliation.');
    }
    logger.info({ applicationId }, '[guard] Submission authorized');
  });
}
