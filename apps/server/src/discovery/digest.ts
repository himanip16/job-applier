import { prisma } from '../lib/db.js';
import { postingStatus, type PostingStatus } from './postingStatus.js';
import { removePosting } from './removeClosed.js';

export async function verifyPosting(id: string, check = (url: string) => postingStatus(url, { requirePositive: true })): Promise<PostingStatus> {
  const posting = await prisma.catalogPosting.findUniqueOrThrow({ where: { id } });
  const result = await check(posting.applyUrl).catch(() => 'unknown' as const);
  if (result === 'open') await prisma.catalogPosting.update({ where: { id }, data: { availability: 'open', closedAt: null, needsVerification: false, lastVerifiedOpenAt: new Date() } });
  if (result === 'closed') await removePosting(id);
  return result;
}
