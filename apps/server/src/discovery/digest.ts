import { prisma, type Prisma } from '../lib/db.js';
import { postingStatus, type PostingStatus } from './postingStatus.js';

export async function verifyPosting(id: string, check = (url: string) => postingStatus(url, { requirePositive: true })): Promise<PostingStatus> {
  const posting = await prisma.catalogPosting.findUniqueOrThrow({ where: { id } });
  const result = await check(posting.applyUrl).catch(() => 'unknown' as const);
  if (result === 'open') await prisma.catalogPosting.update({ where: { id }, data: { availability: 'open', closedAt: null, needsVerification: false, lastVerifiedOpenAt: new Date() } });
  if (result === 'closed') await prisma.catalogPosting.update({ where: { id }, data: { availability: 'closed', closedAt: posting.closedAt ?? new Date(), needsVerification: false } });
  return result;
}

export async function retainCatalog(now = new Date()) {
  // Keep IDs and decisions indefinitely. Saved/applied postings retain their details.
  return prisma.catalogPosting.updateMany({
    where: {
      availability: 'closed', closedAt: { lt: new Date(now.getTime() - 30 * 86_400_000) },
      descriptionText: { not: '' },
      leads: { none: { OR: [{ status: { in: ['SHORTLISTED', 'APPLIED'] } }, { applicationId: { not: null } }] } },
    },
    data: { descriptionText: '', evidence: {}, compensation: {} },
  });
}
