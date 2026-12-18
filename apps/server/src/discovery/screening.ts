import { locatedIn, type Country } from '@ja/shared';
import { isSeniorLevel, isStale, requiredExperience } from './jobFilters.js';
import { isJuniorRole, locationVerdict, wrongDomain } from './leadCleanup.js';
import type { DiscoveredJob } from './sources/index.js';
import { jobMatchesPlan } from './titleMatch.js';

/**
 * The rules a discovered posting must pass before it may become a lead.
 * Pure: no database, so they can be checked anywhere and tested on their own.
 */

/** Why a posting was turned away, for the run's report. */
export type Rejection = 'tooOld' | 'wrongDomain' | 'tooSenior' | 'tooJunior' | 'otherCountry' | 'offPlan' | 'notAJob' | 'alreadySeen' | 'scoreBelow40' | 'queueFull';

/**
 * Headings a careers page shows where a job should be: navigation, a login
 * wall, a job-title label, a candidate portal. Saved as a job, they send a run
 * to a form that will never submit.
 */
const JUNK_TITLE = /^(apply|sign in|career opportunities.*|job title:.*|.*candidate experience.*)$/i;
/** Company names that are page furniture, not employers. */
const JUNK_COMPANY = new Set(['careers', 'jobs', 'apply']);

/** Whether this is a real posting rather than a page heading or portal. */
export function looksLikeRealJob(company: string, title: string): boolean {
  const t = title.trim();
  return t.length > 6 && !JUNK_TITLE.test(t) && !JUNK_COMPANY.has(company.trim().toLowerCase());
}

export interface IntakeRules {
  /** Only postings in this country (or remote and open to it). */
  country?: Country;
  candidateYears?: number | null;
  /**
   * With no country: only postings someone in India could take - in India,
   * remote from anywhere, or abroad with sponsorship or relocation.
   */
  openToIndia?: boolean;
  /** Only postings whose title matches one of these. Omit to keep every title. */
  roleTitles?: string[];
  targetSkills?: string[];
}

/** The first rule a posting breaks, or null if it may be saved. */
export function screen(job: DiscoveredJob, rules: IntakeRules): Exclude<Rejection, 'alreadySeen'> | null {
  // A heading or a login page is not a job, whatever the page around it says.
  if (!looksLikeRealJob(job.companyName, job.title)) return 'notAJob';
  if (isStale(job.postedAt, { lastSeenAt: job.lastSeenAt })) return 'tooOld';
  // Sales engineers, recruiters, Workday configurators: not this job, whatever the keywords say.
  if (wrongDomain(job.title)) return 'wrongDomain';
  if (
    rules.candidateYears != null &&
    (isSeniorLevel(job.title) || (requiredExperience(job.descriptionText)?.min ?? 0) > rules.candidateYears + 2)
  ) return 'tooSenior';
  // Internships and graduate schemes: years past them.
  if (isJuniorRole(job.title)) return 'tooJunior';
  if (rules.roleTitles && !jobMatchesPlan(job, rules.roleTitles, rules.targetSkills)) return 'offPlan';
  // A board lists every office. You asked for one country.
  if (rules.country && !locatedIn(job.location, job.remote === 'remote', rules.country)) return 'otherCountry';
  // A seat abroad with nothing said either way is not a rejection any more:
  // it is ranked down (locationPenalty) and the score cutoff decides.
  if (!rules.country && rules.openToIndia && locationVerdict(job.location, job.remote, job.descriptionText) === 'no') return 'otherCountry';
  return null;
}

const EXAMPLES_PER_RULE = 5;

/** Keep a few distinct titles behind a rejection, for the run's report. */
export function noteExample(examples: string[], title: string): void {
  const t = title.trim();
  if (examples.length >= EXAMPLES_PER_RULE || !t) return;
  if (examples.some((e) => e.toLowerCase() === t.toLowerCase())) return;
  examples.push(t);
}
