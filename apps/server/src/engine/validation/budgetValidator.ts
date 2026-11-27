import { prisma } from '../../lib/db.js';
import { config } from '../../lib/config.js';
import type { ValidationResult } from './types.js';

/**
 * Validate application budget for the current time window.
 */
export async function validateApplicationBudget(profileId: string): Promise<ValidationResult> {
  const now = new Date();

  // Check daily budget
  if (config.maxApplicationsPerDay > 0) {
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

    const dailyCount = await prisma.application.count({
      where: {
        profileId,
        status: 'SUBMITTED',
        submittedAt: { gte: dayStart, lt: dayEnd },
      },
    });

    if (dailyCount >= config.maxApplicationsPerDay) {
      return {
        passed: false,
        category: 'BUDGET',
        reason: `Daily application limit reached (${dailyCount}/${config.maxApplicationsPerDay})`,
        context: { window: 'DAILY', count: dailyCount, limit: config.maxApplicationsPerDay },
      };
    }
  }

  // Check weekly budget
  if (config.maxApplicationsPerWeek > 0) {
    const weekStart = new Date(now);
    weekStart.setDate(now.getDate() - now.getDay()); // Start of week (Sunday)
    weekStart.setHours(0, 0, 0, 0);

    const weeklyCount = await prisma.application.count({
      where: {
        profileId,
        status: 'SUBMITTED',
        submittedAt: { gte: weekStart },
      },
    });

    if (weeklyCount >= config.maxApplicationsPerWeek) {
      return {
        passed: false,
        category: 'BUDGET',
        reason: `Weekly application limit reached (${weeklyCount}/${config.maxApplicationsPerWeek})`,
        context: { window: 'WEEKLY', count: weeklyCount, limit: config.maxApplicationsPerWeek },
      };
    }
  }

  // Check monthly budget
  if (config.maxApplicationsPerMonth > 0) {
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const monthlyCount = await prisma.application.count({
      where: {
        profileId,
        status: 'SUBMITTED',
        submittedAt: { gte: monthStart },
      },
    });

    if (monthlyCount >= config.maxApplicationsPerMonth) {
      return {
        passed: false,
        category: 'BUDGET',
        reason: `Monthly application limit reached (${monthlyCount}/${config.maxApplicationsPerMonth})`,
        context: { window: 'MONTHLY', count: monthlyCount, limit: config.maxApplicationsPerMonth },
      };
    }
  }

  return {
    passed: true,
    category: 'BUDGET',
    reason: 'Application budget within limits',
    context: {
      dailyLimit: config.maxApplicationsPerDay,
      weeklyLimit: config.maxApplicationsPerWeek,
      monthlyLimit: config.maxApplicationsPerMonth,
    },
  };
}

/**
 * Get application budget status for a profile.
 */
export async function getApplicationBudgetStatus(profileId: string) {
  const now = new Date();

  // Daily
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const dailyCount = await prisma.application.count({
    where: {
      profileId,
      status: 'SUBMITTED',
      submittedAt: { gte: dayStart, lt: dayEnd },
    },
  });

  // Weekly
  const weekStart = new Date(now);
  weekStart.setDate(now.getDate() - now.getDay());
  weekStart.setHours(0, 0, 0, 0);
  const weeklyCount = await prisma.application.count({
    where: {
      profileId,
      status: 'SUBMITTED',
      submittedAt: { gte: weekStart },
    },
  });

  // Monthly
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthlyCount = await prisma.application.count({
    where: {
      profileId,
      status: 'SUBMITTED',
      submittedAt: { gte: monthStart },
    },
  });

  return {
    daily: { count: dailyCount, limit: config.maxApplicationsPerDay, remaining: Math.max(0, config.maxApplicationsPerDay - dailyCount) },
    weekly: { count: weeklyCount, limit: config.maxApplicationsPerWeek, remaining: Math.max(0, config.maxApplicationsPerWeek - weeklyCount) },
    monthly: { count: monthlyCount, limit: config.maxApplicationsPerMonth, remaining: Math.max(0, config.maxApplicationsPerMonth - monthlyCount) },
  };
}
