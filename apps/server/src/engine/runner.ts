import type { Page } from 'playwright';
import { normalizeLabel } from '@ja/shared';
import { prisma } from '../lib/db.js';
import { config } from '../lib/config.js';
import { bus } from '../lib/events.js';
import {
  closeLeftOpen,
  getContextSync,
  leaveOpen,
  newPage,
  PageClosedError,
  screenshot,
} from '../browser/session.js';
import { NeedsHumanError } from '../browser/openForm.js';
import { findEmbeddedAts } from '../ats/embedded.js';
import { resolveKnownAts } from '../ats/resolve.js';
import { adapterFor } from '../ats/registry.js';
import { isLinkedInJob, resolveApplyUrl } from '../linkedin/jobs.js';
import { handleOpenFailure, pauseForHuman, SetAsideError } from './humanGate.js';
import { artifact, setStatus } from './runLog.js';
import { walkApplication } from './wizard.js';
import { SubmissionPersistenceError } from './applicationStatus.js';
import { finishApplication } from './submission.js';
import { abandon, release, questionsKey, reviewKey, blockerKey } from './waiters.js';
import { watchLeftOpenTab } from './manualSubmit.js';
import { BrowserEdits } from './browserEdits.js';
import { PostingGoneError, postingGone, removeDeadPosting } from './deadPosting.js';
import { isEmergencyKillSwitchActive } from './killSwitch.js';
import { validateApplicationBudget } from './validation/index.js';
import { logger } from '../lib/logger.js';

export { SubmissionBudgetError } from './submissionBudget.js';

/**
 * Drive one application end to end.
 *
 * Four stages, and the whole point of this file is that they read in order:
 *
 *   1. reach the form            - which can itself hit a sign-in wall
 *   2. read the posting
 *   3. walk the application      - see wizard.ts, the bulk of the work
 *   4. review and submit         - see submission.ts, the irreversible part
 *
 * The run parks rather than exits at every point where it needs a person: a
 * question it refuses to guess at, a wall only a human can clear, and the
 * go-ahead to submit. All of them are resolved from the API while the browser
 * stays open on the half-filled form, which is what makes the
 * popup-and-remember flow work at all.
 */
export async function runApplication(applicationId: string, abortSignal?: AbortSignal): Promise<void> {
  const startedAt = Date.now();
  const app = await prisma.application.findUniqueOrThrow({
    where: { id: applicationId },
    include: { job: true, profile: { include: { facts: true, resumes: true } }, tailoredResume: true },
  });

  logger.info(
    { applicationId, status: app.status, url: app.job.url, company: app.job.company, title: app.job.title, requiresReview: app.requiresReview, dryRun: app.dryRun },
    '[runner] Application run starting',
  );

  if (app.status !== 'QUEUED' || app.reconciliationRequired || app.submittedAt) {
    logger.info(
      { applicationId, status: app.status, reconciliationRequired: app.reconciliationRequired, submittedAt: app.submittedAt },
      '[runner] Run skipped: application is no longer in a runnable state',
    );
    return;
  }

  // Check if aborted before starting
  if (abortSignal?.aborted) {
    logger.warn({ applicationId }, '[runner] Run aborted before starting (timeout)');
    throw new Error('Application run aborted due to timeout');
  }

  // Re-check kill switch at submit time to catch mid-queue activations
  if (await isEmergencyKillSwitchActive()) {
    logger.warn({ applicationId }, '[runner] Emergency kill switch is active - blocking run');
    await prisma.application.update({
      where: { id: applicationId },
      data: { status: 'FAILED', blockedReason: 'Emergency kill switch is active - all applications are blocked' },
    });
    return;
  }

  // Re-check application budget at submit time to catch mid-queue exhaustion
  const budgetCheck = await validateApplicationBudget(app.profileId);
  if (!budgetCheck.passed) {
    logger.warn({ applicationId, reason: budgetCheck.reason }, '[runner] Application budget exhausted - blocking run');
    await prisma.application.update({
      where: { id: applicationId },
      data: { status: 'FAILED', blockedReason: budgetCheck.reason },
    });
    return;
  }

  let adapter = adapterFor(app.job.url);
  let formUrl = app.job.url;
  let page: Page | null = null;
  let closePage = false;
  let edits: BrowserEdits | null = null;

  // Set up abort handler to close page on timeout
  const abortHandler = () => {
    closePage = true;
    void page?.close().catch(() => {});
  };
  abortSignal?.addEventListener('abort', abortHandler);

  // Claim before the error handler: losing a concurrent claim is not a run failure.
  const claimed = await prisma.application.updateMany({
    where: { id: applicationId, status: 'QUEUED', reconciliationRequired: false },
    data: { status: 'PREPARING', blockedReason: `Using the ${adapter.id} adapter.` },
  });
  if (!claimed.count) {
    logger.info({ applicationId }, '[runner] Run skipped: another process already claimed this application');
    return;
  }
  logger.info({ applicationId, adapter: adapter.id, url: formUrl }, '[runner] Claimed application; entering PREPARING');
  try {
    for (const note of adapter.notes) {
      await bus.emitEvent(applicationId, 'LOG', `${adapter.id}: ${note}`);
    }

    await closeLeftOpen(applicationId);
    page = await newPage(app.profileId);
    logger.debug({ applicationId, profileId: app.profileId }, '[runner] Opened a browser page');

    // ---- 1. Reach the form --------------------------------------------------
    // A LinkedIn posting that is not Easy Apply hands off to the company's own
    // form - a Greenhouse board, a Google Form - in a new tab. Follow it there
    // and pick the adapter for where it lands. Otherwise it is Easy Apply, and
    // the linkedin adapter drives LinkedIn's own modal.
    if (isLinkedInJob(app.job.url)) {
      logger.info({ applicationId, url: app.job.url }, '[runner] LinkedIn posting detected; resolving offsite apply URL');
      const offsite = await resolveApplyUrl(page, app.job.url).catch(() => null);
      if (offsite) {
        formUrl = offsite;
        adapter = adapterFor(offsite);
        logger.info({ applicationId, formUrl, adapter: adapter.id }, '[runner] Following LinkedIn hand-off to company site');
        await bus.emitEvent(
          applicationId,
          'LOG',
          `LinkedIn's Apply opens ${new URL(offsite).hostname} in a new tab; following it with the ${adapter.id} adapter.`,
        );
      } else {
        logger.info({ applicationId }, '[runner] No offsite hand-off; using LinkedIn Easy Apply');
        await bus.emitEvent(applicationId, 'LOG', 'No company-site hand-off on this LinkedIn posting; applying with Easy Apply.');
      }
    }
    // A careers page on the company's own domain is often a known ATS in an
    // iframe. Drive that ATS directly rather than the page around it.
    if (adapter.id === 'generic') {
      logger.debug({ applicationId, formUrl }, '[runner] Generic adapter; probing for a known ATS');
      const known = await resolveKnownAts(formUrl, app.profileId);
      if (known) {
        adapter = known.adapter;
        formUrl = known.url;
        logger.info({ applicationId, formUrl, adapter: adapter.id }, '[runner] Resolved a known ATS behind the careers page');
        await bus.emitEvent(
          applicationId,
          'LOG',
          `This posting is a ${adapter.id} application; opening its form directly.`,
        );
      }
    }
    if (adapter.id === 'generic') {
      logger.debug({ applicationId, formUrl }, '[runner] Still generic; probing for an embedded ATS');
      const embedded = await findEmbeddedAts(page, formUrl);
      if (embedded) {
        adapter = embedded.adapter;
        formUrl = embedded.url;
        logger.info({ applicationId, formUrl, adapter: adapter.id }, '[runner] Found an embedded ATS form');
        await bus.emitEvent(
          applicationId,
          'LOG',
          `The application is a ${adapter.id} form embedded in this page; opening it directly.`,
        );
      }
    }
    logger.info({ applicationId, adapter: adapter.id, formUrl }, '[runner] Opening the application form');
    if (!(await openForm(applicationId, page, adapter, formUrl))) {
      logger.info({ applicationId, adapter: adapter.id }, '[runner] Form could not be opened; the run is over');
      return;
    }
    await artifact(applicationId, 'screenshot', 'form-opened', await screenshot(page, applicationId, 'form-opened'));
    logger.info({ applicationId, adapter: adapter.id }, '[runner] Application form is open');

    // ---- 2. Read the posting ------------------------------------------------
    const meta = await adapter.readJobMeta(page);
    await prisma.job.update({
      where: { id: app.jobId },
      data: {
        company: meta.company || app.job.company,
        title: meta.title || app.job.title,
        location: meta.location ?? app.job.location,
        descriptionText: meta.descriptionText || app.job.descriptionText,
        ats: adapter.id,
      },
    });
    logger.info(
      { applicationId, title: meta.title, company: meta.company, location: meta.location, descriptionChars: meta.descriptionText?.length ?? 0 },
      '[runner] Read the posting',
    );
    await bus.emitEvent(applicationId, 'LOG', `Read the posting: ${meta.title} at ${meta.company}.`);

    // ---- 3. Walk it ---------------------------------------------------------
    edits = new BrowserEdits({
      applicationId, page, profileId: app.profileId, companyKey: normalizeLabel(meta.company),
    });
    logger.info({ applicationId, companyKey: normalizeLabel(meta.company) }, '[runner] Starting the wizard walk');
    const walk = await walkApplication({ applicationId, page, adapter, app, meta, formUrl, edits });
    if (walk.kind === 'ABANDONED') {
      logger.info({ applicationId }, '[runner] Wizard walk abandoned by the user');
      return;
    }
    logger.info(
      { applicationId, fields: walk.fields.length, answers: walk.answers.size, hasSubmitControl: !!walk.submitControl, durationMs: Date.now() - startedAt },
      '[runner] Wizard walk reached the end of the form',
    );

    // ---- 4. Review, then submit ---------------------------------------------
    logger.info({ applicationId, requiresReview: app.requiresReview }, '[runner] Entering review/submit stage');
    await finishApplication({
      applicationId,
      page,
      adapter,
      app,
      plan: walk.plan,
      answers: walk.answers,
      fields: walk.fields,
      submitControl: walk.submitControl,
      companyKey: walk.companyKey,
      edits,
    });
    logger.info({ applicationId, durationMs: Date.now() - startedAt }, '[runner] Application run finished');
  } catch (err) {
    if (err instanceof SetAsideError) {
      // Already recorded where it stopped and why; this is not a failure.
      logger.info({ applicationId, keepPage: err.keepPage, reason: err.message }, '[runner] Run set aside (not a failure)');
      await bus.emitEvent(applicationId, 'LOG', err.message);
      closePage = !err.keepPage;
      return;
    }
    const current = await prisma.application.findUniqueOrThrow({ where: { id: applicationId } });
    if (current.status === 'SUBMITTED') {
      logger.info({ applicationId }, '[runner] Error after submission was recorded; nothing to do');
      return;
    }
    if (current.reconciliationRequired || current.status === 'SUBMITTING' || err instanceof SubmissionPersistenceError) {
      logger.warn(
        { applicationId, status: current.status, reconciliationRequired: current.reconciliationRequired, error: (err as Error).message },
        '[runner] Outcome uncertain; marking for reconciliation and NEEDS_HUMAN',
      );
      await prisma.application.updateMany({ where: { id: applicationId, status: { not: 'SUBMITTED' } }, data: { reconciliationRequired: true } });
      await setStatus(applicationId, 'NEEDS_HUMAN',
        'Submit may have gone through. Check the employer site and record the outcome before retrying.',
        { handoff: 'UNCONFIRMED' });
      return;
    }
    // A failure on a posting that has since closed is not worth keeping.
    if (err instanceof PostingGoneError || (await postingGone(page, app.job.url).catch(() => false))) {
      logger.info({ applicationId, url: app.job.url }, '[runner] Posting is gone; removing it');
      await removeDeadPosting(applicationId);
      closePage = true;
      return;
    }
    const message = explainFailure(err, page);
    logger.error({ applicationId, error: (err as Error).message, explained: message, durationMs: Date.now() - startedAt }, '[runner] Application run failed');
    await prisma.application.update({
      where: { id: applicationId, reconciliationRequired: false },
      data: { status: 'FAILED', blockedReason: message, attempts: { increment: 1 } },
    });
    await bus.emitEvent(applicationId, 'ERROR', message, { stack: (err as Error).stack });
    if (page && !page.isClosed()) {
      await artifact(applicationId, 'screenshot', 'failure', await screenshot(page, applicationId, 'failure')).catch(() => {});
    }
  } finally {
    abandon(questionsKey(applicationId));
    abandon(reviewKey(applicationId));
    abandon(blockerKey(applicationId));
    // The page is left open on purpose while a human may still be looking at
    // it; closing here would destroy the evidence and any captcha token.
    if (page && !page.isClosed() && !config.headless && !closePage) {
      logger.info({ applicationId }, '[runner] Leaving the browser tab open for the user');
      leaveOpen(applicationId, page);
      // Submit it yourself there and the app notices.
      watchLeftOpenTab(applicationId, page);
      // And anything you change there is still saved as your answer.
      edits?.watchUntilClosed();
      await bus.emitEvent(applicationId, 'LOG', 'Leaving the browser tab open for you.');
    } else {
      logger.debug({ applicationId, hadPage: !!page, closePage }, '[runner] Closing the browser page');
      await page?.close().catch(() => {});
    }
  }
}

/**
 * Get from a job URL to something fillable.
 *
 * Opening can itself hit a wall - a sign-in page, a challenge - and that is
 * recoverable rather than terminal: the human deals with it in the browser
 * that is already open and the run tries again from there. Three attempts,
 * because a wall that survives two clearances is not a wall.
 *
 * Returns false when the run is over, having already said why.
 */
async function openForm(
  applicationId: string,
  page: Page,
  adapter: ReturnType<typeof adapterFor>,
  url: string,
): Promise<boolean> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      logger.debug({ applicationId, attempt, adapter: adapter.id, url }, '[runner] Opening application form');
      await adapter.openApplicationForm(page, url);
      logger.info({ applicationId, attempt, adapter: adapter.id }, '[runner] Application form opened');
      return true;
    } catch (err) {
      logger.warn(
        { applicationId, attempt, adapter: adapter.id, error: (err as Error).message },
        '[runner] Could not open the application form',
      );
      // Screenshot first, so there is something to look at either way.
      await artifact(
        applicationId,
        'screenshot',
        `could-not-open-${attempt}`,
        await screenshot(page, applicationId, `could-not-open-${attempt}`),
      ).catch(() => {});

      if (err instanceof NeedsHumanError && attempt < 3) {
        logger.info({ applicationId, attempt, kind: err.kind }, '[runner] Waiting for a human to clear the wall');
        const carryOn = await pauseForHuman(applicationId, page, {
          kind: err.kind,
          detail: err.message,
          humanCanClear: true,
        });
        if (!carryOn) {
          logger.info({ applicationId }, '[runner] User declined to clear the wall');
          return false;
        }
        logger.info({ applicationId, attempt }, '[runner] Wall cleared; retrying form open');
        continue;
      }
      await handleOpenFailure(applicationId, page, err);
      logger.info({ applicationId, attempt }, '[runner] Opening failed permanently; run handed off');
      return false;
    }
  }
  logger.warn({ applicationId }, '[runner] Gave up opening the form after retries');
  return false;
}

export function submitAnswers(
  applicationId: string,
  replies: Array<{ fieldId: string; value: string | string[]; remember: boolean }>,
): boolean {
  return release(questionsKey(applicationId), replies);
}

/**
 * "I have signed in / solved it — keep going."
 *
 * Releases a run parked at a wall. Returns false when nothing was waiting,
 * which the API turns into a 409 rather than pretending it worked.
 */
export function continueRun(applicationId: string, carryOn: boolean, note?: string): boolean {
  return release(blockerKey(applicationId), { carryOn, note });
}

export function decideReview(applicationId: string, approved: boolean, note?: string): boolean {
  return release(reviewKey(applicationId), { approved, note });
}

/**
 * Playwright's "Target page, context or browser has been closed" names none of
 * the three, and it is by far the most common way a run dies in development:
 * saving any file under apps/server makes `tsx watch` restart the API, which
 * takes Chromium down with it mid-application.
 */
function explainFailure(err: unknown, page: Page | null): string {
  const message = (err as Error).message;
  if (err instanceof PageClosedError || !page?.isClosed()) return message;
  if (!getContextSync()) {
    return (
      'The browser shut down in the middle of this run. Most often that is the API server ' +
      'restarting - `pnpm dev` restarts it whenever a file under apps/server is saved - or the ' +
      'Chromium window being quit. Start the application again.'
    );
  }
  return new PageClosedError('during the run').message;
}
