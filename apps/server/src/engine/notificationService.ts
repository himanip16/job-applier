/**
 * Notification service for stuck applications.
 *
 * Sends instant notifications when applications get stuck (NEEDS_HUMAN, SET_ASIDE, CAPTCHA).
 * Uses desktop notifications if available, otherwise writes to stdout.
 */

import { bus } from '../lib/events.js';

const STUCK_STATUSES = new Set(['NEEDS_HUMAN', 'SET_ASIDE']);
const CAPTCHA_KEYWORDS = new Set(['captcha', 'challenge', 'verification']);

/**
 * Initialize the notification service to listen for stuck applications.
 */
export function initNotificationService(): void {
  bus.on('event', async (evt) => {
    // Check if this is a status change event indicating the application is stuck
    if (evt.type === 'STATUS') {
      const status = (evt.data as { status?: string })?.status;
      if (status && STUCK_STATUSES.has(status)) {
        await sendNotification(evt.applicationId, status, evt.message);
      }
    }

    // Check for CAPTCHA or challenge in any event
    if (evt.message) {
      const lowerMessage = evt.message.toLowerCase();
      if (Array.from(CAPTCHA_KEYWORDS).some((keyword: string) => lowerMessage.includes(keyword))) {
        await sendNotification(evt.applicationId, 'CAPTCHA', evt.message);
      }
    }

    // Check for BLOCKED events
    if (evt.type === 'BLOCKED') {
      await sendNotification(evt.applicationId, 'BLOCKED', evt.message);
    }

    // An application the sweep parked after waiting too long for a human.
    if (evt.type === 'PARKED') {
      await sendNotification(evt.applicationId, 'NEEDS_HUMAN', evt.message);
    }
  });
}

/** Escape for an AppleScript string literal. */
const appleScriptString = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ');

/**
 * Send a notification about a stuck application.
 */
async function sendNotification(applicationId: string, reason: string, message: string): Promise<void> {
  const timestamp = new Date().toISOString();
  const notification = `[${timestamp}] Application ${applicationId} needs attention: ${reason}`;

  // Always write to stdout for visibility
  process.stdout.write(`\x07${notification}\n${message}\n`);

  // Try to send desktop notification if available
  try {
    const { execFile } = await import('child_process');
    // Arguments, never a shell string: the reason can contain quotes or text
    // copied from an employer's page.
    if (process.platform === 'darwin') {
      const script = `display notification "${appleScriptString(message)}" with title "Job Application ${appleScriptString(reason)}"`;
      execFile('osascript', ['-e', script], () => {});
    } else if (process.platform === 'linux' && process.env.DISPLAY) {
      execFile('notify-send', [`Job Application ${reason}`, message], () => {});
    }
  } catch (err) {
    // Silently fail if desktop notifications are not available
  }
}
