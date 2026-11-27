import { prisma } from '../../lib/db.js';
import type { ValidationResult } from './types.js';

/**
 * Validate company-specific application limits.
 *
 * Checks if the profile has exceeded the company's application limit within the configured time window.
 */
export async function validateCompanyLimit(
  profileId: string,
  companyName: string,
): Promise<ValidationResult> {
  // Find company by name (case-insensitive match)
  const company = await prisma.company.findFirst({
    where: {
      name: {
        equals: companyName,
        mode: 'insensitive',
      },
    },
    include: {
      applicationLimits: true,
    },
  });

  // If no company record or no limit configured, skip validation
  if (!company || !company.applicationLimits || company.applicationLimits.length === 0) {
    return {
      passed: true,
      category: 'COMPANY_LIMIT',
      reason: 'No company limit configured - skipping validation',
    };
  }

  const limit = company.applicationLimits[0];
  if (!limit) {
    return {
      passed: true,
      category: 'COMPANY_LIMIT',
      reason: 'No company limit configured - skipping validation',
    };
  }

  // If maxApplications is null, no limit is set
  if (limit.maxApplications === null) {
    return {
      passed: true,
      category: 'COMPANY_LIMIT',
      reason: 'Company limit not set - skipping validation',
    };
  }

  // Calculate the time window
  const windowStart = new Date();
  windowStart.setDate(windowStart.getDate() - limit.windowDays);

  // Count applications to this company within the time window
  const applicationCount = await prisma.application.count({
    where: {
      profileId,
      job: {
        company: {
          equals: companyName,
          mode: 'insensitive',
        },
      },
      status: 'SUBMITTED',
      submittedAt: { gte: windowStart },
    },
  });

  // Check if limit is exceeded
  if (applicationCount >= limit.maxApplications) {
    return {
      passed: false,
      category: 'COMPANY_LIMIT',
      reason: `Company limit reached for ${companyName}: ${applicationCount}/${limit.maxApplications} applications in the last ${limit.windowDays} days`,
      context: {
        companyName,
        count: applicationCount,
        limit: limit.maxApplications,
        windowDays: limit.windowDays,
      },
    };
  }

  return {
    passed: true,
    category: 'COMPANY_LIMIT',
    reason: `Company limit not exceeded: ${applicationCount}/${limit.maxApplications} applications in the last ${limit.windowDays} days`,
    context: {
      companyName,
      count: applicationCount,
      limit: limit.maxApplications,
      windowDays: limit.windowDays,
    },
  };
}
