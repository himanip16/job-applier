import { createServer, type Server } from 'node:http';
import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { extractFields } from '../src/browser/extract.js';
import {
  fillField,
  attachFile,
  verifyFilled,
  bestOption,
  bestOptionForField,
  inspectControl,
  alreadyHolds,
} from '../src/browser/fill.js';
import { fillCheckboxGroup } from '../src/browser/fill/groups.js';
import { detectBlockers, detectSubmissionOutcome } from '../src/browser/blockers.js';
import { detectNextAction } from '../src/ats/nextAction.js';

/**
 * These run the real extractor and the real fill engine against local fixtures
 * that reproduce the DOM contracts read off live Greenhouse and Lever forms.
 * No network, no API key, no live job board - but the same code paths that run
 * in production, including the react-select click-type-pick dance that is the
 * most breakable part of the whole system.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(here, '../../../fixtures');

let server: Server;
let browser: Browser;
let baseUrl: string;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const name = (req.url ?? '/').replace(/^\//, '').split('?')[0] || 'index.html';
    try {
      const body = await readFile(path.join(fixtures, name));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

  browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_EXECUTABLE_PATH
      ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH }
      : {}),
  });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((r) => server?.close(() => r()));
});

async function open(fixture: string): Promise<Page> {
  const page = await browser.newPage();
  await page.goto(`${baseUrl}/${fixture}`, { waitUntil: 'domcontentloaded' });
  return page;
}

describe('multi-step workflow detection', () => {
  it('classifies the next action on a step-based ATS form', async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <form>
        <button type="button">Save & Continue</button>
        <button type="submit">Submit application</button>
      </form>
    `);

    const action = await detectNextAction(page);
    expect(action).not.toBeNull();
    expect(action?.type).toBe('NEXT');
    expect(action?.label).toMatch(/save.*continue|continue/i);
    expect(action?.disabled).toBe(false);
    expect(action?.confidence).toBe('high'); // Inside a form

    await page.close();
  }, 30_000);

  it('detects disabled buttons and reports them', async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <form>
        <button type="button" disabled>Save & Continue</button>
        <button type="submit">Submit application</button>
      </form>
    `);

    const action = await detectNextAction(page);
    expect(action).not.toBeNull();
    // Submit is enabled, so it should be preferred over disabled Next
    expect(action?.type).toBe('SUBMIT');
    expect(action?.disabled).toBe(false);

    await page.close();
  }, 30_000);

  it('excludes cookie banners and consent overlays', async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <div class="cookie-banner">
        <button>Accept and continue</button>
      </div>
      <form>
        <button type="button">Save & Continue</button>
        <button type="submit">Submit application</button>
      </form>
    `);

    const action = await detectNextAction(page);
    expect(action).not.toBeNull();
    expect(action?.label).not.toMatch(/accept/i);
    expect(action?.type).toBe('NEXT');

    await page.close();
  }, 30_000);

  it('does not classify "Apply" as SUBMIT', async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <form>
        <button type="button">Apply</button>
        <button type="button">Continue</button>
      </form>
    `);

    const action = await detectNextAction(page);
    expect(action).not.toBeNull();
    expect(action?.type).toBe('NEXT');
    expect(action?.label).toMatch(/continue/i);

    await page.close();
  }, 30_000);
});

describe('Greenhouse-shaped form (react-select comboboxes)', () => {
  it('extracts every control with the right kind, widget and options', async () => {
    const page = await open('greenhouse-like.html');
    const fields = await extractFields(page);
    const byLabel = (needle: string) =>
      fields.find((f) => f.label.toLowerCase().includes(needle.toLowerCase()));

    expect(byLabel('First Name')).toMatchObject({ kind: 'TEXT', required: true });
    expect(byLabel('Email')).toMatchObject({ required: true });
    expect(byLabel('Resume')).toMatchObject({ kind: 'FILE' });

    // The critical case: a dropdown that is NOT a <select>.
    const auth = byLabel('legally authorized to work');
    expect(auth?.widget).toBe('react-select');
    expect(auth?.kind).toBe('SELECT');
    // Options only exist once the menu is opened; the extractor must have
    // opened it to see these.
    expect(auth?.options?.map((o) => o.label)).toEqual(['Yes', 'No']);

    const langs = byLabel('programming languages');
    expect(langs?.kind).toBe('MULTISELECT');
    expect(langs?.options?.map((o) => o.label)).toContain('TypeScript');

    // The captcha textarea must never be offered up as a fillable field.
    expect(fields.some((f) => /recaptcha/i.test(f.label))).toBe(false);

    await page.close();
  }, 60_000);

  it('attaches canonical keys from labels, and marks EEO questions sensitive', async () => {
    const page = await open('greenhouse-like.html');
    const fields = await extractFields(page);

    const find = (needle: string) => fields.find((f) => f.label.toLowerCase().includes(needle));
    expect(find('first name')?.canonicalKey).toBe('identity.first_name');
    expect(find('legally authorized')?.canonicalKey).toBe('work_auth.authorized');
    expect(find('visa sponsorship')?.canonicalKey).toBe('work_auth.sponsorship_required');
    expect(find('salary expectations')?.canonicalKey).toBe('compensation.expectation');
    expect(find('why do you want to join')?.canonicalKey).toBe('essay.why_company');

    const gender = fields.find((f) => f.label.toLowerCase() === 'gender');
    expect(gender?.sensitive).toBe(true);
    expect(gender?.canonicalKey).toMatch(/(eeo|demographic)\.gender/);

    await page.close();
  }, 60_000);

  it('fills text, single-select and multi-select, and reads the values back', async () => {
    const page = await open('greenhouse-like.html');
    const fields = await extractFields(page);
    const find = (needle: string) => fields.find((f) => f.label.toLowerCase().includes(needle))!;

    const first = find('first name');
    await fillField(page, first, 'Himani');
    expect((await verifyFilled(page, first, 'Himani')).ok).toBe(true);

    const auth = find('legally authorized');
    await fillField(page, auth, 'Yes');
    const authCheck = await verifyFilled(page, auth, 'Yes');
    expect(authCheck.ok).toBe(true);

    const langs = find('programming languages');
    await fillField(page, langs, ['TypeScript', 'Go']);
    const langCheck = await verifyFilled(page, langs, ['TypeScript', 'Go']);
    expect(langCheck.ok).toBe(true);

    const essay = find('why do you want to join');
    await fillField(page, essay, 'Because the payments platform work maps onto what I already do.');
    expect((await verifyFilled(page, essay, 'Because the payments platform')).ok).toBe(true);

    await page.close();
  }, 90_000);

  it('uploads a resume through a file input hidden behind a styled button', async () => {
    const page = await open('greenhouse-like.html');
    const fields = await extractFields(page);
    const resume = fields.find((f) => f.kind === 'FILE')!;

    const dir = await mkdtemp(path.join(tmpdir(), 'ja-'));
    const file = path.join(dir, 'resume.txt');
    await writeFile(file, 'Himani Patel - Staff Engineer\nGo, Postgres, distributed systems.');

    await attachFile(page, resume.selector, file);
    expect(await page.locator('#resume-name').textContent()).toBe('resume.txt');

    await page.close();
  }, 60_000);

  it('reports reCAPTCHA as a blocker rather than pretending it is not there', async () => {
    const page = await open('greenhouse-like.html');
    // The fixture carries a g-recaptcha-response textarea, exactly as the real
    // board does. Add the widget node the live page renders alongside it.
    await page.evaluate(() => {
      const d = document.createElement('div');
      d.className = 'g-recaptcha';
      document.body.appendChild(d);
    });
    const blockers = await detectBlockers(page);
    expect(blockers.map((b) => b.kind)).toContain('CAPTCHA');
    expect(blockers.find((b) => b.kind === 'CAPTCHA')?.humanCanClear).toBe(true);
    await page.close();
  }, 60_000);

  it('detects a validation failure rather than reporting a phantom success', async () => {
    const page = await open('greenhouse-like.html');
    const before = page.url();
    await page.locator('#application-form button[type="submit"]').click();
    const outcome = await detectSubmissionOutcome(page, before);
    expect(outcome.outcome).toBe('VALIDATION_ERROR');
    expect(outcome.detail).toMatch(/missing required fields/i);
    await page.close();
  }, 60_000);
});

describe('Lever-shaped form (native controls)', () => {
  it('extracts native selects with their options and groups the radios', async () => {
    const page = await open('lever-like.html');
    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const find = (needle: string) => fields.find((f) => f.label.toLowerCase().includes(needle));

    const auth = find('legally authorised');
    expect(auth?.widget).toBe('native');
    expect(auth?.kind).toBe('SELECT');
    // The "Select..." placeholder must be stripped, or we would offer it as a
    // real answer.
    expect(auth?.options?.map((o) => o.label)).toEqual(['Yes', 'No']);
    // British spelling still resolves to the same canonical question.
    expect(auth?.canonicalKey).toBe('work_auth.authorized');

    const notice = find('notice period');
    expect(notice?.canonicalKey).toBe('availability.notice_period');
    expect(notice?.options?.length).toBe(4);

    const pref = fields.find((f) => f.widget === 'radio-group');
    expect(pref?.kind).toBe('RADIO');
    expect(pref?.options?.map((o) => o.label)).toEqual(['Fully remote', 'Hybrid', 'Fully on-site']);
    expect(pref?.optionContainerSelector).toBeTruthy();

    await page.close();
  }, 60_000);

  it('fills a native select, a radio group and text, then submits successfully', async () => {
    const page = await open('lever-like.html');
    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const find = (needle: string) => fields.find((f) => f.label.toLowerCase().includes(needle))!;

    await fillField(page, find('full name'), 'Himani Patel');
    await fillField(page, find('email'), 'himani@example.com');
    await fillField(page, find('phone'), '+44 7700 900123');
    await fillField(page, find('current location'), 'London, United Kingdom');
    await fillField(page, find('linkedin'), 'https://linkedin.com/in/example');

    const auth = find('legally authorised');
    await fillField(page, auth, 'Yes');
    expect((await verifyFilled(page, auth, 'Yes')).ok).toBe(true);

    const notice = find('notice period');
    await fillField(page, notice, '1 month');
    expect((await verifyFilled(page, notice, '1 month')).ok).toBe(true);

    const pref = fields.find((f) => f.widget === 'radio-group')!;
    await fillField(page, pref, 'Hybrid');
    expect((await verifyFilled(page, pref, 'Hybrid')).ok).toBe(true);

    const before = page.url();
    await page.locator('#btn-submit').click();
    const outcome = await detectSubmissionOutcome(page, before);
    expect(outcome.outcome).toBe('SUBMITTED');

    await page.close();
  }, 90_000);
});

describe('a phone country picker, as Greenhouse actually renders it', () => {
  /**
   * A live run against a project44 posting failed here twice over: "India"
   * matched no option because the labels carry a dial code, and the control
   * afterwards reads "+91", which the verifier called a failed fill.
   */
  it('selects a country whose option label carries the dial code', async () => {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/greenhouse-like.html`, { waitUntil: 'domcontentloaded' });

    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const country = fields.find((f) => /country/i.test(f.label))!;
    expect(country).toBeTruthy();

    await fillField(page, country, 'India');
    expect(await page.inputValue('#phone-country')).toBe('IN');
    await page.close();
  }, 60_000);

  it('counts "+91" as confirmation that India was selected', async () => {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/greenhouse-like.html`, { waitUntil: 'domcontentloaded' });

    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const country = fields.find((f) => /country/i.test(f.label))!;
    await fillField(page, country, 'India');

    const check = await verifyFilled(page, country, 'India');
    expect(check.ok).toBe(true);
    await page.close();
  }, 60_000);

  it('does not let a loose match beat an exact one', async () => {
    // "India" must not select "British Indian Ocean Territory +246".
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/greenhouse-like.html`, { waitUntil: 'domcontentloaded' });

    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const country = fields.find((f) => /country/i.test(f.label))!;
    await fillField(page, country, 'India');
    expect(await page.inputValue('#phone-country')).not.toBe('IO');
    await page.close();
  }, 60_000);

  it('picks the right option ahead of a substring of another', () => {
    const options = [
      { label: 'India +91', value: 'IN' },
      { label: 'British Indian Ocean Territory +246', value: 'IO' },
      { label: 'United States +1', value: 'US' },
      { label: 'Belarus +375', value: 'BY' },
    ];
    expect(bestOption(options, 'India')?.value).toBe('IN');
    expect(bestOption(options, 'United States')?.value).toBe('US');
    // A word-boundary rule, so "us" cannot land on Belarus.
    expect(bestOption(options, 'us')?.value).not.toBe('BY');
    expect(bestOption(options, 'Atlantis')).toBeNull();
  });
});

describe('checkbox groups', () => {
  it('does not change the form when a wanted option is missing', async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <div id="skills">
        <label><input type="checkbox" value="typescript"> TypeScript</label>
        <label><input type="checkbox" value="go" checked> Go</label>
      </div>`);
    const field = {
      id: 'skills', selector: '#skills', kind: 'CHECKBOX_GROUP' as const,
      label: 'Skills', required: false, widget: 'checkbox-group' as const, sensitive: false,
    };
    await expect(fillCheckboxGroup(page, field, ['TypeScript', 'Rust'])).rejects.toThrow('Missing options');
    expect(await page.locator('#skills input[value="go"]').isChecked()).toBe(true);
    expect(await page.locator('#skills input[value="typescript"]').isChecked()).toBe(false);
    await page.close();
  });
});

describe('a board that parses the resume and locks the result', () => {
  /**
   * Roku's board, reproduced. It parses the resume up front, fills the
   * identity fields from it and disables them. A live run spent the full fill
   * timeout on each of First Name, Last Name and Email — sixty seconds — and
   * then reported all three as errors, on fields that were already correct.
   * The email is masked in the markup, which is why a literal comparison is
   * not enough.
   */
  const LOCKED = `
    <form>
      <label for="fn">First Name (required) d1a61ede</label>
      <input id="fn" name="first_name" value="Himani" disabled class="form-control" />
      <label for="em">Email (required) f77dac43</label>
      <input id="em" name="email" type="email" value="h**********8@gmail.com" disabled />
      <label for="ro">Candidate ID</label>
      <input id="ro" name="cid" value="ABC-123" readonly />
      <label for="open">Why us?</label>
      <input id="open" name="why" />
    </form>`;

  const openLocked = async () => {
    const page = await browser.newPage();
    await page.route('**/locked-form', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: `<html><body>${LOCKED}</body></html>` }),
    );
    await page.goto(`${baseUrl}/locked-form`);
    return page;
  };

  it('reports a disabled field as locked instead of trying to type into it', async () => {
    const page = await openLocked();
    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const first = fields.find((f) => /first name/i.test(f.label))!;

    const started = Date.now();
    const state = await inspectControl(page, first);
    // Fast, because it asks rather than waits. The old path burned 20s here.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(state.locked).toBe(true);
    expect(state.current).toBe('Himani');
    await page.close();
  }, 60_000);

  it('treats readonly as locked too, not just disabled', async () => {
    const page = await openLocked();
    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const cid = fields.find((f) => /candidate id/i.test(f.label))!;
    expect((await inspectControl(page, cid)).locked).toBe(true);
    await page.close();
  }, 60_000);

  it('leaves an ordinary field alone', async () => {
    const page = await openLocked();
    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const open = fields.find((f) => /why us/i.test(f.label))!;
    expect((await inspectControl(page, open)).locked).toBe(false);
    await page.close();
  }, 60_000);

  it('recognises a masked value as the one we wanted', () => {
    // The board shows the parsed email with its middle hidden. That is the
    // right address, and calling it wrong sends a good application to a human.
    expect(alreadyHolds('h**********8@gmail.com', 'h.nprasad068@gmail.com')).toBe(true);
    expect(alreadyHolds('Himani', 'Himani')).toBe(true);
    expect(alreadyHolds('h**********8@gmail.com', 'someone.else@gmail.com')).toBe(false);
    // A mask with nothing either side matches everything, so it matches nothing.
    expect(alreadyHolds('****', 'anything')).toBe(false);
    expect(alreadyHolds('h*8@gmail.com', 'xello8@gmail.com')).toBe(false);
    expect(alreadyHolds('', 'Himani')).toBe(false);
  });

  it('strips (required) and the board’s per-render uid out of labels', async () => {
    // "First Name (required) d1a61ede" is what the page really says. The uid
    // changes when the field re-renders, so anything matching a field by its
    // label stops finding it.
    const page = await openLocked();
    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const labels = fields.map((f) => f.label);

    expect(labels).toContain('First Name');
    expect(labels).toContain('Email');
    expect(labels.join(' ')).not.toMatch(/required|d1a61ede|f77dac43/i);
    await page.close();
  }, 60_000);
});

describe('a location that is more specific than the list', () => {
  it('narrows "Bengaluru, Karnataka, India" until the board recognises it', () => {
    const options = [
      { label: 'Bengaluru, India', value: '1' },
      { label: 'San Francisco, United States', value: '2' },
      { label: 'Remote', value: '3' },
    ];
    expect(bestOption(options, 'Bengaluru, Karnataka, India')).toBeNull();
    expect(bestOptionForField({
      label: 'Current location',
      kind: 'SELECT',
      canonicalKey: 'profile.location',
      options,
    }, 'Bengaluru, Karnataka, India')?.value).toBe('1');
    expect(bestOptionForField({
      label: 'Will you now or in the future require sponsorship for a work visa?',
      kind: 'SELECT',
      canonicalKey: 'work_auth.sponsorship_required',
      options: [{ label: 'Yes' }, { label: 'Yes, I need sponsorship' }, { label: 'No' }],
    }, 'Yes, I need sponsorship')).toMatchObject({ label: 'Yes, I need sponsorship' });
    // Narrowing must not become guessing: a city that is not listed stays unmatched.
    expect(bestOption(options, 'Pune, Maharashtra, India')).toBeNull();
  });
});


describe("Lever's custom questions, as jobs.lever.co actually serves them", () => {
  /**
   * A live run against a fampay posting filled almost nothing.
   *
   * Lever's built-in fields wrap their input in a <label>, so an implicit
   * association works and those filled fine. Its custom "card" questions do
   * not: the caption is a sibling <div class="application-label"> with no
   * for=, no id, no aria-label and no placeholder, so nothing standard
   * connects it to the textarea. Every one of them came out with an empty
   * label, which means nothing could match them to the profile or the answer
   * bank - and they are all required.
   */
  it('reads the caption of a card question that has no <label> at all', async () => {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/lever-custom-questions.html`, { waitUntil: 'domcontentloaded' });

    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const labels = fields.map((f) => f.label);

    for (const expected of [
      'Current CTC (Please mention the CTC breakup)',
      'Expected CTC',
      'Notice Period',
      'Current Designation',
    ]) {
      expect(labels, `missing: ${expected}`).toContain(expected);
    }
    // And nothing arrives nameless, which is what made them unanswerable.
    expect(fields.filter((f) => !f.label.trim())).toEqual([]);
    await page.close();
  }, 60_000);

  it('names a multiple-choice card after the question, not its first option', async () => {
    // Every radio is wrapped in its own <label> holding the option text, so
    // the wrapping label names the group "Less than 2 yrs".
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/lever-custom-questions.html`, { waitUntil: 'domcontentloaded' });

    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const group = fields.find((f) => f.widget === 'radio-group');

    expect(group).toBeTruthy();
    expect(group!.label).toBe('Years of Exp');
    expect(group!.options?.map((o) => o.label)).toEqual([
      'Less than 2 yrs',
      '3yrs - 4yrs',
      '5yrs - 6yrs',
      '7 yrs - 9 yrs',
      '10yrs - 13 yrs',
      '14+ yrs',
    ]);
    await page.close();
  }, 60_000);

  it('still reads the built-in fields, and keeps the two "current company" apart', async () => {
    // Lever asks for the employer twice - once as a built-in field and once as
    // a card question - and they differ only by case. Filling one must not
    // resolve to the other.
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/lever-custom-questions.html`, { waitUntil: 'domcontentloaded' });

    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const both = fields.filter((f) => /current company/i.test(f.label));

    expect(both).toHaveLength(2);
    expect(new Set(both.map((f) => f.name))).toEqual(new Set(['org', 'cards[38109191][field3]']));

    expect(fields.find((f) => f.name === 'name')?.label).toBe('Full name');
    expect(fields.find((f) => f.name === 'urls[LinkedIn]')?.label).toBe('LinkedIn URL');
    expect(fields.find((f) => f.name === 'urls[GitHub]')?.required).toBe(false);
    await page.close();
  }, 60_000);
});

describe('button dropdowns (input[type="button"] with aria-haspopup)', () => {
  /**
   * Revolut and similar sites use <input type="button" aria-haspopup="listbox">
   * for dropdowns instead of <select> or react-select. These were not being
   * extracted because the selector only looked for <button> elements.
   */
  it('extracts input[type="button"] dropdowns with aria-haspopup', async () => {
    const page = await open('button-dropdown.html');
    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const byLabel = (needle: string) =>
      fields.find((f) => f.label.toLowerCase().includes(needle.toLowerCase()));

    const country = byLabel('current country');
    expect(country).toBeTruthy();
    expect(country?.widget).toBe('workday-dropdown');
    expect(country?.kind).toBe('SELECT');

    const location = byLabel('preferred work locations');
    expect(location).toBeTruthy();
    expect(location?.widget).toBe('workday-dropdown');
    expect(location?.kind).toBe('SELECT');

    await page.close();
  }, 60_000);
});

describe('Workday button dropdowns (PayPal My Information shapes)', () => {
  /**
   * PayPal's Workday step: a <button aria-haspopup="listbox">, a companion
   * value input beside it, and the open menu portalled to <body> as
   * role=menu of menuItems. The handler used to wait for a page-global
   * role=listbox of role=options, which this widget never renders - so
   * State stood at "Select One" while a manually picked Mobile stuck.
   */
  const fieldOf = async (page: Page, needle: string) => {
    const fields = await extractFields(page, { harvestComboboxOptions: false });
    const field = fields.find((f) => f.label.toLowerCase().includes(needle.toLowerCase()));
    expect(field, `missing field ${needle}`).toBeTruthy();
    return field!;
  };

  it('extracts Phone Device Type, State and Region as workday-dropdowns, once each', async () => {
    const page = await open('workday-dropdowns.html');
    const fields = await extractFields(page, { harvestComboboxOptions: false });
    for (const label of ['Phone Device Type', 'State', 'Region']) {
      const matches = fields.filter((f) => f.label.toLowerCase().includes(label.toLowerCase()));
      expect(matches, label).toHaveLength(1);
      expect(matches[0]).toMatchObject({ widget: 'workday-dropdown', kind: 'SELECT' });
    }
    await page.close();
  }, 60_000);

  it('keeps the Mobile Phone Device Type selection (PayPal, regression)', async () => {
    const page = await open('workday-dropdowns.html');
    const field = await fieldOf(page, 'Phone Device Type');
    await fillField(page, field, 'Mobile');
    const check = await verifyFilled(page, field, 'Mobile');
    expect(check.ok).toBe(true);
    expect(check.actual).toBe('mobile');
    expect(await page.locator('#phoneNumber--phoneType').innerText()).toBe('Mobile');
    await page.close();
  }, 60_000);

  it('picks State by searching the opened menu, which lists only after typing', async () => {
    const page = await open('workday-dropdowns.html');
    const field = await fieldOf(page, 'State');
    await fillField(page, field, 'Karnataka');
    const check = await verifyFilled(page, field, 'Karnataka');
    expect(check.ok).toBe(true);
    expect(check.actual).toBe('karnataka');
    await page.close();
  }, 60_000);

  it('picks from a listbox that appears only after typing beside the button', async () => {
    const page = await open('workday-dropdowns.html');
    const field = await fieldOf(page, 'Region');
    await fillField(page, field, 'South');
    const check = await verifyFilled(page, field, 'South');
    expect(check.ok).toBe(true);
    await page.close();
  }, 60_000);

  it('handles dropdown that requires multiple opening strategies', async () => {
    const page = await open('workday-dropdowns.html');
    const field = await fieldOf(page, 'Phone Device Type');
    // This test verifies the retry logic with different opening strategies
    await fillField(page, field, 'Mobile');
    const check = await verifyFilled(page, field, 'Mobile');
    expect(check.ok).toBe(true);
    await page.close();
  }, 60_000);
});
