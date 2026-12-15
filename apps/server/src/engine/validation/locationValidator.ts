import { countryFromText } from '@ja/shared';
import { openToIndia } from '../../discovery/leadCleanup.js';
import type { ValidationResult } from './types.js';

/**
 * Validate job location against profile preferences.
 */
export async function validateLocation(
  profile: {
    city?: string | null;
    region?: string | null;
    country?: string | null;
    preferredLocation?: string | null;
    willingToRelocate: boolean;
  },
  job: { location?: string | null; descriptionText?: string | null },
): Promise<ValidationResult> {
  // If job has no location specified, skip validation
  if (!job.location) {
    return {
      passed: true,
      category: 'LOCATION',
      reason: 'Job location not specified - skipping validation',
    };
  }

  // If profile has no preferred location set, skip validation
  if (!profile.preferredLocation) {
    return {
      passed: true,
      category: 'LOCATION',
      reason: 'No preferred location set - skipping validation',
    };
  }

  const jobLocationLower = job.location.toLowerCase();
  const preferredLocationLower = profile.preferredLocation.toLowerCase();

  // Check if job is remote (candidate's preferred location doesn't matter)
  if (jobLocationLower.includes('remote')) {
    // "Remote - Colombia" is remote, but the seat is pinned somewhere the
    // candidate cannot work from. The word "remote" alone must not wave it
    // through: apply the same rule intake uses for an India-based candidate.
    // Skipped for profiles based elsewhere, where openToIndia does not apply.
    const home = countryFromText(profile.country);
    if ((!home || home.code === 'IN') && !openToIndia(job.location, 'unknown', job.descriptionText ?? '')) {
      return {
        passed: false,
        category: 'LOCATION',
        reason: `Remote role pinned outside India (${job.location}) with no sponsorship or relocation on offer`,
        context: { jobLocation: job.location },
      };
    }
    return {
      passed: true,
      category: 'LOCATION',
      reason: 'Job is remote - location constraint not applicable',
    };
  }

  // Check if candidate is willing to relocate
  if (profile.willingToRelocate) {
    return {
      passed: true,
      category: 'LOCATION',
      reason: 'Candidate willing to relocate - location constraint waived',
    };
  }

  // Extract city from preferred location (handle formats like "patna, bihar, india" or just "patna")
  const preferredCity = preferredLocationLower.split(',')[0]?.trim() || '';

  // Extract city from job location
  const jobCity = jobLocationLower.split(',')[0]?.trim() || '';

  // Check if job location matches preferred location (by city)
  if (preferredCity && jobCity === preferredCity) {
    return {
      passed: true,
      category: 'LOCATION',
      reason: 'Job location matches candidate preferences',
      context: { jobLocation: job.location, preferredLocation: profile.preferredLocation },
    };
  }

  return {
    passed: false,
    category: 'LOCATION',
    reason: `Job location (${job.location}) does not match candidate preferences (${profile.preferredLocation})`,
    context: { jobLocation: job.location, preferredLocation: profile.preferredLocation },
  };
}
