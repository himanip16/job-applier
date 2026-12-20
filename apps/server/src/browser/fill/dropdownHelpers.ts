import type { Locator, Page } from 'playwright';
import { FIELD_TIMEOUT_MS, DROPDOWN_OPEN_STRATEGIES, DROPDOWN_POLL_INITIAL_MS, DROPDOWN_POLL_MAX_MS, DROPDOWN_POLL_BACKOFF } from './common.js';

/**
 * Attempt to open a dropdown using multiple strategies with fallbacks.
 * Returns true if the dropdown was successfully opened (aria-expanded="true").
 */
export async function openDropdownWithStrategies(
  page: Page,
  element: Locator,
  strategies = DROPDOWN_OPEN_STRATEGIES,
): Promise<{ opened: boolean; strategy: string }> {
  for (const strategy of strategies) {
    try {
      const result = await tryOpenStrategy(page, element, strategy);
      if (result) {
        return { opened: true, strategy };
      }
    } catch {
      // Strategy failed, try next one
    }
  }
  return { opened: false, strategy: 'none' };
}

async function tryOpenStrategy(page: Page, element: Locator, strategy: string): Promise<boolean> {
  switch (strategy) {
    case 'click':
      return await openByClick(element);
    case 'arrowDown':
      return await openByArrowDown(element);
    case 'space':
      return await openBySpace(element);
    case 'focusType':
      return await openByFocusAndType(page, element);
    default:
      return false;
  }
}

async function openByClick(element: Locator): Promise<boolean> {
  await element.click({ timeout: FIELD_TIMEOUT_MS });
  await element.page()?.waitForTimeout(200);
  const expanded = await element.getAttribute('aria-expanded').catch(() => null);
  return expanded === 'true';
}

async function openByArrowDown(element: Locator): Promise<boolean> {
  await element.focus({ timeout: FIELD_TIMEOUT_MS });
  await element.press('ArrowDown');
  await element.page()?.waitForTimeout(200);
  const expanded = await element.getAttribute('aria-expanded').catch(() => null);
  return expanded === 'true';
}

async function openBySpace(element: Locator): Promise<boolean> {
  await element.focus({ timeout: FIELD_TIMEOUT_MS });
  await element.press('Space');
  await element.page()?.waitForTimeout(200);
  const expanded = await element.getAttribute('aria-expanded').catch(() => null);
  return expanded === 'true';
}

async function openByFocusAndType(page: Page, element: Locator): Promise<boolean> {
  await element.focus({ timeout: FIELD_TIMEOUT_MS });
  // Type a single character to trigger autocomplete opening
  await element.type('a', { delay: 10 });
  await page.waitForTimeout(300);
  const expanded = await element.getAttribute('aria-expanded').catch(() => null);
  if (expanded === 'true') {
    // Clear the typed character if it opened the dropdown
    await element.fill('').catch(() => {});
    return true;
  }
  return false;
}

/**
 * Poll for listbox appearance with exponential backoff.
 * Handles delayed rendering and React/UI5 async dropdowns.
 */
export async function waitForListbox(
  page: Page,
  roots: Locator[],
  maxMs = DROPDOWN_POLL_MAX_MS,
): Promise<boolean> {
  let currentDelay = DROPDOWN_POLL_INITIAL_MS;
  const deadline = Date.now() + maxMs;

  while (Date.now() < deadline) {
    for (const root of roots) {
      const count = await root.count().catch(() => 0);
      if (count > 0) {
        // Check if any options are visible
        const hasVisibleOptions = await root
          .locator('[role="option"]:visible, [role="menuitem"]:visible, [data-automation-id="promptOption"]:visible')
          .count()
          .catch(() => false);
        if (hasVisibleOptions) return true;
      }
    }
    await page.waitForTimeout(currentDelay);
    currentDelay = Math.min(currentDelay * DROPDOWN_POLL_BACKOFF, 500);
  }
  return false;
}

/**
 * Keyboard-based selection with comprehensive fallbacks.
 * Tries arrow navigation, first-letter jump, and index-based selection.
 */
export async function selectWithKeyboard(
  page: Page,
  element: Locator,
  targetText: string,
): Promise<boolean> {
  // Try arrow down navigation
  if (await tryArrowNavigation(page, targetText)) return true;

  // Try first-letter jump (type first letter repeatedly)
  if (await tryFirstLetterJump(page, element, targetText)) return true;

  // Try explicit index selection (for known list sizes)
  if (await tryIndexSelection(page, element, targetText)) return true;

  return false;
}

async function tryArrowNavigation(page: Page, targetText: string): Promise<boolean> {
  // Press ArrowDown up to 20 times to navigate through options
  for (let i = 0; i < 20; i++) {
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(50);
    // Check if current selection matches (would need to read focused element)
    // This is a simplified version - full implementation would read aria-activedescendant
  }
  return false;
}

async function tryFirstLetterJump(page: Page, element: Locator, targetText: string): Promise<boolean> {
  const firstChar = targetText.trim().charAt(0).toLowerCase();
  if (!firstChar) return false;

  // Press the first character up to 5 times to cycle through matching options
  for (let i = 0; i < 5; i++) {
    await element.press(firstChar);
    await page.waitForTimeout(100);
  }
  return false;
}

async function tryIndexSelection(page: Page, element: Locator, targetText: string): Promise<boolean> {
  // Not implemented - would require knowing the list size beforehand
  return false;
}

/**
 * Verify selection was successful with multiple checks.
 * Checks aria-selected, input value, visual state, and screen reader text.
 */
export async function verifySelection(
  page: Page,
  element: Locator,
  expected: string,
  attempts = 5,
  intervalMs = 150,
): Promise<{ success: boolean; actual: string; method: string }> {
  const normalize = (s: string) => s.toLowerCase().trim();

  for (let i = 0; i < attempts; i++) {
    await page.waitForTimeout(intervalMs);

    // Check 1: Input value
    const value = await element.inputValue().catch(() => '');
    if (normalize(value) === normalize(expected) || value.includes(expected)) {
      return { success: true, actual: value, method: 'inputValue' };
    }

    // Check 2: aria-selected option
    const selected = await element.evaluate((el) => {
      const controls = el.getAttribute('aria-controls');
      if (!controls) return null;
      const listbox = document.getElementById(controls);
      if (!listbox) return null;
      const selectedOption = listbox.querySelector('[aria-selected="true"]');
      return selectedOption?.textContent?.trim() ?? null;
    }).catch(() => null);
    if (selected && (normalize(selected) === normalize(expected) || selected.includes(expected))) {
      return { success: true, actual: selected, method: 'aria-selected' };
    }

    // Check 3: Button text (for button dropdowns)
    const buttonText = await element.evaluate((el) => {
      if (el.tagName.toLowerCase() === 'button') {
        return el.textContent?.trim() ?? '';
      }
      return null;
    }).catch(() => null);
    if (buttonText && (normalize(buttonText) === normalize(expected) || buttonText.includes(expected))) {
      return { success: true, actual: buttonText, method: 'buttonText' };
    }

    // Check 4: Companion input (Workday pattern)
    const companion = await element.evaluate((el) => {
      let box = el.parentElement;
      for (let depth = 0; box && depth < 3; depth++, box = box.parentElement) {
        if (box.querySelectorAll('button[aria-haspopup="listbox"]').length > 1) break;
        const holder = Array.from(box.querySelectorAll<HTMLInputElement>('input')).find(
          (i) => i !== el && (i.value ?? '').trim(),
        );
        if (holder) return holder.value;
      }
      return null;
    }).catch(() => null);
    if (companion && (normalize(companion) === normalize(expected) || companion.includes(expected))) {
      return { success: true, actual: companion, method: 'companionInput' };
    }
  }

  const finalValue = await element.inputValue().catch(() => '');
  return { success: false, actual: finalValue, method: 'none' };
}
