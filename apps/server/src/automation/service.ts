import { prisma, Prisma } from '../lib/db.js';
import { findJobs } from '../discovery/findJobs.js';
import { nextOccurrence, scheduleInput } from './policy.js';
import { assertWorker } from './workerLease.js';
import { logger } from '../lib/logger.js';
import { autoApplyLeads, getSchedule } from './autoApply.js';

export { getSchedule };

export async function saveSchedule(profileId: string, input: unknown) {
  const settings = scheduleInput.parse(input);
  const saved = await prisma.automationSchedule.upsert({ where: { profileId },
    create: { profileId, ...settings, version: 1, nextRunAt: settings.enabled ? new Date(Date.now() + settings.cadenceMinutes * 60_000) : null },
    update: { ...settings, version: { increment: 1 }, nextRunAt: settings.enabled ? new Date(Date.now() + settings.cadenceMinutes * 60_000) : null },
  });
  logger.info(
    { profileId, version: saved.version, enabled: saved.enabled, allowSubmit: saved.allowSubmit, cadenceMinutes: saved.cadenceMinutes, minScore: saved.minScore, maxPerRun: saved.maxPerRun, dailyLimit: saved.dailyLimit, nextRunAt: saved.nextRunAt },
    '[automation] Schedule saved',
  );
  return saved;
}

/** The unique activeKey serializes manual clicks and scheduled occurrences per person. */
export async function requestRun(profileId: string, requestId: string) {
  const schedule = await getSchedule(profileId);
  const idempotencyKey = `${profileId}:manual:${requestId}`;
  const previous = await prisma.automationRun.findUnique({ where: { idempotencyKey } });
  if (previous) {
    logger.info({ profileId, requestId, runId: previous.id, status: previous.status }, '[automation] Manual run request is a duplicate; returning the existing run');
    return previous;
  }
  try {
    const run = await prisma.automationRun.create({ data: {
      profileId, source: 'MANUAL', policyVersion: schedule.version, idempotencyKey, activeKey: profileId,
    } });
    logger.info({ profileId, requestId, runId: run.id, policyVersion: schedule.version }, '[automation] Manual run requested');
    return run;
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
    const existing = await prisma.automationRun.findFirstOrThrow({ where: { OR: [{ idempotencyKey }, { activeKey: profileId }] } });
    logger.info({ profileId, requestId, runId: existing.id, status: existing.status }, '[automation] Run already active for this profile; returning it');
    return existing;
  }
}

/** Missed occurrences coalesce into one run; there is no catch-up submission storm. */
export async function enqueueDueSchedules(now = new Date()) {
  const due = await prisma.automationSchedule.findMany({ where: { enabled: true, nextRunAt: { lte: now } } });
  if (due.length) logger.info({ due: due.length, now }, '[automation] Due schedules found');
  for (const schedule of due) {
    await prisma.$transaction(async tx => {
      const moved = await tx.automationSchedule.updateMany({ where: { profileId: schedule.profileId, version: schedule.version, enabled: true, nextRunAt: schedule.nextRunAt },
        data: { nextRunAt: nextOccurrence(schedule.nextRunAt!, schedule.cadenceMinutes, now) } });
      if (!moved.count) {
        logger.debug({ profileId: schedule.profileId }, '[automation] Schedule moved by another worker; skipping');
        return;
      }
      // Updating the schedule row serializes schedulers. Manual creation is protected by activeKey.
      if (await tx.automationRun.findUnique({ where: { activeKey: schedule.profileId } })) {
        logger.info({ profileId: schedule.profileId }, '[automation] A run is already active for this profile; coalescing scheduled occurrence');
        return;
      }
      const run = await tx.automationRun.create({ data: {
        profileId: schedule.profileId, source: 'SCHEDULED', policyVersion: schedule.version,
        scheduledFor: schedule.nextRunAt!, activeKey: schedule.profileId,
        idempotencyKey: `${schedule.profileId}:scheduled:${schedule.nextRunAt!.toISOString()}`,
      } });
      logger.info({ profileId: schedule.profileId, runId: run.id, scheduledFor: schedule.nextRunAt }, '[automation] Scheduled run enqueued');
    }).catch(error => {
      if (error?.code !== 'P2002') throw error;
      logger.debug({ profileId: schedule.profileId }, '[automation] Duplicate run raced; ignoring');
    });
  }
}

const boards = new Set(API_SOURCES.map(source => source.id));

/** Discovery and selection are shared by Run now and cadence. Never retry an old application here. */
export async function processAutomationRun(runId: string) {
  await assertWorker();
  const claimed = await prisma.automationRun.updateMany({ where: { id: runId, status: 'QUEUED' }, data: { status: 'RUNNING', startedAt: new Date() } });
  if (!claimed.count) {
    logger.debug({ runId }, '[automation] Run was already claimed or is not queued; skipping');
    return;
  }
  const run = await prisma.automationRun.findUniqueOrThrow({ where: { id: runId }, include: { profile: true } });
  logger.info(
    { runId, profileId: run.profileId, source: run.source, policyVersion: run.policyVersion },
    '[automation] Processing run',
  );
  try {
    const policy = await getSchedule(run.profileId);
    logger.info(
      { runId, version: policy.version, runPolicyVersion: run.policyVersion, enabled: policy.enabled, minScore: policy.minScore, maxPerRun: policy.maxPerRun, dailyLimit: policy.dailyLimit, allowSubmit: policy.allowSubmit, requireResearch: policy.requireResearch },
      '[automation] Policy snapshot',
    );
    if (policy.version !== run.policyVersion || (run.source === 'SCHEDULED' && !policy.enabled)) throw new Error('Automation settings changed; start a new run.');
    logger.info({ runId, country: run.profile.discoveryCountry, openToIndia: run.profile.discoveryOpenToIndia }, '[automation] Running job discovery for the run');
    // The run queues its own applications below, through the shared gates.
    // Letting discovery queue them too would bypass the run's linkage and caps.
    await findJobs(run.profileId, {
      catalogOnly: true,
      country: run.profile.discoveryCountry ?? undefined,
      openToIndia: run.profile.discoveryOpenToIndia,
      deepScoreTop: 25,
      queueApplications: false,
    });
    const leads = await prisma.jobLead.findMany({ where: { profileId: run.profileId, status: 'NEW', score: { gte: policy.minScore }, applicationId: null }, orderBy: { score: 'desc' }, take: 100 });
    logger.info({ runId, candidates: leads.length, minScore: policy.minScore }, '[automation] Candidate leads selected');
    const outcome = await autoApplyLeads(run.profileId, leads.map((lead) => lead.id), {
      source: 'AUTOMATION',
      runId,
      expectedPolicyVersion: run.policyVersion,
      requireResearch: policy.requireResearch,
    });
    if (outcome.stopped === 'policy-changed') throw new Error('Automation settings changed; remaining jobs were not queued.');
    await prisma.automationRun.update({ where: { id: runId }, data: { status: 'DISPATCHED' } });
    logger.info(
      { runId, candidates: leads.length, created: outcome.created, skipped: outcome.skipped, stopped: outcome.stopped, byReason: outcome.byReason },
      '[automation] Run dispatched',
    );
  } catch (error) {
    logger.error({ runId, error: (error as Error).message }, '[automation] Run failed');
    await prisma.automationRun.update({ where: { id: runId }, data: { status: 'FAILED', error: String(error).slice(0, 2000), finishedAt: new Date(), activeKey: null } });
  }
}

export async function finishDispatchedRuns() {
  const runs = await prisma.automationRun.findMany({ where: { status: 'DISPATCHED', activeKey: { not: null } }, include: { applications: { select: { executionRequested: true, executionOwner: true } } } });
  if (runs.length) logger.debug({ dispatched: runs.length }, '[automation] Checking dispatched runs for completion');
  for (const run of runs) if (run.applications.every(app => !app.executionRequested && !app.executionOwner)) {
    await prisma.automationRun.update({ where: { id: run.id }, data: { status: 'COMPLETED', activeKey: null, finishedAt: new Date() } });
    logger.info({ runId: run.id, profileId: run.profileId, applications: run.applications.length }, '[automation] Run completed');
  }
}
