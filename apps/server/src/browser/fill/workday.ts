import type { Locator, Page } from 'playwright';
import { normalizeLabel, type FormField } from '@ja/shared';
import { FIELD_TIMEOUT_MS, FillError, OPTION_TIMEOUT_MS, cssEscape, DROPDOWN_MAX_RETRIES, DROPDOWN_POST_SELECT_WAIT_MS, DROPDOWN_VERIFICATION_ATTEMPTS, DROPDOWN_VERIFICATION_INTERVAL_MS } from './common.js';
import { bestOption, controlledListId, optionText, showsChosenOption, slottedOptionRoot } from './options.js';
import { openDropdownWithStrategies, waitForListbox, verifySelection } from './dropdownHelpers.js';

/**
 * Workday's search-and-pick box (`data-uxi-widget-type="selectinput"`): type,
 * press Enter, click the match.
 *
 * Search reaches into trees, so "LinkedIn" finds the leaf under "Social
 * Media" without anyone opening the category. When a click opens a category
 * instead of choosing, look for the answer one level down; past that it is a
 * question for a person, not a guess.
 */
export async function fillWorkdayPrompt(page: Page, field: FormField, saved: string, adding = false): Promise<void> {
  const want = workdayPlain(saved) || saved;
  const input = page.locator(field.selector).first();
  await input.waitFor({ state: 'attached', timeout: FIELD_TIMEOUT_MS });
  // Adding to a box that already holds picks, the joined selection text says
  // nothing about this one; only the pills that appear after a click do.
  const before = adding ? await workdayChosen(page, field) : [];
  const took = async (option?: string): Promise<boolean> => {
    if (!adding) {
      const shown = await workdaySelection(page, field);
      return workdayShows(want, shown) || (!!option && workdayShows(option, shown));
    }
    const now = await workdayChosen(page, field);
    return workdayHolds(want, now) || (!!option && workdayHolds(option, now) && now.length > before.length);
  };
  if (!adding && (await took())) return;
  // A single pick already made is replaced, not added to: Nasdaq's "How Did
  // You Hear About Us?" came back holding "Other", whose pill sits over the
  // search box, and every click on the box timed out on a required field.
  if (!adding) await clearWorkdayPicks(page, field);
  await input.scrollIntoViewIfNeeded().catch(() => {});

  const searches = [want, want.split(/[\s,(]/)[0] ?? want].filter((s, i, all) => s && all.indexOf(s) === i);
  let seen: string[] = [];
  for (const search of searches) {
    await focusWorkdayInput(input);
    await input.fill('');
    await input.type(search.slice(0, 40), { delay: 15 });
    await input.press('Enter');
    await page.waitForTimeout(400);
    // Some tenants pick a sole exact hit on Enter.
    if (await took()) {
      await page.keyboard.press('Escape').catch(() => {});
      return;
    }
    for (let depth = 0; depth < 2; depth++) {
      // The click that opened the box drew the top-level list; the search
      // results replace it a moment later. Wait for a match, not a list.
      const found = await workdayMatch(page, want);
      seen = found.seen;
      if (!found.option) break;
      await page.locator(`[data-ja-opt="${seen.indexOf(found.option)}"]`).click({ timeout: FIELD_TIMEOUT_MS });
      await page.waitForTimeout(400);
      if (await took(found.option)) {
        await page.keyboard.press('Escape').catch(() => {});
        return;
      }
    }
  }
  // Not every tenant's search reaches into the tree: PayPal's "How Did You
  // Hear About Us?" found nothing for "LinkedIn" twice and the run stopped on
  // a required field. Open each category, as a person would, and look there.
  const browsed = await workdayBrowse(page, field, want, took);
  if (browsed === true) return;
  if (browsed.length) seen = browsed;
  await page.keyboard.press('Escape').catch(() => {});
  throw new FillError(
    `Could not find option "${want}" for ${field.label}${seen.length ? ` (saw: ${seen.slice(0, 8).join(', ')})` : ''}`,
    field,
    true,
    seen,
  );
}

/**
 * Walk a Workday prompt's categories one level down for `want`. True when it
 * was picked; otherwise every option seen on the way, for the error.
 */
async function workdayBrowse(
  page: Page,
  field: FormField,
  want: string,
  took: (option?: string) => Promise<boolean>,
): Promise<true | string[]> {
  const input = page.locator(field.selector).first();
  const reopen = async (): Promise<string[]> => {
    await page.keyboard.press('Escape').catch(() => {});
    await focusWorkdayInput(input).catch(() => {});
    await input.fill('').catch(() => {});
    await page.waitForTimeout(500);
    return workdayOptions(page);
  };
  const top = await reopen();
  const all = [...top];
  const pick = async (labels: string[]): Promise<boolean> => {
    const hit = bestOption(labels.map((label) => ({ label })), want);
    if (!hit) return false;
    await page.locator(`[data-ja-opt="${labels.indexOf(hit.label)}"]`).click({ timeout: FIELD_TIMEOUT_MS });
    await page.waitForTimeout(400);
    return took(hit.label);
  };
  if (await pick(top)) return true;
  // Only categories are opened: clicking a leaf would answer the question.
  // A dozen is past any real source list; past that this is not a tree.
  const categories = (await workdayCategories(page)).slice(0, 12);
  for (const category of categories) {
    const labels = await reopen();
    const at = labels.indexOf(category);
    if (at < 0) continue;
    await page.locator(`[data-ja-opt="${at}"]`).click({ timeout: FIELD_TIMEOUT_MS }).catch(() => {});
    await page.waitForTimeout(500);
    const inside = await workdayOptions(page);
    if (inside.join('|') === labels.join('|')) continue;
    all.push(...inside.filter((l) => !all.includes(l)));
    if (await pick(inside)) return true;
  }
  return all;
}

/**
 * Open a Workday search box. A picked item's pill can lie over the input and
 * take the click; focusing it and pressing ArrowDown opens the list the same way.
 */
async function focusWorkdayInput(input: Locator): Promise<void> {
  try {
    await input.click({ timeout: 3_000 });
  } catch {
    await input.focus({ timeout: FIELD_TIMEOUT_MS });
    await input.press('ArrowDown').catch(() => {});
  }
}

/** Remove the picks in a Workday search box, each by its "x" (or Delete on the pill). */
async function clearWorkdayPicks(page: Page, field: FormField): Promise<void> {
  const box = page
    .locator(field.selector)
    .first()
    .locator('xpath=ancestor::*[@data-automation-id="multiSelectContainer"][1]');
  for (let i = 0; i < 5; i++) {
    const pill = box.locator('[data-automation-id="selectedItem"]').first();
    if (!(await pill.count().catch(() => 0))) return;
    const before = await box.locator('[data-automation-id="selectedItem"]').count();
    await pill
      .locator('[data-automation-id="DELETE_charm"]')
      .click({ timeout: 3_000 })
      .catch(async () => {
        await pill.click({ timeout: 3_000 }).catch(() => {});
        await pill.press('Delete').catch(() => {});
      });
    await page.waitForTimeout(300);
    if ((await box.locator('[data-automation-id="selectedItem"]').count()) >= before) return;
  }
}

/**
 * A Workday search box that takes many picks ("Type to Add Skills"). Each
 * item is searched and picked in turn, beside what is already there. Items
 * Workday's list does not offer are reported after the rest are added, so one
 * unknown skill does not leave the box with none.
 */
export async function fillWorkdayPromptMany(page: Page, field: FormField, saved: string[]): Promise<void> {
  const missed: string[] = [];
  for (const item of saved) {
    const want = workdayPlain(item) || item;
    if (!want.trim()) continue;
    // Compared against the pills one by one: the joined selection text holds
    // "javascript", which would pass for "java".
    if (workdayHolds(want, await workdayChosen(page, field))) continue;
    try {
      await fillWorkdayPrompt(page, field, want, true);
    } catch (err) {
      if (!(err instanceof FillError)) throw err;
      missed.push(want);
    }
  }
  if (missed.length) {
    throw new FillError(`Workday does not offer ${missed.map((m) => `"${m}"`).join(', ')} for ${field.label}`, field);
  }
}

/** Is `want` one of the picked items? "Java" holds as "Java (Programming Language)". */
function workdayHolds(want: string, chosen: string[]): boolean {
  const w = normalizeLabel(want);
  return chosen.some((c) => {
    const n = normalizeLabel(c);
    return n === w || normalizeLabel(c.replace(/\s*\([^)]*\)\s*$/, '')) === w;
  });
}

/**
 * What a Workday button dropdown currently shows, as a person reads it.
 *
 * The shapes in the wild: a `<button>` whose text is the choice, an
 * `<input type="button">` whose value is, and a button showing only
 * "Select One" beside the text input that holds the real value (PayPal's
 * Country / State / Phone Device Type all have that companion input).
 * Reading innerText alone reports the input-button and companion shapes
 * as empty even when the pick stuck.
 */
export async function workdayDropdownShown(page: Page, field: FormField): Promise<string> {
  return page
    .locator(field.selector)
    .first()
    .evaluate((node) => {
      const own =
        node.tagName.toLowerCase() === 'input'
          ? ((node as HTMLInputElement).value ?? '')
          : ((node as HTMLElement).innerText ?? node.textContent ?? '').trim();
      if (own && !/^(select one|select\.*|choose\.*|please select)/i.test(own)) return own;
      let box = node.parentElement;
      for (let depth = 0; box && depth < 3; depth++, box = box.parentElement) {
        // Stop at a box that has grown to hold another question's control.
        if (box.querySelectorAll('button[aria-haspopup="listbox"]').length > 1) break;
        const holder = Array.from(box.querySelectorAll<HTMLInputElement>('input')).find(
          (i) => i !== node && (i.value ?? '').trim(),
        );
        if (holder) return holder.value;
      }
      return own;
    })
    .catch(() => '');
}

/** Option shapes a Workday button menu carries, innermost first. */
const DROPDOWN_OPTIONS = [
  '[data-automation-id="promptOption"]:visible',
  '[role="option"]:visible',
  '[data-automation-id="menuItem"]:visible',
  '[role="menuitem"]:visible',
];

/**
 * Workday's button dropdown: the button shows the choice; the menu opens as a
 * portal at body level (PayPal's Phone Device Type and State). There is no
 * `aria-controls` to follow and the menu is a `menu` of `menuItem`s, not a
 * page-global `listbox` - waiting for that first was why State never picked.
 *
 * Scope is this control's own menu, in order: the list it names, the list
 * inside its own box, then any visible portal menu. A menu appears on click
 * for short lists; long ones (State) render a search box and only list
 * matches once something is typed, and some boxes open only on typing at
 * all - so click, ArrowDown and typing are all tried, centrally, rather
 * than per-field.
 */
export async function fillWorkdayDropdown(page: Page, field: FormField, want: string): Promise<void> {
  const button = page.locator(field.selector).first();
  await button.waitFor({ state: 'attached', timeout: FIELD_TIMEOUT_MS });
  const shownNow = async () => normalizeLabel(await workdayDropdownShown(page, field));
  if (showsChosenOption(field, want, await shownNow())) return;
  await button.scrollIntoViewIfNeeded().catch(() => {});

  const seen: string[] = [];
  const roots = await dropdownRoots(page, button);

  let hit: { label: string; locator: Locator } | null = null;
  let lastError: Error | null = null;

  // Retry with different strategies
  for (let attempt = 0; attempt < DROPDOWN_MAX_RETRIES && !hit; attempt++) {
    try {
      // Strategy 1: Try multiple opening methods
      const { opened, strategy } = await openDropdownWithStrategies(page, button);
      if (!opened && attempt === 0) {
        // First attempt failed to open, continue to next strategy
        lastError = new Error(`Dropdown did not open with strategy: ${strategy}`);
        continue;
      }

      // Wait for listbox to appear with exponential backoff
      const listboxAppeared = await waitForListbox(page, roots);
      if (!listboxAppeared && attempt === 0) {
        lastError = new Error('Listbox did not appear after opening dropdown');
        continue;
      }

      // Strategy 2: Poll for options
      hit = await pollDropdown(page, roots, field, want, seen, 2_500);

      // Strategy 3: Try search box if direct poll failed
      if (!hit) {
        const search = await dropdownSearchBox(page, button);
        if (search) {
          const queries = [want, want.split(/[\s,(]/)[0] ?? want].filter((q, i, all) => q && all.indexOf(q) === i);
          for (const query of queries) {
            await search.fill('').catch(() => {});
            await search.type(query.slice(0, 40), { delay: 15 }).catch(() => {});
            hit = await pollDropdown(page, roots, field, want, seen, 4_000);
            if (hit) break;
          }
        }
      }

      // If we found an option, try clicking it with verification
      if (hit) {
        await hit.locator.click({ timeout: FIELD_TIMEOUT_MS });
        await page.waitForTimeout(DROPDOWN_POST_SELECT_WAIT_MS);

        // Verify selection using multiple methods
        const verification = await verifySelection(
          page,
          button,
          want,
          DROPDOWN_VERIFICATION_ATTEMPTS,
          DROPDOWN_VERIFICATION_INTERVAL_MS,
        );

        if (verification.success) {
          await page.keyboard.press('Escape').catch(() => {});
          return;
        }

        // Selection didn't stick, try again
        hit = null;
        lastError = new Error(`Selection verification failed: ${verification.method}`);
      }
    } catch (err) {
      lastError = err as Error;
      // Wait before retry
      await page.waitForTimeout(300);
    }
  }

  await page.evaluate(() => document.querySelectorAll('[data-ja-wb-search]').forEach((n) => n.removeAttribute('data-ja-wb-search'))).catch(() => {});
  await page.keyboard.press('Escape').catch(() => {});

  throw new FillError(
    `Could not find option "${want}" for ${field.label}${seen.length ? ` (saw: ${seen.slice(0, 8).join(', ')})` : ''}${lastError ? ` - ${lastError.message}` : ''}`,
    field,
    true,
    seen,
  );
}

/** The menus this dropdown may open, its own first, a visible portal last. */
async function dropdownRoots(page: Page, button: Locator): Promise<Locator[]> {
  const roots: Locator[] = [];
  const controls = await controlledListId(button);
  const projected = controls ? await slottedOptionRoot(button) : null;
  if (projected) roots.push(page.locator(projected));
  else if (controls) roots.push(page.locator(`[id="${controls}"]`));
  // A menu drawn inside the control's own box.
  roots.push(button.locator('xpath=ancestor::*[1]'));
  // Workday portals its open menu to the body: no listbox role, no linkage.
  roots.push(page.locator('[role="listbox"]:visible, [role="menu"]:visible, [data-automation-id="menu"]:visible'));
  return roots;
}

/** Poll the candidate menus until one offers something matching `want`. */
async function pollDropdown(
  page: Page,
  roots: Locator[],
  field: FormField,
  want: string,
  seen: string[],
  ms: number,
): Promise<{ label: string; locator: Locator } | null> {
  const locationish = /location|city|state|country|region|address/i.test(`${field.label} ${field.canonicalKey ?? ''}`);
  const deadline = Date.now() + ms;
  do {
    for (const root of roots) {
      const offered: { label: string; locator: Locator }[] = [];
      for (const sel of DROPDOWN_OPTIONS) {
        const options = root.locator(sel);
        for (let i = 0, n = await options.count().catch(() => 0); i < n; i++) {
          const opt = options.nth(i);
          const text = normalizeLabel(await optionText(opt));
          if (text && !offered.some((o) => o.label === text)) offered.push({ label: text, locator: opt });
        }
      }
      for (const o of offered) if (!seen.includes(o.label)) seen.push(o.label);
      if (offered.length) {
        const matched = bestOption(offered, want, locationish);
        if (matched) {
          const found = offered.find((o) => normalizeLabel(o.label) === normalizeLabel(matched.label));
          if (found) return found;
        }
      }
    }
    await page.waitForTimeout(200);
  } while (Date.now() < deadline);
  return null;
}

/**
 * Where typing drives the open menu: a search box inside the menu itself,
 * else a visible editable box beside the button (some Workday boxes list
 * nothing until that box has text), else the control when it is typeable.
 * The companion value holder is not a search box, so it must be visible and
 * editable - a hidden holder holding a GUID is left alone.
 */
async function dropdownSearchBox(page: Page, button: Locator): Promise<Locator | null> {
  const popup = page
    .locator('[role="listbox"]:visible, [role="menu"]:visible, [data-automation-id="menu"]:visible')
    .locator('input[type="search"]:visible, input[type="text"]:visible, input:not([type]):visible')
    .first();
  if (await popup.count().catch(() => 0)) return popup;

  const stamped = await button
    .evaluate((el) => {
      let box = el.parentElement;
      for (let depth = 0; box && depth < 3; depth++, box = box.parentElement) {
        if (box.querySelectorAll('button[aria-haspopup="listbox"]').length > 1) break;
        const pick = Array.from(box.querySelectorAll<HTMLInputElement>('input')).find(
          (i) =>
            i !== (el as Element) &&
            !i.disabled &&
            !i.readOnly &&
            (i.type === 'text' || i.type === 'search' || i.type === '') &&
            (i as HTMLElement).checkVisibility(),
        );
        if (pick) {
          pick.setAttribute('data-ja-wb-search', '1');
          return true;
        }
      }
      return false;
    })
    .catch(() => false);
  if (stamped) return page.locator('[data-ja-wb-search="1"]').first();

  const typeable = await button
    .evaluate((el) => {
      const i = el as HTMLInputElement;
      return (
        el.tagName.toLowerCase() === 'input' &&
        !['button', 'checkbox', 'radio', 'file', 'hidden'].includes(i.type) &&
        !i.disabled &&
        !i.readOnly
      );
    })
    .catch(() => false);
  return typeable ? button : null;
}

/** Poll the open list until it offers something matching `want`. */
async function workdayMatch(page: Page, want: string): Promise<{ option: string | null; seen: string[] }> {
  const deadline = Date.now() + OPTION_TIMEOUT_MS;
  let seen: string[] = [];
  do {
    seen = await workdayOptions(page);
    const option = bestOption(seen.map((label) => ({ label })), want);
    if (option) return { option: option.label, seen };
    await page.waitForTimeout(250);
  } while (Date.now() < deadline);
  return { option: null, seen };
}

/** The open list's options, stamped so the chosen one can be clicked. */
async function workdayOptions(page: Page): Promise<string[]> {
  // Some tenants draw the search results as a role=listbox of role=option
  // rows instead of promptOption paragraphs; both are the same open list.
  const open = '[data-automation-id="promptOption"]:not([data-automation-id="selectedItemList"] *), [role="listbox"]:not([data-automation-id="selectedItemList"]) [role="option"]';
  return page
    .evaluate((sel) => {
      document.querySelectorAll('[data-ja-opt]').forEach((n) => n.removeAttribute('data-ja-opt'));
      const labels: string[] = [];
      for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) {
        if (!el.checkVisibility()) continue;
        el.setAttribute('data-ja-opt', String(labels.length));
        labels.push((el.getAttribute('data-automation-label') ?? el.innerText).replace(/\s+/g, ' ').trim());
      }
      return labels;
    }, open)
    .catch(() => []);
}

/**
 * The stamped options that open a level below rather than choose: Workday
 * draws a right chevron on them and marks the row as having a popup.
 */
async function workdayCategories(page: Page): Promise<string[]> {
  return page
    .evaluate(() => {
      const out: string[] = [];
      for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-ja-opt]'))) {
        const row = el.closest<HTMLElement>('[role="option"], [data-automation-id="menuItem"]') ?? el;
        const opens =
          row.getAttribute('aria-haspopup') === 'true' ||
          !!row.querySelector('[class*="chevron-right"], [data-automation-id="promptIcon"]');
        if (opens) out.push((el.getAttribute('data-automation-label') ?? el.innerText).replace(/\s+/g, ' ').trim());
      }
      return out;
    })
    .catch(() => []);
}

/**
 * What the box has chosen, as Workday tells screen readers: the status the
 * input is described by ("0 items selected" / "1 item selected, LinkedIn"),
 * plus any pills in the box around it.
 */
export async function workdaySelection(page: Page, field: FormField): Promise<string> {
  let input = page.locator(field.selector).first();
  // Workday can redraw the input on selection, dropping our stamp; its id stays.
  if (!(await input.count()) && field.name) input = page.locator(`[id="${cssEscape(field.name)}"]`).first();
  const ids = ((await input.getAttribute('aria-describedby').catch(() => null)) ?? '').split(/\s+/).filter(Boolean);
  const said: string[] = [];
  for (const id of ids) said.push(...(await page.locator(`[id="${cssEscape(id)}"]`).allTextContents().catch(() => [])));
  said.push(
    ...(await input
      .locator('xpath=ancestor::*[@data-automation-id="multiSelectContainer"][1]')
      .locator('[data-automation-id="selectedItem"]')
      .allTextContents()
      .catch(() => [] as string[])),
  );
  return normalizeLabel(said.join(' '));
}

/** The items picked in a Workday search box, as drawn, once each. */
export async function workdayChosen(page: Page, field: FormField): Promise<string[]> {
  let input = page.locator(field.selector).first();
  if (!(await input.count()) && field.name) input = page.locator(`[id="${cssEscape(field.name)}"]`).first();
  const items = await input
    .locator('xpath=ancestor::*[@data-automation-id="multiSelectContainer"][1]')
    .locator('[data-automation-id="selectedItem"]')
    .allInnerTexts()
    .catch(() => [] as string[]);
  return [...new Set(items.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean))];
}

/**
 * A Workday selection without the screen reader's words around it:
 * "expanded 1 item selected electronics electronics" is "electronics". Also
 * cleans answers saved in that shape before the fix, so they still replay.
 */
export function workdayPlain(text: string): string {
  let s = text.replace(/^\s*(expanded|collapsed)\b\s*/i, '').trim();
  const counted = /^\d+ items? selected\b/i.test(s);
  s = s.replace(/^\d+ items? selected\b\s*/i, '').trim();
  // The count is followed by the item twice (drawn, then announced); only
  // then is a doubled phrase an echo rather than a name like "New York New York".
  const words = s.split(/\s+/);
  const half = words.length / 2;
  if (counted && words.length % 2 === 0 && words.slice(0, half).join(' ').toLowerCase() === words.slice(half).join(' ').toLowerCase()) {
    s = words.slice(0, half).join(' ');
  }
  return s;
}

export function workdayShows(want: string, shown: string): boolean {
  const w = normalizeLabel(want);
  if (!w || !shown || /^0 items? selected/.test(shown)) return false;
  return shown.includes(w);
}
