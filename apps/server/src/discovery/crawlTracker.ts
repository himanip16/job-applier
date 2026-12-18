import { prisma } from '../lib/db.js';

/**
 * When each careers site was last read, so a site is not read twice in a row.
 *
 * The record is `Company.lastCrawledAt`: both the per-company crawl
 * (crawler.ts) and the best-paying-companies search (findJobs.ts) write it
 * after a successful read, and both skip a site read within the window. A
 * posting list does not change much in a few hours, and re-reading it costs
 * the site a load and you nothing but "already seen".
 *
 * Failed reads do not count - lastCrawlNote starts with "failed" - so a site
 * that was down is tried again on the next run. Neither do rate-limited reads:
 * a 429 is the site asking for a slower pace, not a finished crawl.
 */

/**
 * Source-specific recrawl windows.
 * API sources (Greenhouse, Lever, Ashby) give cheap JSON lists, so check them often.
 * Browser-crawled sites have longer windows to avoid hammering them.
 */
const RECRAWL_MS: Record<string, number> = {
  greenhouse: 5 * 60_000,
  lever: 5 * 60_000,
  ashby: 5 * 60_000,
  workday: 30 * 60_000,
  oracle: 15 * 60_000,
};

/** Default recrawl window for browser-crawled sites (2 hours). */
const DEFAULT_RECRAWL_MS = 2 * 60 * 60_000;

/**
 * Get the recrawl window for a specific source.
 */
export function recrawlAfter(source: string): number {
  return RECRAWL_MS[source] ?? DEFAULT_RECRAWL_MS;
}

/**
 * The longest recrawl window across all sources.
 * Used for database queries to get all potentially recent crawls.
 */
export const MAX_RECRAWL_MS = Math.max(...Object.values(RECRAWL_MS), DEFAULT_RECRAWL_MS);

const key = (source: string, handle: string) => `${source}\u0000${handle}`;

export function crawledRecently(
  company: { source: string; lastCrawledAt: Date | null; lastCrawlNote: string | null; lastFailureAt: Date | null; failureCount: number | null },
  now = Date.now(),
): boolean {
  if (!company.lastCrawledAt) return false;
  // A rate limit is a "come back later", not a successful read: try the site
  // again on the next run instead of waiting out its recrawl window.
  if (company.lastCrawlNote?.startsWith('rate limited')) return false;
  if (company.lastCrawlNote?.startsWith('failed')) {
    // Check if we should retry after a failure (with backoff)
    return !shouldRetryAfterFailure({ lastFailureAt: company.lastFailureAt, failureCount: company.failureCount }, now);
  }
  return now - company.lastCrawledAt.getTime() < recrawlAfter(company.source);
}

/** The sites among `refs` read successfully within the window, with when. */
export async function recentCrawls(
  refs: { source: string; handle: string }[],
): Promise<Map<string, Date>> {
  if (!refs.length) return new Map();
  // Query with the longest window to get all potentially recent crawls,
  // then let crawledRecently make the per-source decision.
  const rows = await prisma.company.findMany({
    where: {
      OR: refs.map((r) => ({ source: r.source, handle: r.handle })),
      lastCrawledAt: { gte: new Date(Date.now() - MAX_RECRAWL_MS) },
    },
    select: { source: true, handle: true, lastCrawledAt: true, lastCrawlNote: true, lastFailureAt: true, failureCount: true },
  });
  const recent = new Map<string, Date>();
  for (const row of rows) if (crawledRecently({ source: row.source, lastCrawledAt: row.lastCrawledAt, lastCrawlNote: row.lastCrawlNote, lastFailureAt: row.lastFailureAt, failureCount: row.failureCount })) recent.set(key(row.source, row.handle), row.lastCrawledAt!);
  return recent;
}

export const crawlKey = key;

export async function markCrawled(companyId: string, note: string): Promise<void> {
  const isFailure = note.startsWith('failed');
  const data: any = { lastCrawledAt: new Date(), lastCrawlNote: note };
  if (isFailure) {
    data.lastFailureAt = new Date();
    data.failureCount = { increment: 1 };
  } else {
    data.lastSuccessAt = new Date();
    data.failureCount = 0;
  }
  await prisma.company.update({ where: { id: companyId }, data });
}

/**
 * Check if a company should be retried after a failure.
 * Uses exponential backoff: 2 minutes after first failure, doubling for each subsequent failure.
 */
export function shouldRetryAfterFailure(
  company: { lastFailureAt: Date | null; failureCount: number | null },
  now = Date.now(),
): boolean {
  if (!company.lastFailureAt || company.failureCount === null || company.failureCount === 0) return true;
  const backoffMs = Math.min(2 * 60_000 * Math.pow(2, company.failureCount - 1), 30 * 60_000); // Cap at 30 minutes
  return now - company.lastFailureAt.getTime() >= backoffMs;
}

/** "2h 15m ago", for notes. */
export function ago(at: Date, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - at.getTime()) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ago`;
}
