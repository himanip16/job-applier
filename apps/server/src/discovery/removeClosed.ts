import { prisma } from '../lib/db.js';

/**
 * A posting that is no longer available is deleted, never kept with a
 * "closed" marker.
 *
 * The catalog posting is shared by every profile, so active cards pointing at
 * it (waiting, expired, or Saved without a run) go with it. Rejected, applied
 * and run-attached cards are left in place: the lead FK is ON DELETE SET NULL,
 * so they keep their history without keeping the dead posting alive.
 */
export async function removePosting(id: string): Promise<void> {
  await prisma.$transaction([
    prisma.jobLead.deleteMany({
      where: {
        postingId: id,
        OR: [{ status: { in: ['NEW', 'EXPIRED'] } }, { status: 'SHORTLISTED', applicationId: null }],
      },
    }),
    prisma.catalogPosting.deleteMany({ where: { id } }),
  ]);
}

/** Delete postings older code left marked closed instead of deleting them. */
export async function purgeClosedPostings(): Promise<number> {
  const closed = await prisma.catalogPosting.findMany({ where: { availability: 'closed' }, select: { id: true } });
  for (const { id } of closed) await removePosting(id);
  return closed.length;
}
