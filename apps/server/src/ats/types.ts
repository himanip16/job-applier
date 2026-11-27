import type { Page, Frame } from 'playwright';
import type { FormField } from '@ja/shared';

export interface JobMeta {
  company: string;
  title: string;
  location?: string;
  descriptionText: string;
}

/**
 * Common scope type for all adapter methods. Playwright's locator API is
 * shared between Page and Frame, so this unifies the interface for both
 * top-level and embedded forms.
 */
export type PageOrFrame = Page | Frame;

export interface AtsAdapter {
  /** Stable identifier stored on the Job row. */
  id: string;
  /** Cheap URL test, run before any network access. */
  matches(url: string): boolean;
  /**
   * Confirm the adapter's application form is actually present on the page.
   * Called after navigation to distinguish "matched but not ready" from a
   * real form. Optional; without it, a generic field presence check is used.
   */
  detectForm?(scope: PageOrFrame): Promise<boolean>;
  /**
   * Navigate to the page that actually contains the application form.
   * Lever splits posting and form across two URLs; Greenhouse does not.
   */
  openApplicationForm(page: Page, url: string): Promise<void>;
  /** Read title/company/JD text for the cover letter. */
  readJobMeta(scope: PageOrFrame): Promise<JobMeta>;
  /**
   * Wait until the current step has finished drawing, before anything reads
   * it. For client-rendered wizards (Workday) whose steps load after the URL
   * changes. Optional; must be bounded.
   */
  settle?(scope: PageOrFrame): Promise<void>;
  /** Describe every control on the form. */
  extractForm(scope: PageOrFrame): Promise<FormField[]>;
  /** Point at the resume and (optional) cover-letter file inputs. */
  fileInputs(fields: FormField[]): { resume?: FormField; coverLetter?: FormField };
  /**
   * Run after a step is filled, before its Next or Submit is looked for. For
   * forms that need something pressed inside the step first, such as
   * SmartRecruiters' per-entry Save. Optional.
   */
  beforeAdvance?(scope: PageOrFrame): Promise<void>;
  /**
   * Run after a sign-in or other wall is cleared, with the form's URL. For
   * sites that land somewhere else afterwards, such as Workday's Candidate
   * Home, and must be steered back to the form. Optional; must be bounded.
   */
  afterWall?(page: Page, formUrl: string): Promise<void>;
  /**
   * Is this the application's last step? Asked only when the step's button
   * reads like a final submit. For sites whose earlier steps say "Submit" too,
   * such as Apple's "Add Resume". Optional; without it, "Submit" ends the walk.
   */
  isFinalStep?(scope: PageOrFrame): Promise<boolean>;
  /**
   * Click the real submit control and report the outcome.
   * Returning a result prevents recording false successes when captchas,
   * validation errors, or silent failures intervene.
   */
  submit(scope: PageOrFrame): Promise<SubmitResult>;
  /** Optional custom file attachment logic for sites with non-standard upload flows. */
  attachFile?(scope: PageOrFrame, field: FormField, filePath: string): Promise<void>;
  /** Human-readable notes shown in the UI: known quirks, captcha, etc. */
  notes: string[];
  /**
   * Always stop for review before submitting, whatever the settings say. For
   * sites whose final step has not been seen in a real run yet.
   */
  alwaysReview?: boolean;
  /**
   * How long to wait for a step to change after pressing Next/Continue.
   * Defaults to 20s. Longer values for sites with slow transitions.
   */
  stepChangeTimeoutMs?: number;
}

/**
 * Result of a submit operation. This distinguishes "the click happened"
 * from "the application went through", which is critical for reliable
 * status tracking.
 */
export type SubmitResult =
  | { outcome: 'CONFIRMED'; detail?: string }
  | { outcome: 'REJECTED'; detail: string }
  | { outcome: 'UNKNOWN'; detail: string };

export async function textOf(scope: PageOrFrame, selector: string): Promise<string> {
  const el = scope.locator(selector).first();
  const TIMEOUT_MS = 2000;
  if (!(await el.count().catch(() => 0))) return '';
  return (await el.innerText({ timeout: TIMEOUT_MS }).catch(() => '')).replace(/\s+/g, ' ').trim();
}

/**
 * What a file input is for, from everything that might say so.
 *
 * Greenhouse labels both of its upload inputs "Attach"; only the id says
 * `resume` or `cover_letter`. Matching on the label alone found neither, and
 * applications went out with no resume.
 */
export function fileHint(f: Pick<FormField, 'label' | 'name' | 'selector'>): string {
  return `${f.label} ${f.name ?? ''} ${f.selector}`;
}
