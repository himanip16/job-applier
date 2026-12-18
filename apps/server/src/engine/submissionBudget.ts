import { prisma } from '../lib/db.js';
import { config } from '../lib/config.js';
import { bus } from '../lib/events.js';
import { logger } from '../lib/logger.js';

export class SubmissionBudgetError extends Error {}

let submitLock: Promise<unknown> = Promise.resolve();

export function withSubmitLock<T>(fn: () => Promise<T>): Promise<T> {
  const turn = submitLock.then(fn);
  submitLock = turn.catch(() => {});
  return turn;
}

/**
 * The hourly cap. A run you are watching fails when it is reached; an
 * autopilot run waits for room, since the whole point is to keep going.
 *
 * Runs mid-submit count too: with several filling at once, one can be past
 * this check and not yet SUBMITTED when the next one arrives.
 */
export function recentSubmits(): Promise<number> {
  return prisma.application.count({
    where: {
      OR: [
        { status: 'SUBMITTED', submittedAt: { gte: new Date(Date.now() - 60 * 60 * 1000) } },
        { status: 'SUBMITTING' },
      ],
    },
  });
}

export async function enforceSubmitBudget(waitingRun: string | null): Promise<void> {
  let recent = await recentSubmits();
  logger.debug({ waitingRun, recent, maxPerHour: config.maxSubmitsPerHour }, '[budget] Checking the hourly submit budget');
  if (waitingRun && recent >= config.maxSubmitsPerHour) {
    logger.warn({ waitingRun, recent, maxPerHour: config.maxSubmitsPerHour }, '[budget] Hourly limit reached for a waiting run');
    await bus.emitEvent(
      waitingRun,
      'LOG',
      `Hourly limit reached (${recent}/${config.maxSubmitsPerHour}). Application will be retried later.`,
    );
    // Don't wait - let the application fail and be retried via the retry mechanism
    // This removes the 60-second pause for speed
  }
  if (recent >= config.maxSubmitsPerHour) {
    logger.warn({ recent, maxPerHour: config.maxSubmitsPerHour }, '[budget] Submission budget exhausted; refusing to submit');
    throw new SubmissionBudgetError(
      `Submission budget reached (${recent}/${config.maxSubmitsPerHour} in the last hour). ` +
        'This cap exists so a bug cannot spray fifty applications in your name.',
    );
  }
  logger.debug({ recent, maxPerHour: config.maxSubmitsPerHour }, '[budget] Submission budget has room');
}
