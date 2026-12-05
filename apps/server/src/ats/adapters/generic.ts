import type { Page } from 'playwright';
import { fileHint, type PageOrFrame } from '../types.js';
import type { AtsAdapter, JobMeta, SubmitResult } from '../types.js';
import { extractFields } from '../../browser/extract.js';
import { openApplicationForm } from '../../browser/openForm.js';

/**
 * Fallback for anything unrecognised: a company's own careers page, a smaller
 * ATS, a WordPress form.
 *
 * There is no site knowledge here at all - it reads whatever form is on the
 * page and lets the resolver work off labels. Success rate is materially lower
 * than the named adapters, so the runner always routes these through review
 * before submitting.
 */
export const genericAdapter: AtsAdapter = {
  id: 'generic',

  matches() {
    return true;
  },

  async openApplicationForm(page, url) {
    await openApplicationForm(page, url);
  },

  async readJobMeta(scope): Promise<JobMeta> {
    return scope.evaluate(() => {
      const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
      const host = location.hostname.replace(/^(www|jobs|careers|apply)\./, '').split('.')[0] ?? 'Unknown';
      return {
        title: clean(document.querySelector('h1')?.textContent) || clean(document.title),
        company:
          clean(document.querySelector('meta[property="og:site_name"]')?.getAttribute('content')) ||
          host,
        location: undefined,
        descriptionText: clean(document.querySelector('main, article, body')?.textContent).slice(0, 30000),
      };
    });
  },

  async extractForm(scope) {
    return extractFields(scope as Page, { harvestComboboxOptions: true });
  },

  fileInputs(fields) {
    const files = fields.filter((f) => f.kind === 'FILE');
    return {
      resume: files.find((f) => /resume|cv/i.test(fileHint(f))) ?? files[0],
      coverLetter: files.find((f) => /cover/i.test(fileHint(f))),
    };
  },

  async submit(scope): Promise<SubmitResult> {
    const byRole = scope.getByRole('button', { name: /submit|send application|apply now/i });
    if (await byRole.count()) {
      await byRole.first().click();
      return { outcome: 'UNKNOWN', detail: 'Submit clicked, awaiting confirmation' };
    }
    await scope.locator('form button[type="submit"], form input[type="submit"]').first().click();
    return { outcome: 'UNKNOWN', detail: 'Submit clicked, awaiting confirmation' };
  },

  notes: [
    'No site-specific knowledge: fields are matched purely on their labels.',
    'Always routed through review before submit, whatever your global setting says.',
  ],
};
