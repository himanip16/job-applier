/**
 * Rule-based work authorization determination.
 *
 * This module provides deterministic answers to work authorization questions
 * based on recorded profile data (citizenship, residence, permits) and job location.
 * It never touches the LLM, resume, or answer bank - it's pure rule lookup.
 *
 * The approach is conservative: when uncertain, return null rather than guess.
 * A wrong "Yes, authorized" is a false legal statement; a wrong "No" just costs a job.
 *
 * NOT LEGAL ADVICE. Immigration rules change and have exceptions. This encodes
 * only the definite cases we can answer with high confidence. Everything else
 * is treated as "no rights on record".
 */

import { countryFromText, COUNTRIES, type Country } from '@ja/shared';
import type { ProfileFact } from '../lib/db.js';

/**
 * Work rights data recorded in the user profile.
 * These are facts the user explicitly provides, not inferences from the resume.
 */
export interface WorkRights {
  /** ISO country codes for citizenships: ['IN', 'GB'] */
  citizenships: string[];
  /** ISO country code for current residence: 'IN' */
  residenceCountry: string;
  /** Work permits held, with expiration and employer restrictions */
  permits: WorkPermit[];
}

export interface WorkPermit {
  /** ISO country code where the permit is valid: 'US' */
  country: string;
  /** Permit type: 'H-1B', 'Skilled Worker', 'Student Visa' */
  type: string;
  /** Expiration date in ISO format: '2027-12-31' */
  expiresOn?: string;
  /** Whether the permit is tied to a specific employer (cannot transfer) */
  employerLocked: boolean;
}

/**
 * Authorization result for a specific job country.
 */
export interface AuthResult {
  /** Whether the candidate is authorized to work in the job country. Null if uncertain. */
  authorized: boolean | null;
  /** Whether the candidate requires sponsorship. Null if uncertain. */
  needsSponsorship: boolean | null;
  /** Human-readable explanation of the result. */
  why: string;
}

/**
 * EU/EEA country codes for free movement rights.
 * Citizens of these countries can work in any other EU/EEA country without a permit.
 */
const EU_EEA_CODES = [
  'AT', // Austria
  'BE', // Belgium
  'BG', // Bulgaria
  'HR', // Croatia
  'CY', // Cyprus
  'CZ', // Czech Republic
  'DK', // Denmark
  'EE', // Estonia
  'FI', // Finland
  'FR', // France
  'DE', // Germany
  'GR', // Greece
  'HU', // Hungary
  'IS', // Iceland
  'IE', // Ireland
  'IT', // Italy
  'LV', // Latvia
  'LI', // Liechtenstein
  'LT', // Lithuania
  'LU', // Luxembourg
  'MT', // Malta
  'NL', // Netherlands
  'NO', // Norway
  'PL', // Poland
  'PT', // Portugal
  'RO', // Romania
  'SK', // Slovakia
  'SI', // Slovenia
  'ES', // Spain
  'SE', // Sweden
  'CH', // Switzerland (EFTA)
];

/**
 * Groups of countries with free movement rights between them.
 * If the candidate is a citizen of any country in a group, they can work in
 * any other country in that group without a permit.
 */
const FREE_MOVEMENT = [
  new Set([...EU_EEA_CODES, 'CH']), // EU/EEA/Swiss citizens
  new Set(['GB', 'IE']), // Common Travel Area (UK/Ireland)
];

/**
 * Extract the job country from a location string.
 *
 * This is conservative: if the location is ambiguous (region, multi-country,
 * remote without country), return null rather than guess.
 *
 * Examples:
 * - "Bengaluru, India" → "IN"
 * - "London, UK" → "GB"
 * - "Remote (India)" → "IN"
 * - "Remote (US)" → "US"
 * - "Remote, EMEA" → null (region, not specific country)
 * - "Remote" → null (no country specified)
 * - "United States" → "US"
 */
export function extractJobCountry(location: string | null | undefined): string | null {
  if (!location?.trim()) return null;

  const loc = location.trim().toLowerCase();

  // First, try exact match (e.g., "India", "United States")
  const exactCountry = countryFromText(loc);
  if (exactCountry) return exactCountry.code;

  // Check for country mentioned in the text (e.g., "Bengaluru, India")
  // Use the COUNTRIES array directly to check if any country name/code/alias appears
  for (const country of COUNTRIES) {
    const countryNames = [country.name.toLowerCase(), country.code.toLowerCase(), ...country.aliases.map(a => a.toLowerCase())];
    for (const name of countryNames) {
      // Word-boundary check to avoid partial matches
      const regex = new RegExp(`(^|[^a-z])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z]|$)`, 'i');
      if (regex.test(loc)) {
        return country.code;
      }
    }
  }

  // Check for explicit country patterns in parentheses: "Remote (India)", "Remote (US)"
  const parenMatch = loc.match(/\(([^)]+)\)$/);
  if (parenMatch) {
    const parenCountry = countryFromText(parenMatch[1]);
    if (parenCountry) return parenCountry.code;
  }

  // If no country is found, don't guess - return null
  return null;
}

/**
 * Determine work authorization for a job based on profile data.
 *
 * Conservative approach: when uncertain, return null. The field will fall through
 * to a gap or be answered by the human.
 *
 * @param rights - Work rights data from the user's profile
 * @param jobCountry - ISO country code for the job location, or null if uncertain
 * @returns Authorization result with authorized/needsSponsorship flags and explanation
 */
export function workRights(rights: WorkRights, jobCountry: string | null): AuthResult {
  if (!jobCountry) {
    return {
      authorized: null,
      needsSponsorship: null,
      why: 'Job country unclear from location.',
    };
  }

  // 1. Citizenship of the job country → always authorized, no sponsorship needed
  if (rights.citizenships.includes(jobCountry)) {
    return {
      authorized: true,
      needsSponsorship: false,
      why: `Citizen of ${jobCountry}.`,
    };
  }

  // 2. Free movement rights (EU/EEA, Common Travel Area)
  for (const group of FREE_MOVEMENT) {
    if (group.has(jobCountry) && rights.citizenships.some((c) => group.has(c))) {
      return {
        authorized: true,
        needsSponsorship: false,
        why: 'Free movement rights.',
      };
    }
  }

  // 3. Valid work permit for the job country
  const today = new Date();
  const permit = rights.permits.find(
    (p) =>
      p.country === jobCountry &&
      (!p.expiresOn || new Date(p.expiresOn) > today),
  );

  if (permit) {
    return {
      authorized: true,
      needsSponsorship: permit.employerLocked ? true : null,
      why: `Holds ${permit.type}${permit.expiresOn ? ` (expires ${permit.expiresOn})` : ''}.`,
    };
  }

  // 4. No rights on record
  return {
    authorized: false,
    needsSponsorship: true,
    why: `No right to work in ${jobCountry} on record.`,
  };
}

/**
 * Convert an AuthResult to a "Yes" or "No" string for form submission.
 * Returns null if the result is uncertain (authorized or needsSponsorship is null).
 */
export function authResultToBoolean(
  result: AuthResult,
  field: 'authorized' | 'needsSponsorship',
): 'Yes' | 'No' | null {
  const value = field === 'authorized' ? result.authorized : result.needsSponsorship;
  if (value === null) return null;
  return value ? 'Yes' : 'No';
}

/**
 * Extract WorkRights data from profile facts.
 *
 * Facts are stored with specific keys:
 * - 'work_rights.citizenships': JSON array of ISO codes: '["IN", "GB"]'
 * - 'work_rights.residence': ISO country code: 'IN'
 * - 'work_rights.permits': JSON array of permit objects
 *
 * The candidate form saves a single country under 'citizenship.country' and
 * the residence on the profile itself, so both shapes are read. If no
 * citizenship or residence can be determined, returns null.
 */
export function extractWorkRights(facts: ProfileFact[], residenceHint?: string | null): WorkRights | null {
  const citizenshipsFact = facts.find((f) => f.key === 'work_rights.citizenships');
  const residenceFact = facts.find((f) => f.key === 'work_rights.residence');
  const permitsFact = facts.find((f) => f.key === 'work_rights.permits');

  try {
    const citizenships = citizenshipsFact
      ? (JSON.parse(citizenshipsFact.value) as string[])
      : (() => {
          const country = countryFromText(facts.find((f) => f.key === 'citizenship.country')?.value);
          return country ? [country.code] : [];
        })();
    const residenceCountry =
      residenceFact?.value ?? countryFromText(residenceHint)?.code;

    // Validate the data structure
    if (!Array.isArray(citizenships) || citizenships.length === 0) {
      return null;
    }
    if (!residenceCountry || typeof residenceCountry !== 'string') {
      return null;
    }
    const permits = permitsFact ? (JSON.parse(permitsFact.value) as WorkPermit[]) : [];
    if (!Array.isArray(permits)) {
      return null;
    }

    return {
      citizenships,
      residenceCountry,
      permits,
    };
  } catch {
    // JSON parse failed - data is malformed
    return null;
  }
}

/**
 * Job prefilter: should this job be skipped based on work authorization?
 *
 * This is used in the discovery phase to skip jobs that the candidate cannot
 * work in, before spending tokens on processing them.
 *
 * Returns a rejection reason if the job should be skipped, null otherwise.
 *
 * @param rights - Work rights data from the user's profile
 * @param jobLocation - Job location string
 * @param jobDescription - Job description text (to check for sponsorship offers)
 * @param postingSaysNoSponsorship - Whether the posting explicitly says no sponsorship
 */
export function shouldSkipJob(
  rights: WorkRights,
  jobLocation: string | null,
  jobDescription: string | null,
  postingSaysNoSponsorship: boolean = false,
): string | null {
  const jobCountry = extractJobCountry(jobLocation);
  if (!jobCountry) {
    // Can't determine job country - don't skip (conservative)
    return null;
  }

  const result = workRights(rights, jobCountry);

  // If authorized, don't skip
  if (result.authorized === true) {
    return null;
  }

  // If not authorized and needs sponsorship, check if posting offers it
  if (result.authorized === false && result.needsSponsorship === true) {
    if (postingSaysNoSponsorship) {
      return `Posting rules out visa sponsorship; you need sponsorship for ${jobCountry}.`;
    }

    // If posting doesn't mention sponsorship, it's ambiguous - don't skip
    // (conservative: silence might mean no sponsorship, but we're not certain)
    return null;
  }

  // If uncertain (null), don't skip - let the human decide
  return null;
}

/**
 * Check if a job posting explicitly offers visa sponsorship.
 * This is a simple heuristic to complement the more detailed analysis in hardRules.ts.
 */
export function postingOffersSponsorship(description: string | null): boolean {
  if (!description) return false;
  const text = description.toLowerCase();
  const sponsorshipPatterns = [
    /visa sponsorship/i,
    /we (?:will |can |do )?sponsor/i,
    /sponsorship (?:is )?(?:available|offered|provided)/i,
    /will sponsor/i,
    /able to sponsor/i,
    /h-?1b (?:sponsorship|visa|transfer)s?/i,
    /open to sponsoring/i,
    /we sponsor visas/i,
  ];
  return sponsorshipPatterns.some((pattern) => pattern.test(text));
}

/**
 * Check if a job posting explicitly rules out visa sponsorship.
 */
export function postingRulesOutSponsorship(description: string | null): boolean {
  if (!description) return false;
  const text = description.toLowerCase();
  const noSponsorshipPatterns = [
    /no visa sponsorship/i,
    /not (?:be )?(?:able|willing) to sponsor/i,
    /unable to sponsor/i,
    /cannot sponsor/i,
    /do(?:es)? not (?:offer|provide).{0,20}sponsorship/i,
    /without (?:the need for )?sponsorship/i,
    /sponsorship is not (?:available|offered|provided)/i,
    /must (?:be|already be) (?:legally )?authori[sz]ed to work in the (?:us|united states)(?! .{0,40}sponsor)/i,
  ];
  return noSponsorshipPatterns.some((pattern) => pattern.test(text));
}
