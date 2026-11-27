import type { ValidationResult } from './types.js';

/**
 * Validate salary expectations against job salary range.
 */
export async function validateSalary(
  profile: { expectedCTC?: string | null },
  job: { salaryMin?: number | null; salaryMax?: number | null },
): Promise<ValidationResult> {
  // If job has no salary range, skip validation
  if (!job.salaryMin && !job.salaryMax) {
    return {
      passed: true,
      category: 'SALARY',
      reason: 'Job salary range not specified - skipping validation',
    };
  }

  // If profile has no salary expectation, skip validation
  if (!profile.expectedCTC) {
    return {
      passed: true,
      category: 'SALARY',
      reason: 'No salary expectation set - skipping validation',
    };
  }

  // Parse expected CTC (assume it's a number or string with numbers)
  const expectedSalaryMatch = profile.expectedCTC.match(/[\d,]+/);
  if (!expectedSalaryMatch) {
    return {
      passed: true,
      category: 'SALARY',
      reason: 'Could not parse salary expectation - skipping validation',
    };
  }

  const expectedSalary = parseInt(expectedSalaryMatch[0].replace(/,/g, ''), 10);

  // Check if expected salary is below job minimum
  if (job.salaryMin && expectedSalary < job.salaryMin) {
    return {
      passed: false,
      category: 'SALARY',
      reason: `Expected salary (${expectedSalary}) is below job minimum (${job.salaryMin})`,
      context: { expectedSalary, jobSalaryMin: job.salaryMin, jobSalaryMax: job.salaryMax },
    };
  }

  // Check if expected salary is significantly above job maximum (more than 20%)
  if (job.salaryMax && expectedSalary > job.salaryMax * 1.2) {
    return {
      passed: false,
      category: 'SALARY',
      reason: `Expected salary (${expectedSalary}) is significantly above job maximum (${job.salaryMax})`,
      context: { expectedSalary, jobSalaryMin: job.salaryMin, jobSalaryMax: job.salaryMax },
    };
  }

  return {
    passed: true,
    category: 'SALARY',
    reason: 'Salary expectations are within acceptable range',
    context: { expectedSalary, jobSalaryMin: job.salaryMin, jobSalaryMax: job.salaryMax },
  };
}
