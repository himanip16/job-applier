import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';

// Run against a running web app; all API calls are intercepted, with no real
// accounts, database writes, discovery, or application submissions involved.
// WEB_TEST_URL=http://localhost:3001 pnpm --filter @ja/server exec vitest run test/webNavigation.test.ts
const url = process.env.WEB_TEST_URL;
describe.skipIf(!url)('shared authentication during navigation', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined,
    });
  });
  afterAll(async () => { await browser?.close(); });

  async function mockApi(page: Page) {
    let authCalls = 0;
    let signedIn = true;
    let release: (() => void) | undefined;
    let pending: Promise<void> | undefined;
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/auth/me') {
        authCalls++;
        await pending;
        await route.fulfill({ json: {
          user: signedIn ? { id: 'test', email: 'test@example.com' } : null,
          profile: null, hasAccounts: true,
        } });
      } else {
        await route.fulfill({ json: path === '/api/answers' ? { answers: [] } : { ok: true, profile: null } });
      }
    });
    return {
      calls: () => authCalls,
      signOut: () => { signedIn = false; },
      hold: () => { pending = new Promise<void>((resolve) => { release = resolve; }); },
      release: () => { release?.(); pending = undefined; },
    };
  }

  it('shares the initial auth call and renders navigation before revalidation finishes', async () => {
    const page = await browser.newPage();
    const api = await mockApi(page);
    try {
      await page.goto(url!);
      await page.getByRole('heading', { name: 'Create your profile' }).waitFor();
      expect(api.calls()).toBe(1);
      api.hold();
      await page.getByRole('link', { name: 'Answer Library' }).click();
      await page.getByRole('heading', { name: 'Answers', exact: true }).waitFor();
      await expect.poll(api.calls).toBe(2);
      // The page remains usable while auth is still pending, and completing
      // revalidation must not remount it and erase an in-progress edit.
      await page.getByRole('button', { name: 'Add question', exact: true }).click();
      const draft = page.getByPlaceholder('Question, as a form would ask it');
      await draft.fill('Keep this draft');
      const response = page.waitForResponse('**/api/auth/me');
      api.release();
      await response;
      expect(await draft.inputValue()).toBe('Keep this draft');
      expect(api.calls()).toBe(2);
    } finally {
      api.release();
      await page.close();
    }
  });

  it('redirects when navigation discovers that the session ended', async () => {
    const page = await browser.newPage();
    const api = await mockApi(page);
    try {
      await page.goto(url!);
      await page.getByRole('heading', { name: 'Create your profile' }).waitFor();
      api.signOut();
      await page.getByRole('link', { name: 'Answer Library' }).click();
      await page.waitForURL('**/signin?next=%2Fanswers');
      await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
    } finally { await page.close(); }
  });

  it('lets signed-out users reach password recovery', async () => {
    const page = await browser.newPage();
    const api = await mockApi(page);
    api.signOut();
    try {
      const authResponse = page.waitForResponse('**/api/auth/me');
      await page.goto(`${url}/reset-request`);
      await authResponse;
      await page.locator('input[type="email"]').waitFor();
      expect(new URL(page.url()).pathname).toBe('/reset-request');
      expect(api.calls()).toBe(1);
    } finally { await page.close(); }
  });
});
