import type { Page } from 'playwright';
import type { Blocker } from '../browser/blockerTypes.js';
import { detectBlockers } from '../browser/blockers.js';

export async function captchaOnScreen(page: Page): Promise<boolean> {
  const blockers = await detectBlockers(page).catch(() => []);
  return blockers.some((b) => b.kind === 'CAPTCHA' && b.onScreen);
}

export function findCaptcha(blockers: Blocker[]): Blocker | undefined {
  return blockers.find((b) => b.kind === 'CAPTCHA');
}

/**
 * Determine if a CAPTCHA challenge is visible on screen.
 * Armed is not blocked. Invisible reCAPTCHA is on every Greenhouse form and
 * usually passes on submit; setting aside every one of those meant autopilot
 * never submitted a Greenhouse job at all. Only a challenge already showing
 * needs a person before the click - one that appears on submit is caught after.
 */
export function getVisibleCaptcha(blockers: Blocker[]): Blocker | undefined {
  const captcha = findCaptcha(blockers);
  return captcha?.onScreen ? captcha : undefined;
}
