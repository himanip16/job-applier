import type { CompanyReport } from './leetcode/store.js';

export type LeadSort = 'recommended' | 'score' | 'pay' | 'hiring' | 'posted' | 'discovered';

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
 * Sort leads according to the requested sort order.
 */
export function sortLeads(
  leads: LeadRow[],
  sort: LeadSort,
  reports: Map<string, CompanyReport>,
): LeadRow[] {
  const time = (d: Date | null) => d?.getTime() ?? -Infinity;
  const report = (name: string) => reports.get(name.toLowerCase());

  const rank: Record<LeadSort, (a: LeadRow, b: LeadRow) => number> = {
    recommended: (a, b) =>
      recommendedRank(b.score, report(b.companyName), b.postedAt) - recommendedRank(a.score, report(a.companyName), a.postedAt),
    score: () => 0,
    pay: (a, b) => (report(b.companyName)?.baseMedian ?? -1) - (report(a.companyName)?.baseMedian ?? -1),
    hiring: (a, b) => (report(b.companyName)?.interviews90d ?? 0) - (report(a.companyName)?.interviews90d ?? 0),
    posted: (a, b) => time(b.postedAt) - time(a.postedAt),
    discovered: (a, b) => time(b.discoveredAt) - time(a.discoveredAt),
  };

  const sorted = [...leads];
  sorted.sort(rank[sort]);
  return sorted;
}
