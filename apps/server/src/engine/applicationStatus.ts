import { prisma } from '../lib/db.js';
import { bus } from '../lib/events.js';
import { setStatus } from './runLog.js';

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
): Promise<void> {
  await prisma.application.update({
    where: { id: applicationId },
    data: { status: 'SUBMITTED', submittedAt: new Date(), confirmation, blockedReason: null },
  });
  await bus.emitEvent(applicationId, 'STATUS', 'Submitted.', { status: 'SUBMITTED' });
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
