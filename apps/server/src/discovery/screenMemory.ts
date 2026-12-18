import { prisma } from '../lib/db.js';

/**
 * What screening already turned away, so it is not evaluated twice.
 *
 * A rejected posting never becomes a lead, so nothing in the queue remembers
 * it. Recovery sweeps (leftovers from a crashed run) and ordinary re-reads of
 * the same board would therefore screen it again on every run: wasted work,
 * and rejection counts that look like more jobs were newly evaluated than
 * really were.
 *
 * The marker is per profile, because the rules that rejected a posting -
 * country, role titles, years of experience - are per profile. It expires
 * after SCREEN_MEMORY_DAYS so a changed profile gets a fresh look, matching
 * how long a decided lead stays decided (alreadyDecided.ts).
 */

/** How long a screening rejection is trusted before the posting may be evaluated again. */
export const SCREEN_MEMORY_DAYS = 30;

export function screenMemoryCutoff(now = Date.now()): Date {
  return new Date(now - SCREEN_MEMORY_DAYS * 86_400_000);
}

/** Catalog posting ids this profile already screened and rejected, still within the window. */
export async function screenedPostingIds(profileId: string): Promise<Set<string>> {
  const rows = await prisma.screenedPosting.findMany({
    where: { profileId, screenedAt: { gte: screenMemoryCutoff() } },
    select: { postingId: true },
  });
  return new Set(rows.map((row) => row.postingId));
}

/**
 * Remember that screening turned these postings away. Delete-then-insert
 * refreshes the timestamp of a marker that is about to expire; a plain
 * skipDuplicates insert would leave it stale forever.
 */
export async function rememberScreenedPostings(
  profileId: string,
  postings: Array<{ postingId: string; reason: string }>,
): Promise<void> {
  if (!postings.length) return;
  const postingIds = [...new Set(postings.map((p) => p.postingId))];
  const reasonById = new Map(postings.map((p) => [p.postingId, p.reason]));
  await prisma.screenedPosting.deleteMany({ where: { profileId, postingId: { in: postingIds } } });
  await prisma.screenedPosting.createMany({
    data: postingIds.map((postingId) => ({ profileId, postingId, reason: reasonById.get(postingId)! })),
    skipDuplicates: true,
  });
}

/** Drop markers past the window. Called at startup so the table stays bounded. */
export async function pruneScreenedPostings(): Promise<number> {
  const { count } = await prisma.screenedPosting.deleteMany({
    where: { screenedAt: { lt: screenMemoryCutoff() } },
  });
  return count;
}
