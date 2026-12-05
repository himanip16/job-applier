import { prisma } from '../lib/db.js';
import { config } from '../lib/config.js';
import { isEmergencyKillSwitchActive } from '../engine/killSwitch.js';
import { assertWorker, workerId } from './workerLease.js';
import { localDay } from './policy.js';

/** Called immediately before every automated final click, including validation retries. */
export async function authorizeSubmission(applicationId: string) {
  await assertWorker();
  if (await isEmergencyKillSwitchActive()) throw new Error('Applications are paused by the server operator.');
  return prisma.$transaction(async tx => {
    const app = await tx.application.findUniqueOrThrow({ where: { id: applicationId }, include: { automationRun: true } });
    if (app.executionOwner !== workerId) throw new Error('This worker no longer owns the application.');
    if (config.dryRunMode || app.dryRun) throw new Error('Dry run: final submission is disabled.');
    if (app.submittedAt || app.status === 'SUBMITTED') throw new Error('Application was already submitted.');
    if (app.automationRun) {
      await tx.$queryRaw`SELECT "profileId" FROM "AutomationSchedule" WHERE "profileId" = ${app.profileId} FOR UPDATE`;
      const policy = await tx.automationSchedule.findUniqueOrThrow({ where: { profileId: app.profileId } });
      if (policy.version !== app.automationRun.policyVersion) throw new Error('Automation settings changed; submission stopped.');
      // Review-only runs have an explicit approval gate. Autopilot needs standing consent.
      if (!app.requiresReview && !policy.allowSubmit) throw new Error('Automatic submission is disabled for this user.');
      if (app.automationRun.source === 'SCHEDULED' && !policy.enabled) throw new Error('Scheduled automation was paused.');
      const recent = await tx.application.findMany({ where: { profileId: app.profileId, id: { not: app.id }, OR: [
        { submittedAt: { gte: new Date(Date.now() - 48 * 3600_000) } }, { reconciliationRequired: true },
      ] }, select: { submittedAt: true, reconciliationRequired: true } });
      const day = localDay(new Date(), policy.timezone);
      if (recent.filter(item => item.reconciliationRequired || (item.submittedAt && localDay(item.submittedAt, policy.timezone) === day)).length >= policy.dailyLimit) {
        throw new Error('Your daily application limit has been reached.');
      }
    }
    // A prior click must be reconciled, unless the site explicitly rejected it.
    if (app.reconciliationRequired && app.status !== 'SUBMITTING') throw new Error('Previous submission needs reconciliation.');
  });
}
