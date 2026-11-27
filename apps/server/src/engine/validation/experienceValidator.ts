import type { ValidationResult } from './types.js';

/**
 * Validate experience requirements against candidate experience.
 */
export async function validateExperience(
  profile: { yearsOfExperience?: number | null },
  job: { experienceMin?: number | null; experienceMax?: number | null },
): Promise<ValidationResult> {
  // If job has no experience requirements, skip validation
  if (!job.experienceMin && !job.experienceMax) {
    return {
      passed: true,
      category: 'EXPERIENCE',
      reason: 'Job experience requirements not specified - skipping validation',
    };
  }

  // If profile has no experience data, skip validation with a warning
  if (profile.yearsOfExperience === null || profile.yearsOfExperience === undefined) {
    return {
      passed: true,
      category: 'EXPERIENCE',
      reason: 'Candidate experience not set - skipping validation (please update profile)',
    };
  }

  // Check if candidate has less than minimum required experience
  if (job.experienceMin && profile.yearsOfExperience < job.experienceMin) {
    return {
      passed: false,
      category: 'EXPERIENCE',
      reason: `Candidate experience (${profile.yearsOfExperience} years) is below minimum required (${job.experienceMin} years)`,
      context: { candidateExperience: profile.yearsOfExperience, jobExperienceMin: job.experienceMin, jobExperienceMax: job.experienceMax },
    };
  }

  // Check if candidate has significantly more than maximum required experience (more than 50%)
  if (job.experienceMax && profile.yearsOfExperience > job.experienceMax * 1.5) {
    return {
      passed: false,
      category: 'EXPERIENCE',
      reason: `Candidate experience (${profile.yearsOfExperience} years) is significantly above maximum required (${job.experienceMax} years)`,
      context: { candidateExperience: profile.yearsOfExperience, jobExperienceMin: job.experienceMin, jobExperienceMax: job.experienceMax },
    };
  }

  return {
    passed: true,
    category: 'EXPERIENCE',
    reason: 'Candidate experience meets requirements',
    context: { candidateExperience: profile.yearsOfExperience, jobExperienceMin: job.experienceMin, jobExperienceMax: job.experienceMax },
  };
}
