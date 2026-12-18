import { prisma } from '../lib/db.js';
import { bus } from '../lib/events.js';
import type { FormField, ResolvedAnswer } from '@ja/shared';
import { thisApplicationOnly } from './browserEdits.js';
import { writeOutboxEvent } from './outbox.js';
import { bestEffort } from '../lib/errorHandler.js';
import { setStatus } from './runLog.js';
import { logger } from '../lib/logger.js';

export class SubmissionPersistenceError extends Error {
  constructor(cause: unknown) {
    super('The site confirmed submission, but saving the confirmation failed. Reconcile before retrying.', { cause });
  }
}

/**
 * Autopilot hands over and moves on rather than parking. The page stays open
 * (the runner leaves it) so you can finish it there by hand.
 */
export async function setAside(applicationId: string, reason: string): Promise<void> {
  logger.warn({ applicationId, reason }, '[status] Setting application aside for a human');
  await prisma.application.update({
    where: { id: applicationId },
    data: { status: 'NEEDS_HUMAN', blockedReason: `${reason} Autopilot moved on to the next job.` },
  });
  await bus.emitEvent(applicationId, 'STATUS', `Set aside: ${reason}`, {
    status: 'NEEDS_HUMAN',
    handoff: 'SET_ASIDE',
  });
}

/**
 * Mark an application as submitted with confirmation details.
 */
export async function markSubmitted(
  applicationId: string,
  confirmation: string,
  learned?: { fields: FormField[]; answers: Map<string, ResolvedAnswer>; companyKey: string },
): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      // Fetch the application with job to calculate time-to-submit
      const application = await tx.application.findUnique({
        where: { id: applicationId },
        include: { job: true },
      });
      if (!application) throw new Error(`Application ${applicationId} not found`);

      // Calculate time from job discovery to submission
      const jobDiscoveredAt = application.job.discoveredAt || application.createdAt;
      const timeToSubmitMs = new Date().getTime() - jobDiscoveredAt.getTime();
      const timeToSubmitMinutes = Math.round(timeToSubmitMs / (60 * 1000));

      // Manual submission may be confirmed before the engine enters SUBMITTING.
      // Set reconciliationRequired within the transaction for atomicity.
      await tx.application.updateMany({
        where: { id: applicationId, status: { not: 'SUBMITTED' } },
        data: { reconciliationRequired: true },
      });
      const app = await tx.application.update({
        where: { id: applicationId },
        data: {
          status: 'SUBMITTED',
          submittedAt: new Date(),
          confirmation,
          blockedReason: null,
          timeToSubmitMinutes,
        },
      });
      logger.info(
        { applicationId, profileId: app.profileId, jobId: app.jobId, confirmation, timeToSubmitMinutes },
        '[status] Application marked SUBMITTED',
      );
      await writeOutboxEvent('application.submitted', applicationId, 'application', {
        applicationId, profileId: app.profileId, jobId: app.jobId, confirmation,
        timestamp: new Date().toISOString(),
        ...(learned ? { learned: {
          fields: learned.fields,
          // The in-memory privacy flag must be applied before serializing.
          answers: [...learned.answers].filter(([, answer]) =>
            !thisApplicationOnly.has(answer) && (answer.remember || answer.source === 'USER') &&
            answer.source !== 'GENERATED' && answer.source !== 'SKIPPED' && answer.value !== null),
          companyKey: learned.companyKey,
        } } : {}),
      }, tx);
      logger.debug({ applicationId }, '[status] Submission outbox event written');
    });
  } catch (error) {
    logger.error({ applicationId, error: (error as Error).message }, '[status] Failed to persist the submission');
    throw new SubmissionPersistenceError(error);
  }
  await bestEffort(() => bus.emitEvent(applicationId, 'STATUS', 'Submitted.', { status: 'SUBMITTED' }),
    { operation: 'submissionStatusEvent', entityId: applicationId });
}

/**
 * Mark an application as needing human intervention with a reason.
 */
export async function markNeedsHuman(
  applicationId: string,
  reason: string,
  handoff?: string,
): Promise<void> {
  logger.warn({ applicationId, reason, handoff }, '[status] Marking application NEEDS_HUMAN');
  await prisma.application.update({
    where: { id: applicationId },
    data: { status: 'NEEDS_HUMAN', blockedReason: reason },
  });
  await bus.emitEvent(
    applicationId,
    'STATUS',
    'Submitted, but no confirmation was visible. Check the browser before assuming it went through.',
    { status: 'NEEDS_HUMAN', detail: reason, ...(handoff ? { handoff } : {}) },
  );
}

/**
 * Cancel an application with a reason.
 */
export async function markCancelled(applicationId: string, reason: string): Promise<void> {
  logger.info({ applicationId, reason }, '[status] Cancelling application');
  await setStatus(applicationId, 'CANCELLED', reason);
}

/**
 * Get the job ID for an application.
 */
export async function getJobIdForApplication(applicationId: string): Promise<string> {
  const application = await prisma.application.findUnique({
    where: { id: applicationId },
    select: { jobId: true },
  });
  if (!application) {
    throw new Error(`Application ${applicationId} not found`);
  }
  return application.jobId;
}
