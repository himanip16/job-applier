import { prisma } from '../lib/db.js';
import { bus } from '../lib/events.js';
import type { FormField, ResolvedAnswer } from '@ja/shared';
import { thisApplicationOnly } from './browserEdits.js';
import { writeOutboxEvent } from './outbox.js';
import { bestEffort } from '../lib/errorHandler.js';
import { setStatus } from './runLog.js';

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
    // Manual submission may be confirmed before the engine enters SUBMITTING.
    await prisma.application.updateMany({
      where: { id: applicationId, status: { not: 'SUBMITTED' } },
      data: { reconciliationRequired: true },
    });
    await prisma.$transaction(async (tx) => {
    const app = await tx.application.update({
      where: { id: applicationId },
      data: { status: 'SUBMITTED', submittedAt: new Date(), confirmation, blockedReason: null },
    });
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
    });
  } catch (error) {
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
