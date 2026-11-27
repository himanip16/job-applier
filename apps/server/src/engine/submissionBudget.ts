import { prisma } from '../lib/db.js';
import { config } from '../lib/config.js';
import { bus } from '../lib/events.js';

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
  if (waitingRun && recent >= config.maxSubmitsPerHour) {
    await bus.emitEvent(
      waitingRun,
      'LOG',
      `Hourly limit reached (${recent}/${config.maxSubmitsPerHour}). Waiting for room, then submitting.`,
    );
    while (recent >= config.maxSubmitsPerHour) {
      await new Promise((r) => setTimeout(r, 60_000));
      recent = await recentSubmits();
    }
  }
  if (recent >= config.maxSubmitsPerHour) {
    throw new SubmissionBudgetError(
      `Submission budget reached (${recent}/${config.maxSubmitsPerHour} in the last hour). ` +
        'This cap exists so a bug cannot spray fifty applications in your name.',
    );
  }
}
