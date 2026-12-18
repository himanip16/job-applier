import type { CompanyReport } from './leetcode/store.js';

export type LeadSort =
  | 'recommended'
  | 'score'
  | 'pay'
  | 'hiring'
  | 'posted'
  | 'discovered'
  | 'title'
  | 'company'
  | 'location';

/** Which way a sort runs. `desc` (best/newest/highest first) unless asked otherwise. */
export type SortDir = 'asc' | 'desc';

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
}

/** The reported median base salary that earns full weight in the recommended order. */
const PAY_FOR_FULL_WEIGHT = 80;
/** The weight for what nobody reported: neither rewarded nor punished. */
const NEUTRAL = 0.85;

/**
 * The recommended order: match first, then pay, then freshness.
 *
 * Multiplicative so a poor match stays low however well the company pays.
 * Unknown pay and undated postings get a middle weight - not rewarded, not
 * punished for what the source did not say.
 */
export function recommendedRank(score: number, report: CompanyReport | undefined, postedAt: Date | null, now = Date.now()): number {
  const base = report?.baseMedian;
  const pay = base == null ? NEUTRAL : 0.7 + (0.3 * Math.min(base, PAY_FOR_FULL_WEIGHT)) / PAY_FOR_FULL_WEIGHT;
  const days = postedAt ? (now - postedAt.getTime()) / 86_400_000 : null;
  const fresh = days === null ? NEUTRAL : days <= 14 ? 1 : days <= 30 ? 0.9 : days <= 60 ? 0.8 : 0.7;
  return score * pay * fresh;
}

/** How many leads one company gets in each pass down the list. */
const PER_COMPANY_ROUND = 2;

/**
 * Reorder so no company gets more than PER_COMPANY_ROUND leads before every
 * other company has had its turn: each company's first two, in the given
 * order, then each one's next two, and so on. Stable, so within a round the
 * sort the person chose still decides.
 */
export function spreadByCompany<T extends { companyName: string }>(rows: T[]): T[] {
  const seen = new Map<string, number>();
  const round = new Map<T, number>();
  for (const r of rows) {
    const key = r.companyName.trim().toLowerCase();
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    round.set(r, Math.floor(n / PER_COMPANY_ROUND));
  }
  return [...rows].sort((a, b) => round.get(a)! - round.get(b)!);
}

/**
 * Sort leads according to the requested sort order and direction.
 *
 * Every comparator is written ascending, and the direction flips its result,
 * so one comparator serves both arrows on a column. Ties always fall back to
 * id, so two pages of the same list cannot show the same job twice or drop
 * one between them.
 */
export function sortLeads(
  leads: LeadRow[],
  sort: LeadSort,
  reports: Map<string, CompanyReport>,
  dir: SortDir = 'desc',
): LeadRow[] {
  const time = (d: Date | null) => d?.getTime() ?? -Infinity;
  const report = (name: string) => reports.get(name.toLowerCase());
  const text = (a: string | null | undefined, b: string | null | undefined) =>
    (a ?? '').localeCompare(b ?? '');

  const ascending: Record<LeadSort, (a: LeadRow, b: LeadRow) => number> = {
    recommended: (a, b) =>
      recommendedRank(a.score, report(a.companyName), a.postedAt) -
      recommendedRank(b.score, report(b.companyName), b.postedAt),
    score: (a, b) => a.score - b.score,
    pay: (a, b) => (report(a.companyName)?.baseMedian ?? -1) - (report(b.companyName)?.baseMedian ?? -1),
    hiring: (a, b) => (report(a.companyName)?.interviews90d ?? 0) - (report(b.companyName)?.interviews90d ?? 0),
    posted: (a, b) => time(a.postedAt) - time(b.postedAt),
    discovered: (a, b) => time(a.discoveredAt) - time(b.discoveredAt),
    title: (a, b) => text(a.title, b.title) || text(a.companyName, b.companyName),
    company: (a, b) => text(a.companyName, b.companyName) || text(a.title, b.title),
    location: (a, b) => text(a.location, b.location) || text(a.companyName, b.companyName),
  };

  const compare = ascending[sort];
  return [...leads].sort((a, b) => {
    const r = compare(a, b);
    if (r !== 0) return dir === 'asc' ? r : -r;
    return a.id.localeCompare(b.id);
  });
}
