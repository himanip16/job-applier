import { citiesIn, countryByCode, locatedIn } from '@ja/shared';
import { isDecided, type Decided } from './alreadyDecided.js';
import { isSeniorLevel, requiredExperience, requiresMoreThan5YearsExperience } from './jobFilters.js';
import { screen } from './screening.js';
import type { CompanyReport } from './leetcode/store.js';

export interface FilterContext {
  waiting: boolean;
  decided: Decided | null;
  directory: Map<string, { tier?: string }>;
  reports: Map<string, CompanyReport>;
  country: ReturnType<typeof countryByCode>;
}

export interface FilterOptions {
  waiting: boolean;
  decided: Decided | null;
  maxYears?: number;
  country?: ReturnType<typeof countryByCode>;
  city?: string;
  tier?: string;
  minPay?: number;
  hiring: boolean;
  excludeSenior: boolean;
}

export interface LeadRow {
  id: string;
  url: string;
  title: string;
  companyName: string;
  location: string | null;
  remote: boolean;
  score: number;
  postedAt: Date | null;
  discoveredAt: Date;
  descriptionText: string | null;
  ats: string;
  /** When the board last listed it, for the staleness rule. */
  posting?: { lastSeenAt: Date } | null;
}

/**
 * Filter leads based on complex business rules that require more than SQL.
 */
export function filterLeads(
  rows: LeadRow[],
  options: FilterOptions,
  directory: Map<string, { tier?: string }>,
  reports: Map<string, CompanyReport>,
): LeadRow[] {
  const facts = (name: string) => directory.get(name.toLowerCase());
  const report = (name: string) => reports.get(name.toLowerCase());

  return rows.filter((r) => {
    // The waiting queue shows only what intake would admit today: not
    // engineering, asking for more than five years, or past three months are
    // hidden, including leads saved before a rule existed. Nothing is deleted
    // here; "Re-check listed jobs" removes them for good.
    // Already dismissed, saved or applied to under another link (or saved
    // before intake checked for that): not something waiting on a decision.
    if (options.decided && isDecided(options.decided, r)) return false;
    const remote = r.remote ? 'remote' : 'onsite';
    if (options.waiting && screen({ ...r, url: '', ats: '', location: r.location ?? undefined, remote, descriptionText: r.descriptionText ?? '', postedAt: r.postedAt ?? undefined, lastSeenAt: r.posting?.lastSeenAt }, {})) return false;
    if (options.maxYears !== undefined && (requiredExperience(r.descriptionText)?.min ?? 0) > options.maxYears) return false;
    const f = facts(r.companyName);
    if (options.country && !locatedIn(r.location, r.remote, options.country)) return false;
    if (options.city && !citiesIn(r.location).includes(options.city)) return false;
    if (options.tier && f?.tier !== options.tier) return false;
    const rep = report(r.companyName);
    if (options.minPay && (rep?.baseMedian ?? 0) < options.minPay) return false;
    if (options.hiring && !rep?.interviews90d) return false;
    if (options.excludeSenior && (isSeniorLevel(r.title) || requiresMoreThan5YearsExperience(r.descriptionText))) return false;
    return true;
  });
}
