import type { Frame, Page } from 'playwright';
import type { AtsAdapter } from './types.js';
import { adapterFor } from './registry.js';

/** Upper bound for a careers page to inject its application iframe. */
const EMBED_WAIT_MS = 10_000;
/** If the page still has no iframe at all after this long, give up early. */
const NO_IFRAME_WAIT_MS = 2_500;
const POLL_MS = 250;
/** How long one candidate frame gets to load and show a form. */
const FRAME_READY_MS = 3_000;

export interface EmbeddedAts {
  /** Live URL of the frame at the time it was verified. */
  url: string;
  adapter: AtsAdapter;
  frame: Frame;
}

/*
 * In types.ts, add this optional method to AtsAdapter:
 *
 *   detectForm?(frame: Frame): Promise<boolean>;
 *
 * Adapters that implement it decide for themselves what "application form
 * present" means. Others get the generic check below.
 */

/**
 * A company careers page that is really an ATS form in an iframe.
 *
 * mongodb.com/careers/jobs/<id> is a Greenhouse application inside
 * `iframe#grnhse_iframe`. The generic adapter looks at the top document, sees
 * a job description and no inputs. So before settling for generic, look for a
 * frame that a specific adapter claims AND that actually shows a form.
 *
 * Contract:
 *  - navigation fails         -> throws (Playwright's error propagates)
 *  - no usable embedded ATS   -> returns null, page left where it was loaded
 *  - usable embedded ATS      -> returns { url, adapter, frame }
 */
export async function findEmbeddedAts(
  page: Page,
  url: string,
): Promise<EmbeddedAts | null> {
  // Deliberately not caught: a failed navigation is not "no embedded ATS".
  await page.goto(url, { waitUntil: 'domcontentloaded' });

  const start = Date.now();
  while (true) {
    const found = await scanFrames(page);
    if (found) return found;

    const elapsed = Date.now() - start;
    if (elapsed >= EMBED_WAIT_MS) return null;

    // Fast path: nothing iframe-like on the page after a short wait.
    if (elapsed >= NO_IFRAME_WAIT_MS) {
      const iframeCount = await page
        .locator('iframe')
        .count()
        .catch(() => 0);
      if (iframeCount === 0) return null;
    }

    await page.waitForTimeout(POLL_MS);
  }
}

async function scanFrames(page: Page): Promise<EmbeddedAts | null> {
  const main = page.mainFrame();

  // page.frames() is already deduplicated and reflects redirects, because
  // frame.url() is the frame's current address, not the iframe's src attribute.
  for (const frame of page.frames()) {
    if (frame === main) continue;

    const frameUrl = frame.url();
    if (!isHttps(frameUrl)) continue;

    // Resolve the adapter from the live URL, so a redirect away from a known
    // ATS (or onto one) is judged by where the frame actually is now.
    const adapter = adapterFor(frameUrl);
    if (adapter.id === 'generic') continue;

    if (await frameHasForm(frame, adapter)) {
      // The frame may have navigated while we checked. Confirm it still
      // belongs to the same adapter before handing it back.
      const finalUrl = frame.url();
      if (isHttps(finalUrl) && adapterFor(finalUrl).id === adapter.id) {
        return { url: finalUrl, adapter, frame };
      }
    }
  }
  return null;
}

function isHttps(u: string): boolean {
  try {
    return new URL(u).protocol === 'https:';
  } catch {
    return false;
  }
}

async function frameHasForm(frame: Frame, adapter: AtsAdapter): Promise<boolean> {
  try {
    await frame.waitForLoadState('domcontentloaded', { timeout: FRAME_READY_MS });

    const detect = (adapter as { detectForm?: (f: Frame) => Promise<boolean> })
      .detectForm;
    if (detect) return await detect.call(adapter, frame);

    // Generic fallback: at least one visible, fillable field. This rejects
    // error pages and consent/login walls that have no application inputs.
    const field = frame
      .locator('input:not([type=hidden]):not([type=search]), textarea, select')
      .first();
    return await field.isVisible({ timeout: FRAME_READY_MS });
  } catch {
    // Frame detached, navigated mid-check, or timed out: not ready yet.
    return false;
  }
}