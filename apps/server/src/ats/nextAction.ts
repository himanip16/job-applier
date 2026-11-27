import type { Locator, Page, Frame } from 'playwright';

export type NextActionType = 'NEXT' | 'SUBMIT';

export type ConfidenceLevel = 'high' | 'low' | 'fallback';

export interface NextAction {
  type: NextActionType;
  label: string;
  locator: Locator;
  disabled: boolean;
  confidence: ConfidenceLevel;
  ambiguous?: boolean;
  alternatives?: NextAction[];
}

/**
 * Normalize button text by removing arrows, punctuation, and extra whitespace.
 * This allows matching against common variants like "Next →", "Save & Next", etc.
 */
function normalizeLabel(label: string): string {
  return label
    .replace(/[→➤▶]/g, '') // Remove arrows
    .replace(/[^\w\s&]/g, '') // Remove punctuation except & and word chars
    .replace(/\s+/g, ' ') // Collapse whitespace
    .trim()
    .toLowerCase();
}

const NEXT_PATTERNS = [
  /^next$/,
  /^continue$/,
  /^save and continue$/,
  /^save & continue$/,
  /^save$/,
  /^proceed$/,
  /^go to next step$/,
  /^next step$/,
  /^continue to review$/,
  /^review and submit$/,
  /^continue to application$/,
  /^continue application$/,
  /^next education$/,
  /^next experience$/,
  /^next: education$/,
  /^next: experience$/,
];

const SUBMIT_PATTERNS = [
  /^submit application$/,
  /^submit$/,
  /^send application$/,
  /^finish$/,
  /^complete application$/,
  /^finalize$/,
];

/**
 * Find the next meaningful action on the current application page or frame.
 *
 * This is deliberately semantic: it looks for a button/input whose purpose is
 * clearly to move to the next step or to submit the application, instead of
 * blindly clicking the last visible control.
 *
 * Key improvements:
 * - Scopes search to form/main region, excluding dialogs and consent overlays
 * - Returns disabled buttons with a flag (useful for validation feedback)
 * - Handles ambiguity by collecting all matches and ranking them
 * - Uses text normalization to handle common variants
 * - Returns confidence level to distinguish high-confidence matches from fallbacks
 * - Accepts both Page and Frame for embedded ATS forms
 */
export async function detectNextAction(
  pageOrFrame: Page | Frame
): Promise<NextAction | null> {
  const TIMEOUT_MS = 2000;

  // Scope search to form or main region, excluding common overlays
  const searchScope = pageOrFrame.locator(
    'form, main, [role="main"], section:has(form), div:has(form)'
  ).first();

  // If no form/main found, fall back to body but exclude dialogs
  const hasScope = await searchScope.count().catch(() => 0) > 0;
  const baseLocator = hasScope ? searchScope : pageOrFrame.locator('body').first();

  // Exclude dialogs, consent banners, and overlays
  const excludeSelectors = [
    '[role="dialog"]',
    '[role="alertdialog"]',
    '.cookie-banner',
    '.consent',
    '.modal',
    '.popup',
    '.overlay',
  ];
  const excludeQuery = excludeSelectors.join(', ');

  const candidates = [
    baseLocator.locator(`button:not(:has(${excludeQuery}))`),
    baseLocator.locator(`input[type="submit"]:not(:has(${excludeQuery}))`),
    baseLocator.locator(`input[type="button"]:not(:has(${excludeQuery}))`),
    baseLocator.locator(`input[type="image"]:not(:has(${excludeQuery}))`),
  ];

  const allMatches: NextAction[] = [];

  for (const group of candidates) {
    const count = await group.count().catch(() => 0);
    if (count === 0) continue;

    // Batch all label retrievals with short timeout
    const elements = await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const locator = group.nth(i);
        try {
          const [
            text,
            aria,
            value,
            alt,
            visible,
            enabled,
            isSubmit,
          ] = await Promise.all([
            locator.innerText({ timeout: TIMEOUT_MS }).catch(() => ''),
            locator.getAttribute('aria-label', { timeout: TIMEOUT_MS }).catch(() => ''),
            locator.getAttribute('value', { timeout: TIMEOUT_MS }).catch(() => ''),
            locator.getAttribute('alt', { timeout: TIMEOUT_MS }).catch(() => ''),
            locator.isVisible({ timeout: TIMEOUT_MS }).catch(() => false),
            locator.isEnabled({ timeout: TIMEOUT_MS }).catch(() => true),
            locator.getAttribute('type', { timeout: TIMEOUT_MS }).catch(() => ''),
          ]);

          // For image inputs, use alt attribute as label
          const rawLabel = isSubmit === 'image' ? (alt || '') : (text || aria || value || '');
          const label = rawLabel.replace(/\s+/g, ' ').trim();

          if (!label || !visible) return null;

          const normalized = normalizeLabel(label);
          let type: NextActionType | null = null;

          if (SUBMIT_PATTERNS.some((re) => re.test(normalized))) {
            type = 'SUBMIT';
          } else if (NEXT_PATTERNS.some((re) => re.test(normalized))) {
            type = 'NEXT';
          }

          if (!type) return null;

          // Check if element is inside a form for higher confidence
          const inForm = await locator.evaluate((el) => {
            let parent = el.parentElement;
            while (parent) {
              if (parent.tagName === 'FORM') return true;
              parent = parent.parentElement;
            }
            return false;
          }).catch(() => false);

          return {
            type,
            label,
            locator,
            disabled: !enabled,
            confidence: inForm ? 'high' : 'low',
          } as NextAction;
        } catch {
          return null;
        }
      })
    );

    allMatches.push(...elements.filter((e): e is NextAction => e !== null));
  }

  if (allMatches.length === 0) {
    return null;
  }

  // Rank matches: enabled > disabled, NEXT > SUBMIT (bias toward safe side), high confidence > low confidence
  allMatches.sort((a, b) => {
    // Prefer enabled buttons over disabled ones
    if (!a.disabled && b.disabled) return -1;
    if (a.disabled && !b.disabled) return 1;

    // Prefer NEXT over SUBMIT - misclassifying submit as next is safer than the reverse
    if (a.type === 'NEXT' && b.type === 'SUBMIT') return -1;
    if (a.type === 'SUBMIT' && b.type === 'NEXT') return 1;

    // Prefer high confidence
    if (a.confidence === 'high' && b.confidence === 'low') return -1;
    if (a.confidence === 'low' && b.confidence === 'high') return 1;

    return 0;
  });

  const best = allMatches[0]!; // Safe because we checked length > 0 above

  // Mark as ambiguous if there are multiple matches of the same type and confidence
  const similarMatches = allMatches.filter(
    (m) => m.type === best.type && m.confidence === best.confidence
  );
  if (similarMatches.length > 1) {
    best.ambiguous = true;
    best.alternatives = similarMatches.slice(1);
  }

  return best;
}
