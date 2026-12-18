import { prisma } from '../lib/db.js';

/**
 * Where job search looks: the companies in the database, best-paying first.
 *
 * The curated list of well-paying employers (companies_50lpa.json) is loaded
 * into the companies table by the seed script, together with its tier, pay
 * band and the board or careers site that reads each one's openings. Search
 * reads only the database: a company added through the watchlist UI is a
 * target exactly like a seeded one, and nothing has to restart to pick up a
 * change to the list.
 */

export interface TargetCompany {
  company: string;
  domain: string;
  /** A Source id from sources.ts / careerSites.ts, or "careers-page". */
  source: string;
  handle: string;
  /**
   * The generic careers-page crawl cannot read this site (JS-rendered
   * postings, a bot wall, or an ATS the crawl does not understand), so a
   * zero from it is not evidence of no openings. Only meaningful while the
   * company is on `careers-page`: a real ATS source supersedes it.
   */
  needsAdapter?: boolean;
  tier: string;
  /** SDE2 CTC band in lakhs per annum, as written: "70-150", "100+". */
  sde2_ctc_lpa: string;
}

/** The top of the band, which is what "pays crazy well" means: "70-150" -> 150. */
export function payCeiling(band: string): number {
  const nums = (band.match(/\d+/g) ?? []).map(Number);
  return nums.length ? Math.max(...nums) : 0;
}

/** A Company row in the shape discovery and lead ranking already speak. */
export function toTargetCompany(c: {
  name: string;
  officialDomain: string | null;
  source: string;
  handle: string;
  needsAdapter: boolean;
  tier: string | null;
  sde2CtcLpa: string | null;
}): TargetCompany {
  return {
    company: c.name,
    domain: c.officialDomain ?? '',
    source: c.source,
    handle: c.handle,
    needsAdapter: c.needsAdapter || undefined,
    tier: c.tier ?? '',
    sde2_ctc_lpa: c.sde2CtcLpa ?? '',
  };
}

/**
 * The `limit` best-paying companies, highest ceiling first.
 *
 * Read fresh each call, so adding a company in the UI takes effect on the next
 * search without restarting anything. Companies with no pay band (added by
 * hand) have a ceiling of zero and sort last; ties go by name so the order is
 * stable between reads.
 */
export async function topCompanies(limit = 50): Promise<TargetCompany[]> {
  const rows = await prisma.company.findMany({ where: { enabled: true } });
  return rows
    .map(toTargetCompany)
    .sort((a, b) => payCeiling(b.sde2_ctc_lpa) - payCeiling(a.sde2_ctc_lpa) || a.company.localeCompare(b.company))
    .slice(0, limit);
}

/**
 * Lower-cased names the list marks as unreadable by the generic crawl.
 *
 * Keyed by name because a company reached through the watch list has no list
 * row to read the flag from.
 */
export async function adapterOnlyCompanies(): Promise<Set<string>> {
  const rows = await prisma.company.findMany({ where: { needsAdapter: true }, select: { name: true } });
  return new Set(rows.map((r) => r.name.trim().toLowerCase()));
}

/** What the target list knows about one company, for filtering and ranking leads. */
export interface CompanyFacts {
  tier: string;
  payCeiling: number;
}

/**
 * Every known company by lower-cased name. A lead from a company not in the
 * table simply has no facts: its pay is unknown, not assumed.
 */
export async function companyDirectory(): Promise<Map<string, CompanyFacts>> {
  const rows = await prisma.company.findMany({ select: { name: true, tier: true, sde2CtcLpa: true } });
  return new Map(rows.map((r) => [r.name.toLowerCase(), { tier: r.tier ?? '', payCeiling: payCeiling(r.sde2CtcLpa ?? '') }]));
}
