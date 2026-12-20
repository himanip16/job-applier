import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDropdownWithStrategies, waitForListbox, verifySelection } from '../src/browser/fill/dropdownHelpers.js';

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

describe('dropdown helpers - enhanced handling', () => {
  it('opens dropdown using click strategy', async () => {
    const page = await open('workday-dropdowns.html');
    const button = page.locator('#phoneNumber--phoneType');

    const { opened, strategy } = await openDropdownWithStrategies(page, button, ['click']);
    expect(opened).toBe(true);
    expect(strategy).toBe('click');

    await page.close();
  }, 30_000);

  it('opens dropdown with at least one successful strategy', async () => {
    const page = await open('workday-dropdowns.html');
    const button = page.locator('#phoneNumber--phoneType');

    // Test that multiple strategies are tried and at least one succeeds
    const { opened, strategy } = await openDropdownWithStrategies(page, button, ['click', 'arrowDown', 'space']);
    expect(opened).toBe(true);
    expect(['click', 'arrowDown', 'space']).toContain(strategy);

    await page.close();
  }, 30_000);

  it('waits for listbox with exponential backoff', async () => {
    const page = await open('workday-dropdowns.html');
    const button = page.locator('#phoneNumber--phoneType');
    await button.click();

    const roots = [
      page.locator('[role="listbox"]:visible'),
      page.locator('[role="menu"]:visible'),
      page.locator('[data-automation-id="menu"]:visible'),
    ];

    const appeared = await waitForListbox(page, roots, 5_000);
    expect(appeared).toBe(true);

    await page.close();
  }, 30_000);

  it('verifies selection using multiple methods', async () => {
    const page = await open('workday-dropdowns.html');
    const button = page.locator('#phoneNumber--phoneType');

    // First, manually select an option
    await button.click();
    await page.locator('[role="menuitem"]:visible').filter({ hasText: 'Mobile' }).click();
    await page.waitForTimeout(300);

    const verification = await verifySelection(page, button, 'Mobile', 5, 150);
    expect(verification.success).toBe(true);
    expect(['inputValue', 'buttonText', 'companionInput']).toContain(verification.method);

    await page.close();
  }, 30_000);

  it('handles delayed listbox rendering', async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <button id="delayedDropdown" aria-haspopup="listbox" aria-expanded="false">Select One</button>
      <div id="menu" role="listbox" hidden>
        <div role="option">Option 1</div>
        <div role="option">Option 2</div>
      </div>
      <script>
        const btn = document.getElementById('delayedDropdown');
        const menu = document.getElementById('menu');
        btn.addEventListener('click', () => {
          setTimeout(() => {
            menu.hidden = false;
            btn.setAttribute('aria-expanded', 'true');
          }, 500); // 500ms delay
        });
      </script>
    `);

    const button = page.locator('#delayedDropdown');
    await button.click();

    const roots = [page.locator('[role="listbox"]:visible')];
    const appeared = await waitForListbox(page, roots, 2_000);
    expect(appeared).toBe(true);

    await page.close();
  }, 30_000);

  it('returns false when listbox never appears', async () => {
    const page = await browser.newPage();
    await page.setContent(`
      <button id="noDropdown" aria-haspopup="listbox" aria-expanded="false">Select One</button>
    `);

    const button = page.locator('#noDropdown');
    await button.click();

    const roots = [page.locator('[role="listbox"]:visible')];
    const appeared = await waitForListbox(page, roots, 1_000);
    expect(appeared).toBe(false);

    await page.close();
  }, 30_000);
});
