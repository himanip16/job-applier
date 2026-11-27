import type { Page } from 'playwright';
import { screenshot, saveDom } from '../browser/session.js';
import { artifact } from './runLog.js';

/**
 * Capture screenshots and DOM snapshots at key points in the submission process.
 * These artifacts are useful for debugging and auditing.
 */
export async function captureFilledForm(
  applicationId: string,
  page: Page,
): Promise<void> {
  await artifact(
    applicationId,
    'screenshot',
    'filled',
    await screenshot(page, applicationId, 'filled'),
  );
  await artifact(
    applicationId,
    'dom',
    'filled-dom',
    await saveDom(page, applicationId, 'filled'),
  );
}

export async function captureAfterSubmit(
  applicationId: string,
  page: Page,
): Promise<void> {
  await artifact(
    applicationId,
    'screenshot',
    'after-submit',
    await screenshot(page, applicationId, 'after-submit'),
  );
}
