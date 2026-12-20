import type { Page } from 'playwright';
import { fileHint, type PageOrFrame } from '../types.js';
import type { AtsAdapter, JobMeta, SubmitResult } from '../types.js';
import { extractFields } from '../../browser/extract.js';


const NEXT = '[data-automation-id="pageFooterNextButton"]';
const DECLINE_COOKIES = '[data-automation-id="legalNoticeDeclineButton"]';
const BEECATCHER = '[data-automation-id="beecatcher"]';
const HEADER = '[data-automation-id="header"]';
const AUTOFILL_WITH_RESUME = '[data-automation-id="autofillWithResume"]';
const APPLY_MANUALLY = '[data-automation-id="applyManually"]';
const CANDIDATE_HOME_PAGE = '[data-automation-id="CandidateHomePage"]';
const APPLY_FLOW_PAGE = '[data-automation-id="applyFlowPage"]';
const JOB_POSTING_HEADER = '[data-automation-id="jobPostingHeader"]';
const JOB_TITLE_HEADING = '[data-automation-id="jobTitleHeading"]';
const LOCATIONS = '[data-automation-id="locations"]';
const JOB_POSTING_DESCRIPTION = '[data-automation-id="jobPostingDescription"]';
const SETTLE_MS = 30_000;
const RELOAD_TIMEOUT_MS = 45_000;

/**
 * `<posting>/apply` and its steps: "apply" after the `/job/` part. A bare
 * `/apply/` is not enough, because eBay's career site is itself named "apply"
 * (`ebay.wd5.myworkdayjobs.com/apply/job/...`, October 2026): its postings
 * passed for the start page, so the run never went past the posting.
 */
const APPLY_PATH = /\/job\/.+\/apply(\/|$)/;

async function declineCookies(page: PageOrFrame): Promise<void> {
  const decline = page.locator(DECLINE_COOKIES).first();
  const isVisible = await decline.isVisible().catch(() => false);
  if (!isVisible) return;
  try {
    await decline.click();
  } catch (err) {
    // Log but don't fail - cookie banner is non-essential
    // Errors could be: element detached, page closed, navigation, etc.
    // In most cases this is fine to ignore
    if (err && typeof err === 'object' && 'message' in err) {
      // Silently ignore for now; could log in future if diagnostics are needed
    }
  }
}

/** Reloads tried on Workday's "Something went wrong" screen before giving up. */
const ERROR_RELOADS = 2;

/**
 * Workday's own error screen: an `<h1>` "Something went wrong" and "Please
 * refresh the page and then try again." in place of the step (Expedia,
 * October 2026). The step underneath is fine; a reload brings it back.
 */
function errorScreenShown(): boolean {
  const heading = Array.from(document.querySelectorAll('h1'));
  return heading.some(
    (h) => (h as HTMLElement).checkVisibility() && /^something went wrong\b/i.test((h.textContent ?? '').trim()),
  ) && /refresh the page/i.test(document.body?.innerText ?? '');
}

type SettleResult = 'READY' | 'ERROR_SCREEN' | 'TIMEOUT';

/**
 * Wait until the step has drawn and is not busy.
 *
 * Bounded: when the step never settles the wizard reads it anyway, and
 * reports what it finds, rather than hanging the run.
 *
 * @param allowReload - Whether to reload on error screens. Set to false after
 *   submit clicks to avoid duplicate submissions.
 * @throws Error if the error screen persists after ERROR_RELOADS attempts.
 */
async function settlePage(page: PageOrFrame, allowReload = true): Promise<SettleResult> {
  for (let reloads = 0; ; reloads++) {
    let result: SettleResult = 'READY';
    try {
      await settleOnce(page);
    } catch (err) {
      // Check if it's a Playwright timeout error
      if (err && typeof err === 'object' && 'name' in err && err.name === 'TimeoutError') {
        result = 'TIMEOUT';
      } else {
        // Re-throw non-timeout errors (navigation failures, page closed, etc.)
        throw err;
      }
    }

    // Check for error screen after settling attempt
    const hasErrorScreen = await page.evaluate(errorScreenShown).catch(() => false);
    if (hasErrorScreen) {
      result = 'ERROR_SCREEN';
    }

    if (reloads >= ERROR_RELOADS) {
      if (hasErrorScreen) {
        throw new Error('Workday error screen shown after multiple reload attempts');
      }
      return result;
    }

    if (!hasErrorScreen) return result;

    if (!allowReload) {
      throw new Error('Workday error screen shown, but reload not allowed (likely after submit)');
    }

    // Read as a step, the error screen has no controls and no button, and the
    // run ended there as a form with nothing on it.
    if ('reload' in page) {
      try {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: RELOAD_TIMEOUT_MS });
        // After reload, verify we're still on the intended application
        // and not redirected to login or Candidate Home
        const stillInFlow = await inApplyFlow(page);
        if (!stillInFlow) {
          throw new Error('After reload, page is no longer in apply flow (may have been redirected to login or Candidate Home)');
        }
      } catch (reloadErr) {
        // If reload fails, we can't continue - throw the error
        throw new Error(`Failed to reload page after Workday error: ${reloadErr}`);
      }
    } else {
      throw new Error('Cannot reload a frame; error screen shown in embedded context');
    }
  }
}

async function settleOnce(page: PageOrFrame): Promise<void> {
  await declineCookies(page);
  await page
    .waitForFunction(
      ({ next, beecatcher, header, autofillWithResume, applyManually }) => {
        const shown = (el: Element | null) => !!el && (el as HTMLElement).checkVisibility();
        // Workday's error screen (see errorScreenShown): nothing more will
        // draw, so stop waiting and let `settle` reload.
        const heading = Array.from(document.querySelectorAll('h1'));
        const isErrorScreen = heading.some(
          (h) => shown(h) && /^something went wrong\b/i.test((h.textContent ?? '').trim()),
        ) && /refresh the page/i.test(document.body?.innerText ?? '');
        if (isErrorScreen) return true;
        const button = document.querySelector<HTMLButtonElement>(next);
        // Saving, loading or uploading.
        if (button?.disabled) return false;
        // The outer apply container appears before the step inside it, so
        // its presence proves nothing. Wait for something to act on: a
        // control (an upload counts by its drop zone; the robots-only
        // honeypot does not count), the start page's choices, or the
        // footer button on a step with no controls (Review).
        const control = Array.from(
          document.querySelectorAll<HTMLElement>(
            `input:not([type="hidden"]):not(${beecatcher}), select, textarea, [role="combobox"], button[aria-haspopup="listbox"]`,
          ),
        )
          // The header's language picker is on every page.
          .filter((el) => !el.closest(header))
          .some((el) =>
            (el as HTMLInputElement).type === 'file' ? shown(el) || shown(el.parentElement) : shown(el),
          );
        const startPage = shown(document.querySelector(`${autofillWithResume}, ${applyManually}`));
        return control || startPage || shown(button);
      },
      { next: NEXT, beecatcher: BEECATCHER, header: HEADER, autofillWithResume: AUTOFILL_WITH_RESUME, applyManually: APPLY_MANUALLY },
      { timeout: SETTLE_MS, polling: 250 },
    );
  await declineCookies(page);
}

/** On the start page or a step of the apply wizard, not elsewhere on the site. */
async function inApplyFlow(page: PageOrFrame): Promise<boolean> {
  return page
    .evaluate(({ applyPath, candidateHomePage, applyFlowPage, autofillWithResume, applyManually, next }) => {
      const shown = (sel: string) => !!(document.querySelector(sel) as HTMLElement | null)?.checkVisibility();
      if (shown(candidateHomePage)) return false;
      // Verify URL matches apply pattern AND at least one control is present
      const urlMatches = new RegExp(applyPath).test(location.pathname);
      const hasApplyFlowPage = shown(applyFlowPage);
      const hasStartPage = shown(`${autofillWithResume}, ${applyManually}`);
      const hasNextButton = shown(next);
      // Require both URL evidence AND UI evidence to avoid false positives on error pages
      return (urlMatches || hasApplyFlowPage) && (hasStartPage || hasNextButton);
    }, { applyPath: APPLY_PATH.source, candidateHomePage: CANDIDATE_HOME_PAGE, applyFlowPage: APPLY_FLOW_PAGE, autofillWithResume: AUTOFILL_WITH_RESUME, applyManually: APPLY_MANUALLY, next: NEXT })
    .catch(() => false);
}

/** `<posting>/apply`, the start page, without going through the posting. */
function applyUrl(url: string): string {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  if (/\/job\//.test(u.pathname) && !APPLY_PATH.test(u.pathname)) {
    u.pathname = `${u.pathname.replace(/\/$/, '')}/apply`;
  }
  return u.toString();
}

export const workdayAdapter: AtsAdapter = {
  id: 'workday',

  matches(url) {
    try {
      const hostname = new URL(url).hostname.toLowerCase();
      return hostname.endsWith('.myworkdayjobs.com') || hostname.endsWith('.myworkdaysite.com');
    } catch {
      return false;
    }
  },

  async openApplicationForm(page, url) {
    await page.goto(applyUrl(url), { waitUntil: 'domcontentloaded', timeout: RELOAD_TIMEOUT_MS });
    await settlePage(page);
    // Return value ignored; ready state is sufficient for proceeding
  },

  async readJobMeta(scope): Promise<JobMeta> {
    return scope.evaluate(({ jobPostingHeader, jobTitleHeading, locations, jobPostingDescription }) => {
      const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
      const text = (sel: string) => clean(document.querySelector(sel)?.textContent);
      const headerTitle = text(jobPostingHeader);
      const headingTitle = text(jobTitleHeading);
      const locationText = text(locations);
      const descriptionText = text(jobPostingDescription).slice(0, 30000);
      return {
        title: headerTitle || headingTitle || '',
        company: '',
        location: locationText || undefined,
        // The apply pages do not carry the description; empty keeps the one
        // stored when the job was found.
        descriptionText,
      };
    }, { jobPostingHeader: JOB_POSTING_HEADER, jobTitleHeading: JOB_TITLE_HEADING, locations: LOCATIONS, jobPostingDescription: JOB_POSTING_DESCRIPTION });
  },

  async settle(scope) {
    await settlePage(scope, true);
    // Return value ignored; ready state is sufficient for proceeding
  },

  async afterWall(page, url) {
    await settlePage(page);
    if (await inApplyFlow(page)) return;
    await page.goto(applyUrl(url), { waitUntil: 'domcontentloaded', timeout: RELOAD_TIMEOUT_MS });
    await settlePage(page);
    // Return value ignored; ready state is sufficient for proceeding
    if (!(await inApplyFlow(page))) {
      throw new Error('Did not arrive at Workday apply flow after wall redirect');
    }
  },

  async extractForm(scope) {
    return extractFields(scope as Page, { harvestComboboxOptions: true });
  },

  fileInputs(fields) {
    const files = fields.filter((f) => f.kind === 'FILE');
    const resumeMatch = files.find((f) => /\bresume\b/i.test(fileHint(f)));
    const cvMatch = files.find((f) => /\bcv\b/i.test(fileHint(f)));
    const coverMatch = files.find((f) => /\bcover\b/i.test(fileHint(f)));
    // Use fallback only when there's exactly one input and it's not a cover letter
    const resume = resumeMatch || cvMatch || (files.length === 1 && !coverMatch ? files[0] : undefined);
    return {
      resume,
      coverLetter: coverMatch,
    };
  },

  async submit(page): Promise<SubmitResult> {
    await settlePage(page);
    const button = page.locator(NEXT).first();
    // Verify button is visible and enabled before proceeding
    const isVisible = await button.isVisible().catch(() => false);
    const isEnabled = await button.isEnabled().catch(() => false);
    if (!isVisible || !isEnabled) {
      return {
        outcome: 'REJECTED',
        detail: `Submit button is not ${isVisible ? 'visible' : 'enabled'}. Not on final Review step.`,
      };
    }
    const label = ((await button.textContent().catch(() => '')) ?? '').trim();
    if (!/submit/i.test(label)) {
      return {
        outcome: 'REJECTED',
        detail: `Not on Workday's Review step: the footer button says "${label || 'nothing'}", not Submit.`,
      };
    }
    await button.click();
    // Don't allow reload after submit to avoid duplicate submissions
    const settleResult = await settlePage(page, false);
    // Check for confirmation or error state
    const hasError = await page.evaluate(errorScreenShown).catch(() => false);
    if (hasError) {
      return {
        outcome: 'REJECTED',
        detail: 'Workday error screen shown after submit',
      };
    }
    // If settling timed out, the submission may have succeeded but we couldn't confirm
    // Return UNKNOWN to indicate ambiguous outcome - caller should not retry
    if (settleResult === 'TIMEOUT') {
      return { outcome: 'UNKNOWN', detail: 'Submit clicked, but page did not settle within timeout. Submission may have succeeded.' };
    }
    // Workday shows a confirmation screen; we return UNKNOWN since the actual
    // confirmation is detected by the caller's detectSubmissionOutcome.
    return { outcome: 'UNKNOWN', detail: 'Submit clicked, awaiting confirmation' };
  },

  alwaysReview: true,

  notes: [
    'Needs a Workday account per company; the saved email and password are used to sign in.',
    'Takes "Autofill with Resume", so Workday parses your resume into the experience step.',
    'Cookie notice is declined (necessary cookies only).',
    'Search-prompt dropdowns ("How did you hear about us?") are searched and picked, not typed into.',
    'Button dropdowns (Phone Device Type, State) are picked from their own menu, searching inside it when it lists only after typing.',
    'After signing in, goes back to the application if Workday lands on Candidate Home.',
  ],
};
