import type { Page } from 'playwright';
import { prisma } from '../lib/db.js';
import { bus } from '../lib/events.js';
import { unlessClosed } from '../browser/session.js';
import { detectSubmissionOutcome } from '../browser/blockers.js';
import { setStatus } from './runLog.js';
import { park, reviewKey } from './waiters.js';
import { whileWaitingOnHuman } from './slots.js';
import type { BrowserEdits } from './browserEdits.js';
import { markLeadApplied } from './leadSync.js';
import type { FieldPlanEntry } from './fieldPlan.js';
import type { FormField, ResolvedAnswer } from '@ja/shared';
import { markSubmitted } from './applicationStatus.js';

export type SubmissionOutcome = {
  outcome: 'SUBMITTED' | 'VALIDATION_ERROR' | 'UNKNOWN';
  detail: string;
};

export type ValidationResult = {
  status: 'SUBMITTED' | 'NEEDS_HUMAN' | 'FAILED';
  detail: string;
  handoff?: string;
};

/**
 * Handle validation errors during submission. When the form rejects a submission,
 * prompt the user to fix it and retry, or cancel.
 */
export async function handleValidationError(
  applicationId: string,
  page: Page,
  urlBefore: string,
  autopilot: boolean,
  edits: BrowserEdits,
  pressSubmit: () => Promise<void>,
  app: { profileId: string },
  fillable: FormField[],
  answers: Map<string, ResolvedAnswer>,
  companyKey: string,
): Promise<void> {
  // Only a definite validation rejection permits another attempt.
  const outcome = await detectSubmissionOutcome(page, urlBefore);
  if (outcome.outcome === 'SUBMITTED') {
    await markSubmitted(applicationId, outcome.detail, { fields: fillable, answers, companyKey });
    return;
  }
  if (outcome.outcome === 'UNKNOWN') {
    await setStatus(applicationId, 'NEEDS_HUMAN', outcome.detail, { handoff: 'UNCONFIRMED' });
    return;
  }
  await prisma.application.update({
    where: { id: applicationId, status: 'SUBMITTING' },
    data: { reconciliationRequired: false },
  });
  if (autopilot) {
    await setStatus(applicationId, 'NEEDS_HUMAN', `The form rejected the submission: ${outcome.detail}.`);
    return;
  }
  const retryPromise = park<{ approved: boolean; note?: string }>(reviewKey(applicationId));
  await setStatus(
    applicationId,
    'REVIEW',
    `The form rejected the submission: ${outcome.detail}. It is still open in the browser - fix it there and approve, or cancel.`,
  );
  const retry = await edits.during(
    whileWaitingOnHuman(applicationId, unlessClosed(page, retryPromise, 'while waiting for your review')),
  );
  if (!retry.approved) {
    await setStatus(applicationId, 'CANCELLED', retry.note ?? 'Cancelled after a validation error.');
    return;
  }

  await setStatus(applicationId, 'SUBMITTING', 'Submitting after fixing validation errors.');
  await pressSubmit();
  const second = await detectSubmissionOutcome(page, urlBefore);
  // Rejected again means nothing went through. No answer either way means it
  // may have - that is a person's call, never a FAILED to retry blind.
  const result = determineValidationResult(second);
  if (second.outcome === 'SUBMITTED') {
    await markSubmitted(applicationId, second.detail, { fields: fillable, answers, companyKey });
  } else {
    await updateApplicationAfterRetry(applicationId, result, second.detail);
    await emitRetryEvent(applicationId, result, second.detail);
  }
}

function determineValidationResult(outcome: SubmissionOutcome): ValidationResult {
  if (outcome.outcome === 'SUBMITTED') {
    return { status: 'SUBMITTED', detail: outcome.detail };
  }
  if (outcome.outcome === 'UNKNOWN') {
    return { status: 'NEEDS_HUMAN', detail: outcome.detail, handoff: 'UNCONFIRMED' };
  }
  return { status: 'FAILED', detail: outcome.detail };
}

async function updateApplicationAfterRetry(
  applicationId: string,
  result: ValidationResult,
  detail: string,
): Promise<void> {
  await prisma.application.update({
    where: { id: applicationId },
    data:
      result.status === 'SUBMITTED'
        ? { status: result.status, submittedAt: new Date(), confirmation: detail, blockedReason: null }
        : { status: result.status, blockedReason: detail, ...(result.status === 'FAILED' ? { reconciliationRequired: false } : {}) },
  });
}

async function emitRetryEvent(applicationId: string, result: ValidationResult, detail: string): Promise<void> {
  const message =
    result.status === 'SUBMITTED'
      ? 'Submitted.'
      : result.status === 'NEEDS_HUMAN'
        ? 'Submitted again, but no confirmation was visible. Check the browser before assuming it went through.'
        : `The form rejected it again: ${detail}`;

  await bus.emitEvent(applicationId, 'STATUS', message, {
    status: result.status,
    detail,
    ...(result.handoff ? { handoff: result.handoff } : {}),
  });
}
