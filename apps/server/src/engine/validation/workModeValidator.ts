import type { ValidationResult } from './types.js';

/**
 * Validate work mode against profile preferences.
 */
export async function validateWorkMode(
  profile: { preferredWorkMode?: 'ON_SITE' | 'HYBRID' | 'REMOTE' | null },
  job: { workMode?: 'ON_SITE' | 'HYBRID' | 'REMOTE' | null; location?: string | null },
): Promise<ValidationResult> {
  // If job has no work mode specified, skip validation
  if (!job.workMode) {
    // Try to infer from location string
    if (job.location) {
      const locationLower = job.location.toLowerCase();
      if (locationLower.includes('remote')) {
        return {
          passed: true,
          category: 'WORK_MODE',
          reason: 'Job appears to be remote (inferred from location)',
        };
      }
    }
    return {
      passed: true,
      category: 'WORK_MODE',
      reason: 'Job work mode not specified - skipping validation',
    };
  }

  // If profile has no work mode preference, skip validation
  if (!profile.preferredWorkMode) {
    return {
      passed: true,
      category: 'WORK_MODE',
      reason: 'No work mode preference set - skipping validation',
    };
  }

  // Work mode compatibility matrix
  const compatibleModes: Record<string, string[]> = {
    ON_SITE: ['ON_SITE', 'HYBRID'],
    HYBRID: ['HYBRID', 'REMOTE', 'ON_SITE'],
    REMOTE: ['REMOTE', 'HYBRID'],
  };

  const allowedModes = compatibleModes[profile.preferredWorkMode] || [];

  if (allowedModes.includes(job.workMode)) {
    return {
      passed: true,
      category: 'WORK_MODE',
      reason: `Job work mode (${job.workMode}) is compatible with candidate preference (${profile.preferredWorkMode})`,
      context: { jobWorkMode: job.workMode, preferredWorkMode: profile.preferredWorkMode },
    };
  }

  return {
    passed: false,
    category: 'WORK_MODE',
    reason: `Job work mode (${job.workMode}) is not compatible with candidate preference (${profile.preferredWorkMode})`,
    context: { jobWorkMode: job.workMode, preferredWorkMode: profile.preferredWorkMode },
  };
}
