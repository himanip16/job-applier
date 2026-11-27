import { prisma } from '../lib/db.js';
import { config } from '../lib/config.js';
import { logger } from '../lib/logger.js';

/**
 * Check if the emergency kill switch is active.
 */
export async function isEmergencyKillSwitchActive(): Promise<boolean> {
  if (config.emergencyKillSwitchEnabled) {
    return true;
  }

  const killSwitch = await prisma.emergencyKillSwitch.findFirst();
  return killSwitch?.enabled ?? false;
}

/**
 * Toggle the emergency kill switch.
 */
export async function toggleEmergencyKillSwitch(
  enabled: boolean,
  enabledBy?: string,
  reason?: string,
): Promise<void> {
  await prisma.emergencyKillSwitch.upsert({
    where: { id: 'default' },
    create: {
      id: 'default',
      enabled,
      enabledBy,
      reason,
      enabledAt: enabled ? new Date() : null,
    },
    update: {
      enabled,
      enabledBy,
      reason,
      enabledAt: enabled ? new Date() : null,
    },
  });

  logger.info(
    { enabled, enabledBy, reason },
    '[kill-switch] Emergency kill switch toggled',
  );
}
