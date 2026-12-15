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
  });
}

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
    // Check if we're in a terminal that supports desktop notifications
    if (process.env.DISPLAY || process.platform === 'darwin') {
      // On macOS, use osascript for desktop notifications
      if (process.platform === 'darwin') {
        const { exec } = await import('child_process');
        exec(`osascript -e 'display notification "${message}" with title "Job Application ${reason}"'`, (err) => {
          if (err) {
            // Silently fail if osascript is not available
          }
        });
      }
      // On Linux, try notify-send
      else if (process.platform === 'linux') {
        const { exec } = await import('child_process');
        exec(`notify-send "Job Application ${reason}" "${message}"`, (err) => {
          if (err) {
            // Silently fail if notify-send is not available
          }
        });
      }
    }
  } catch (err) {
    // Silently fail if desktop notifications are not available
  }
}
