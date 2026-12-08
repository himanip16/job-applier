import { prisma } from '../../lib/db.js';
import { config } from '../../lib/config.js';
import { logger, createProfileLogger } from '../../lib/logger.js';
import { isEmergencyKillSwitchActive } from '../killSwitch.js';
import { recordValidationResults } from '../validationRecorder.js';
import { validateLocation } from './locationValidator.js';
import { validateWorkMode } from './workModeValidator.js';
import { validateSalary } from './salaryValidator.js';
import { validateExperience } from './experienceValidator.js';
import { validateCompanyLimit } from './companyLimitValidator.js';
import { validateApplicationBudget } from './budgetValidator.js';
import type { ValidationResult, ValidationReport } from './types.js';

/**
 * Validate all application eligibility checks.
 *
 * Runs all configured validation checks and returns a comprehensive report.
 * @param skipValidation - If true, runs validation but doesn't block (for manual applications)
 */
export async function validateApplicationEligibility(
  profileId: string,
  job: {
    id?: string;
    url: string;
    company: string;
    title: string;
    location?: string | null;
    descriptionText?: string | null;
    workMode?: 'ON_SITE' | 'HYBRID' | 'REMOTE' | null;
    salaryMin?: number | null;
    salaryMax?: number | null;
    experienceMin?: number | null;
    experienceMax?: number | null;
  },
  leadId?: string,
  applicationId?: string,
  skipValidation: boolean = false,
): Promise<ValidationReport> {
  const results: ValidationResult[] = [];
  const profileLogger = createProfileLogger(profileId, 'unknown');

  // Check emergency kill switch first
  const killSwitchActive = await isEmergencyKillSwitchActive();
  if (killSwitchActive) {
    results.push({
      passed: false,
      category: 'EMERGENCY_KILL_SWITCH',
      reason: 'Emergency kill switch is active - all applications are blocked',
    });
    return {
      allPassed: false,
      results,
      blockedByKillSwitch: true,
      isDryRun: config.dryRunMode,
    };
  }

  // Check if dry-run mode is enabled
  if (config.dryRunMode) {
    profileLogger.info('[validation] Dry-run mode enabled - will simulate applications');
  }

  // Fetch profile with all relevant fields
  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: {
      id: true,
      city: true,
      region: true,
      country: true,
      preferredLocation: true,
      preferredWorkMode: true,
      willingToRelocate: true,
      yearsOfExperience: true,
      currentCTC: true,
      expectedCTC: true,
    },
  });

  if (!profile) {
    results.push({
      passed: false,
      category: 'PROFILE_NOT_FOUND',
      reason: 'Profile not found',
    });
    return {
      allPassed: false,
      results,
      blockedByKillSwitch: false,
      isDryRun: config.dryRunMode,
    };
  }

  // Location validation
  if (config.validateLocation) {
    const locationResult = await validateLocation(profile, job);
    results.push(locationResult);
  }

  // Work-mode validation
  if (config.validateWorkMode) {
    const workModeResult = await validateWorkMode(profile, job);
    results.push(workModeResult);
  }

  // Salary validation
  if (config.validateSalary) {
    const salaryResult = await validateSalary(profile, job);
    results.push(salaryResult);
  }

  // Experience validation
  if (config.validateExperience) {
    const experienceResult = await validateExperience(profile, job);
    results.push(experienceResult);
  }

  // Budget validation
  const budgetResult = await validateApplicationBudget(profileId);
  results.push(budgetResult);

  // Company limit validation
  const companyLimitResult = await validateCompanyLimit(profileId, job.company);
  // If behavior is 'warn' and validation failed, override to pass but keep the reason
  if (!companyLimitResult.passed && config.companyLimitBehavior === 'warn') {
    companyLimitResult.passed = true;
    companyLimitResult.reason = `[WARN] ${companyLimitResult.reason}`;
  }
  results.push(companyLimitResult);

  // Record all validation results in the database
  await recordValidationResults(profileId, job.id, leadId, applicationId, results);

  const allPassed = results.every((r) => r.passed);

  if (!allPassed) {
    const failures = results.filter((r) => !r.passed);
    profileLogger.warn(
      { failures: failures.map((f) => ({ category: f.category, reason: f.reason })) },
      '[validation] Application validation failed',
    );
  }

  // If skipValidation is true, treat as passed regardless of actual results
  // This allows manual applications to proceed even if they don't match preferences
  const effectiveAllPassed = skipValidation ? true : allPassed;

  return {
    allPassed: effectiveAllPassed,
    results,
    blockedByKillSwitch: false,
    isDryRun: config.dryRunMode,
  };
}

// Re-export types and other utilities
export type { ValidationResult, ValidationReport } from './types.js';
export { validateApplicationBudget, getApplicationBudgetStatus } from './budgetValidator.js';
export { isEmergencyKillSwitchActive, toggleEmergencyKillSwitch } from '../killSwitch.js';
