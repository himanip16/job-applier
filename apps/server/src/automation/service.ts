import { prisma, Prisma } from '../lib/db.js';
import { findJobs } from '../discovery/findJobs.js';
import { adapterFor } from '../ats/registry.js';
import { API_SOURCES } from '../discovery/sources/index.js';
import { validateApplicationEligibility } from '../engine/validation/index.js';
import { hasScheduledInterview } from '../engine/applicationReliability.js';
import { localDay, nextOccurrence, scheduleInput } from './policy.js';
import { assertWorker } from './workerLease.js';
import { researchForJob } from '../research/service.js';

export async function getSchedule(profileId: string) {
  return prisma.automationSchedule.upsert({ where: { profileId }, create: { profileId }, update: {} });
}

export async function saveSchedule(profileId: string, input: unknown) {
  const settings = scheduleInput.parse(input);
  return prisma.automationSchedule.upsert({ where: { profileId },
    create: { profileId, ...settings, version: 1, nextRunAt: settings.enabled ? new Date(Date.now() + settings.cadenceMinutes * 60_000) : null },
    update: { ...settings, version: { increment: 1 }, nextRunAt: settings.enabled ? new Date(Date.now() + settings.cadenceMinutes * 60_000) : null },
  });
}

/** The unique activeKey serializes manual clicks and scheduled occurrences per person. */
export async function requestRun(profileId: string, requestId: string) {
  const schedule = await getSchedule(profileId);
  const idempotencyKey = `${profileId}:manual:${requestId}`;
  const previous = await prisma.automationRun.findUnique({ where: { idempotencyKey } });
  if (previous) return previous;
  try {
    return await prisma.automationRun.create({ data: {
      profileId, source: 'MANUAL', policyVersion: schedule.version, idempotencyKey, activeKey: profileId,
    } });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    return prisma.automationRun.findFirstOrThrow({ where: { OR: [{ idempotencyKey }, { activeKey: profileId }] } });
  }
}

/** Missed occurrences coalesce into one run; there is no catch-up submission storm. */
export async function enqueueDueSchedules(now = new Date()) {
  const due = await prisma.automationSchedule.findMany({ where: { enabled: true, nextRunAt: { lte: now } } });
  for (const schedule of due) {
    await prisma.$transaction(async tx => {
      const moved = await tx.automationSchedule.updateMany({ where: { profileId: schedule.profileId, version: schedule.version, enabled: true, nextRunAt: schedule.nextRunAt },
        data: { nextRunAt: nextOccurrence(schedule.nextRunAt!, schedule.cadenceMinutes, now) } });
      if (!moved.count) return;
      // Updating the schedule row serializes schedulers. Manual creation is protected by activeKey.
      if (await tx.automationRun.findUnique({ where: { activeKey: schedule.profileId } })) return;
      await tx.automationRun.create({ data: {
        profileId: schedule.profileId, source: 'SCHEDULED', policyVersion: schedule.version,
        scheduledFor: schedule.nextRunAt!, activeKey: schedule.profileId,
        idempotencyKey: `${schedule.profileId}:scheduled:${schedule.nextRunAt!.toISOString()}`,
      } });
    }).catch(error => { if (error?.code !== 'P2002') throw error; });
  }
}

const boards = new Set(API_SOURCES.map(source => source.id));

/** Discovery and selection are shared by Run now and cadence. Never retry an old application here. */
export async function processAutomationRun(runId: string) {
  await assertWorker();
  const claimed = await prisma.automationRun.updateMany({ where: { id: runId, status: 'QUEUED' }, data: { status: 'RUNNING', startedAt: new Date() } });
  if (!claimed.count) return;
  const run = await prisma.automationRun.findUniqueOrThrow({ where: { id: runId }, include: { profile: true } });
  try {
    const policy = await getSchedule(run.profileId);
    if (policy.version !== run.policyVersion || (run.source === 'SCHEDULED' && !policy.enabled)) throw new Error('Automation settings changed; start a new run.');
    await findJobs(run.profileId, { catalogOnly: true, country: run.profile.discoveryCountry ?? undefined, openToIndia: run.profile.discoveryOpenToIndia, deepScoreTop: 25 });
    const leads = await prisma.jobLead.findMany({ where: { profileId: run.profileId, status: 'NEW', score: { gte: policy.minScore }, applicationId: null }, orderBy: { score: 'desc' }, take: 100 });
    for (const lead of leads) {
      await assertWorker();
      if (!boards.has(lead.ats ?? '')) continue;
      const eligibility = await validateApplicationEligibility(run.profileId, {
        url: lead.url, company: lead.companyName, title: lead.title, location: lead.location, descriptionText: lead.descriptionText,
      }, lead.id);
      if (!eligibility.allPassed || (await hasScheduledInterview(run.profileId, lead.companyName)).hasInterview) continue;
      const queued = await prisma.$transaction(async tx => {
        // A row lock serializes reservations with settings changes and submission checks.
        await tx.$queryRaw`SELECT "profileId" FROM "AutomationSchedule" WHERE "profileId" = ${run.profileId} FOR UPDATE`;
        const latest = await tx.automationSchedule.findUniqueOrThrow({ where: { profileId: run.profileId } });
        if (latest.version !== run.policyVersion) throw new Error('Automation settings changed; remaining jobs were not queued.');
        const count = await tx.application.count({ where: { automationRunId: runId } });
        if (count >= latest.maxPerRun) return false;
        const used = await reservedDailyCount(tx, run.profileId, latest.timezone);
        if (used >= latest.dailyLimit) return false;
        const job = await tx.job.upsert({ where: { url: lead.url }, create: { url: lead.url, ats: adapterFor(lead.url).id, company: lead.companyName, title: lead.title, location: lead.location, descriptionText: lead.descriptionText }, update: {} });
        if (await tx.application.findUnique({ where: { profileId_jobId: { profileId: run.profileId, jobId: job.id } } })) return true;

        // Perform company research if enabled
        let coverNote: string | null = null;
        if (latest.requireResearch) {
          try {
            const researchResult = await researchForJob(job.id, lead.descriptionText || '');
            coverNote = researchResult.coverNote;
          } catch (error) {
            console.error(`[automation] Research failed for ${lead.companyName}:`, error);
            // Continue without research - fallback to generic note
          }
        }

        const app = await tx.application.create({ data: {
          profileId: run.profileId, jobId: job.id, automationRunId: runId,
          requiresReview: !latest.allowSubmit, dryRun: eligibility.isDryRun, executionRequested: true,
          coverLetter: coverNote,
        } });
        await tx.jobLead.update({ where: { id: lead.id }, data: { status: 'SHORTLISTED', applicationId: app.id, decidedAt: new Date() } });
        await tx.autoApplyDecision.create({ data: { profileId: run.profileId, leadId: lead.id, jobId: job.id, applicationId: app.id, approved: true, score: lead.score, reason: 'Matched user automation policy; queued for execution.', source: run.source, dryRun: eligibility.isDryRun } });
        await tx.automationRun.update({ where: { id: runId }, data: { queuedCount: { increment: 1 } } });
        return true;
      });
      if (!queued) break;
    }
    await prisma.automationRun.update({ where: { id: runId }, data: { status: 'DISPATCHED' } });
  } catch (error) {
    await prisma.automationRun.update({ where: { id: runId }, data: { status: 'FAILED', error: String(error).slice(0, 2000), finishedAt: new Date(), activeKey: null } });
  }
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];
export async function reservedDailyCount(tx: Tx, profileId: string, timezone: string, excludingId?: string): Promise<number> {
  const now = new Date();
  const rows = await tx.application.findMany({ where: { profileId, ...(excludingId ? { id: { not: excludingId } } : {}), OR: [
    { submittedAt: { gte: new Date(now.getTime() - 48 * 3600_000) } },
    { executionRequested: true }, { status: 'SUBMITTING' }, { reconciliationRequired: true },
  ] }, select: { submittedAt: true, executionRequested: true, status: true, reconciliationRequired: true } });
  return rows.filter(row => row.executionRequested || row.reconciliationRequired || row.status === 'SUBMITTING' || (row.submittedAt && localDay(row.submittedAt, timezone) === localDay(now, timezone))).length;
}

export async function finishDispatchedRuns() {
  const runs = await prisma.automationRun.findMany({ where: { status: 'DISPATCHED', activeKey: { not: null } }, include: { applications: { select: { executionRequested: true, executionOwner: true } } } });
  for (const run of runs) if (run.applications.every(app => !app.executionRequested && !app.executionOwner)) {
    await prisma.automationRun.update({ where: { id: run.id }, data: { status: 'COMPLETED', activeKey: null, finishedAt: new Date() } });
  }
}
