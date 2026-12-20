import type { Page } from 'playwright';
import type { FormField, ResolvedAnswer } from '@ja/shared';
import { config } from '../lib/config.js';
import { bus } from '../lib/events.js';
import { unlessClosed, screenshot } from '../browser/session.js';
import { detectBlockers, detectSubmissionOutcome } from '../browser/blockers.js';
import type { AdvanceControl } from '../browser/steps.js';
import type { AtsAdapter } from '../ats/types.js';
import { abandon, park, reviewKey } from './waiters.js';
import { setStatus, artifact } from './runLog.js';
import { whileWaitingOnHuman } from './slots.js';
import type { FieldPlanEntry } from './fieldPlan.js';
import { recordManualSubmit, watchForManualSubmit } from './manualSubmit.js';
import type { BrowserEdits } from './browserEdits.js';
import { writeOutboxEvent } from './outbox.js';
import { bestEffort } from '../lib/errorHandler.js';
import { SubmissionBudgetError, enforceSubmitBudget, withSubmitLock, recentSubmits } from './submissionBudget.js';
import { persistLearnedAnswers } from './answerPersister.js';
import { captchaOnScreen, getVisibleCaptcha, findCaptcha } from './captchaHandler.js';
import { handleValidationError } from './submissionValidator.js';
import { captureFilledForm, captureAfterSubmit } from './submissionArtifacts.js';
import { setAside, markSubmitted, markNeedsHuman, getJobIdForApplication } from './applicationStatus.js';
import { markLeadApplied } from './leadSync.js';
import { assertWorker } from '../automation/workerLease.js';
import { prisma } from '../lib/db.js';
import { logger } from '../lib/logger.js';

/**
 * The last few feet, which are the ones that matter.
 *
 * Everything up to here is reversible. This is not, so two rules hold
 * throughout: nothing is submitted without the human's go-ahead when review is
 * on (autopilot is review switched off for that application), and nothing is *recorded* as submitted without a confirmation actually
 * visible on the page. An application that may or may not have gone through is
 * reported as needing a human, never as done.
 */
export { SubmissionBudgetError };

/**
 * Saved answers this plan was filled from whose bank row has changed (or
 * been deleted) since the fill. Plan entries carry savedAnswerUpdatedAt
 * from the resolver; without a stamp the fill predates the guard and
 * cannot be proven stale, so it is left alone.
 *
 * This closes the window answerImpact cannot see: a worker resolves a
 * step into memory before checkpointing its field plan, so an edit
 * landing in between leaves no DB trace - but the plan entry written at
 * fill time still stamps the version it read. Updating Postgres alone
 * cannot fix a browser already holding the old value, which is why this
 * runs at the submit boundary, where the click has not happened yet.
 */
async function staleSavedAnswers(plan: FieldPlanEntry[], profileId: string): Promise<string[]> {
  const stamped = plan.filter((p) => p.savedAnswerId && p.savedAnswerUpdatedAt);
  if (!stamped.length) return [];
  const ids = [...new Set(stamped.map((p) => p.savedAnswerId!))];
  const rows = await prisma.answer.findMany({
    where: { id: { in: ids }, profileId },
    select: { id: true, updatedAt: true },
  });
  const byId = new Map(rows.map((r) => [r.id, r.updatedAt.toISOString()]));
  return stamped
    .filter((p) => byId.get(p.savedAnswerId!) !== p.savedAnswerUpdatedAt)
    .map((p) => p.label);
}

export async function finishApplication(args: {
  applicationId: string;
  page: Page;
  adapter: AtsAdapter;
  app: { requiresReview: boolean; profileId: string };
  plan: FieldPlanEntry[];
  answers: Map<string, ResolvedAnswer>;
  fields: FormField[];
  submitControl: AdvanceControl | null;
  companyKey: string;
  edits: BrowserEdits;
}): Promise<void> {
  const { applicationId, page, adapter, app, plan, answers, fields, submitControl, companyKey, edits } =
    args;

  const fillable = fields.filter((f) => f.kind !== 'FILE');
  logger.info(
    { applicationId, adapter: adapter.id, requiresReview: app.requiresReview, fields: fields.length, fillable: fillable.length, plan: plan.length, answers: answers.size, hasSubmitControl: !!submitControl },
    '[submission] Review/submit stage starting',
  );
  await captureFilledForm(applicationId, page);

  // ---- Blockers, second look ---------------------------------------------
  const blockers = await detectBlockers(page);
  const captcha = findCaptcha(blockers);
  const challenge = getVisibleCaptcha(blockers);
  logger.info(
    { applicationId, blockers: blockers.map((b) => b.kind), captchaOnPage: !!captcha, visibleChallenge: challenge?.detail ?? null },
    '[submission] Second blocker look at the final page',
  );

  // ---- Review gate ---------------------------------------------------------
  //
  // Autopilot (review off for this application) skips the go-ahead, but not
  // the things only a person can do: a captcha, a field that would not fill,
  // or a final step nobody has mapped that the walk found no button for.
  // Those are set aside so the queue moves on instead of waiting.
  //
  // For speed: only stop for critical issues (CAPTCHA, login wall, required fields).
  // Submit with blank optional fields instead of parking for review.
  const autopilot = !app.requiresReview;
  const unmappedEnd = (adapter.id === 'generic' || !!adapter.alwaysReview) && !(autopilot && submitControl);
  // Only treat as needing human intervention if: CAPTCHA, unmapped end (no submit button),
  // or REQUIRED fields that failed to fill. Optional field errors are ignored in autopilot.
  const hasRequiredErrors = plan.some((p) => p.error && p.required);
  const needsHands = !!challenge || unmappedEnd || hasRequiredErrors;
  logger.info(
    { applicationId, autopilot, unmappedEnd, hasRequiredErrors, challenge: challenge?.detail ?? null, needsHands },
    '[submission] Review gate evaluated',
  );

  if (autopilot && needsHands) {
    const reason = challenge
      ? `${challenge.detail} The form is filled and open in the browser.`
      : unmappedEnd
        ? 'Could not find the final submit button on this site. The form is filled and open in the browser.'
        : 'Required fields would not fill. The form is open in the browser.';
    logger.warn({ applicationId, reason }, '[submission] Autopilot set the application aside for a human');
    await setAside(applicationId, reason);
    return;
  }
  if (autopilot && challenge) {
    logger.warn({ applicationId, challenge: challenge.detail }, '[submission] Captcha present in autopilot; submitting anyway');
    await bus.emitEvent(applicationId, 'LOG', `${challenge.detail} Submitting anyway; if it challenges, this is set aside for you.`);
  }
  // Log optional field errors but don't stop submission in autopilot mode
  if (autopilot && plan.some((p) => p.error && !p.required)) {
    const optionalErrors = plan.filter((p) => p.error && !p.required).map((p) => p.label || p.fieldId);
    logger.info({ applicationId, optionalErrors }, '[submission] Optional fields not filled; submitting anyway');
    await bus.emitEvent(applicationId, 'LOG', `Optional fields not filled: ${optionalErrors.join(', ')}. Submitting anyway.`);
  }

  if (!autopilot) {
    const reason = challenge
      ? `${challenge.detail} The form is filled and waiting; solve the challenge in the browser, then approve here.`
      : adapter.id === 'generic'
        ? 'Unrecognised site, so this always goes through review.'
        : adapter.alwaysReview
          ? `The ${adapter.id} final step has not been mapped yet, so this always goes through review.`
        : 'Filled and ready. Check it over, then approve.';
    // Register the waiter BEFORE announcing the status. Anything watching the
    // run - the UI, the CLI, a test - can observe REVIEW and answer within
    // microseconds, and if the parked promise does not exist yet that reply
    // is dropped and the run waits forever.
    logger.info({ applicationId, reason }, '[submission] Parking for review');
    const decisionPromise = park<{ approved: boolean; note?: string }>(reviewKey(applicationId));
    await setStatus(applicationId, 'REVIEW', reason, { blockers, plan });
    // Pressing the site's own submit button is a go-ahead too.
    const stopWatching = new AbortController();
    // Anything you change in the browser while reviewing is taken as your answer.
    const decision = await edits.during(whileWaitingOnHuman(
      applicationId,
      unlessClosed(
        page,
        Promise.race([
          decisionPromise,
          watchForManualSubmit(page, stopWatching.signal).then((detail) => ({ approved: true, manual: detail })),
        ]),
        'while waiting for your review',
      ),
    )).finally(() => stopWatching.abort());
    if ('manual' in decision) {
      logger.info({ applicationId, detail: decision.manual }, '[submission] User submitted manually in the browser');
      // The site already has the form; nothing can be un-sent. Record the
      // divergence so the audit trail does not claim the bank value went in.
      const staleManual = await staleSavedAnswers(plan, app.profileId);
      if (staleManual.length) {
        await bus.emitEvent(
          applicationId,
          'WARNING',
          `A saved answer changed while this form was being filled (${[...new Set(staleManual)].join(', ')}), so the manually submitted form holds the earlier value, not the current answer bank one.`,
        );
      }
      abandon(reviewKey(applicationId));
      await recordManualSubmit(applicationId, page, decision.manual, { fields: fillable, answers, companyKey });
      return;
    }
    if (!decision.approved) {
      logger.info({ applicationId, note: decision.note }, '[submission] User cancelled at review');
      await setStatus(applicationId, 'CANCELLED', decision.note ?? 'You cancelled this application.');
      return;
    }
    logger.info({ applicationId }, '[submission] User approved submission');
  }

  // ---- Freshness guard ------------------------------------------------------
  //
  // A saved answer may have been edited between resolving this form and
  // now (see staleSavedAnswers). The browser still holds the value it was
  // filled with, so submitting would send the old answer under the user's
  // name after they deliberately changed it. Hand over instead: the form
  // stays open with the old value visible for the human to fix.
  const stale = await staleSavedAnswers(plan, app.profileId);
  if (stale.length) {
    const labels = [...new Set(stale)].join(', ');
    const reason = `A saved answer changed while this form was being filled (${labels}), and the form still holds the old value. Nothing was submitted - check the form, fix that field, then resubmit.`;
    logger.warn({ applicationId, stale }, '[submission] Saved answer changed during fill; refusing to submit the stale value');
    await setStatus(applicationId, 'NEEDS_HUMAN', reason, { plan, handoff: 'STALE_SAVED_ANSWER' });
    if (!config.headless) {
      await bestEffort(
        () => page.bringToFront(),
        { operation: 'bringToFront', entityId: applicationId },
      );
    }
    return;
  }

  // ---- Submit ---------------------------------------------------------------
  //
  // The walk usually ends holding the actual final button, which is more
  // reliable than the adapter's generic selector - on a wizard, "the submit
  // button" and "the button that ends the application" are only the same
  // thing on the last screen.
  const pressSubmit = async () => {
    if (submitControl) {
      logger.info({ applicationId, selector: submitControl.selector, label: submitControl.label }, '[submission] Clicking the final submit control found by the walk');
      await page.click(submitControl.selector);
      return;
    }
    logger.info({ applicationId, adapter: adapter.id }, '[submission] Clicking the adapter submit control');
    await adapter.submit(page);
  };

  // Checking the cap and claiming a place under it happen as one step, or two
  // parallel runs could both see 9/10 and both submit. Autopilot waits for
  // room outside the lock, so it never holds up anyone else's submit.
  for (;;) {
    logger.debug({ applicationId, autopilot }, '[submission] Checking the hourly submit budget');
    await enforceSubmitBudget(autopilot ? applicationId : null);
    const claimed = await withSubmitLock(async () => {
      const recent = await recentSubmits();
      if (recent >= config.maxSubmitsPerHour) {
        logger.warn({ applicationId, recent, maxPerHour: config.maxSubmitsPerHour }, '[submission] Hourly submit cap reached inside the lock');
        if (autopilot) return false;
        await enforceSubmitBudget(null);
      }
      logger.info({ applicationId, recent, maxPerHour: config.maxSubmitsPerHour }, '[submission] Submit slot claimed under the cap');
      await setStatus(
        applicationId,
        'SUBMITTING',
        submitControl ? `Submitting ("${submitControl.label}").` : 'Submitting.',
      );
      return true;
    });
    if (claimed) break;
    logger.info({ applicationId }, '[submission] No submit room; waiting before retrying');
  }
  await edits.capture();
  const urlBefore = page.url();
  // Check lease immediately before submit to prevent race where lease expires
  // during a long pause (e.g., laptop sleep, GC pause) and another worker takes over.
  await assertWorker();
  logger.info({ applicationId, urlBefore }, '[submission] Pressing submit');
  await pressSubmit();
  let outcome = await detectSubmissionOutcome(page, urlBefore);
  logger.info({ applicationId, outcome: outcome.outcome, detail: outcome.detail, urlAfter: page.url() }, '[submission] Submission outcome detected');

  // The armed captcha challenged. Nothing was sent: the click is held until it
  // is solved, and solving it usually submits the form by itself.
  if (outcome.outcome !== 'SUBMITTED' && (await captchaOnScreen(page))) {
    const detail = 'A captcha challenge appeared when submitting, so nothing has been sent yet.';
    logger.warn({ applicationId, autopilot }, '[submission] Captcha challenged the submit click');
    if (autopilot) {
      await setAside(
        applicationId,
        `${detail} Solve it in the open browser tab (it usually submits by itself), then mark it as submitted here.`,
      );
      return;
    }
    await setStatus(
      applicationId,
      'NEEDS_HUMAN',
      `${detail} Solve it in the browser window; this carries on by itself once the site confirms.`,
      { handoff: 'CAPTCHA_ON_SUBMIT' },
    );
    if (!config.headless) {
      await bestEffort(
        () => page.bringToFront(),
        { operation: 'bringToFront', entityId: applicationId },
      );
    }
    process.stdout.write(`\x07[needs you] CAPTCHA on submit\n`);
    logger.info({ applicationId }, '[submission] Waiting for the captcha to be solved');
    outcome = await whileWaitingOnHuman(
      applicationId,
      unlessClosed(page, detectSubmissionOutcome(page, urlBefore, 10 * 60_000), 'while waiting for the captcha'),
    );
    logger.info({ applicationId, outcome: outcome.outcome, detail: outcome.detail }, '[submission] Post-captcha outcome detected');
  }

  if (outcome.outcome === 'SUBMITTED') {
    logger.info({ applicationId, detail: outcome.detail }, '[submission] Submission confirmed; recording it');
    await markSubmitted(applicationId, outcome.detail, { fields: fillable, answers, companyKey });
    await captureAfterSubmit(applicationId, page);
    return;
  }

  if (outcome.outcome === 'VALIDATION_ERROR') {
    logger.warn({ applicationId, detail: outcome.detail }, '[submission] Site rejected the form; handling validation errors');
    await handleValidationError(
      applicationId,
      page,
      urlBefore,
      autopilot,
      edits,
      pressSubmit,
      app,
      fillable,
      answers,
      companyKey,
    );
    return;
  }

  // Ambiguous. Never claim success we cannot see.
  logger.warn({ applicationId, outcome: outcome.outcome, detail: outcome.detail }, '[submission] Ambiguous outcome; marking NEEDS_HUMAN');
  await markNeedsHuman(applicationId, outcome.detail, 'UNCONFIRMED');
}


