import { prisma, type Prisma } from '../lib/db.js';
import { postingStatus, type PostingStatus } from './postingStatus.js';

export async function verifyPosting(id: string, check = (url: string) => postingStatus(url, { requirePositive: true })): Promise<PostingStatus> {
  const posting = await prisma.catalogPosting.findUniqueOrThrow({ where: { id } });
  const result = await check(posting.applyUrl).catch(() => 'unknown' as const);
  if (result === 'open') await prisma.catalogPosting.update({ where: { id }, data: { availability: 'open', closedAt: null, needsVerification: false, lastVerifiedOpenAt: new Date() } });
  if (result === 'closed') await prisma.catalogPosting.update({ where: { id }, data: { availability: 'closed', closedAt: posting.closedAt ?? new Date(), needsVerification: false } });
  return result;
}

function reasonFor(value: Prisma.JsonValue | null): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fit = value;
  if (!fit || typeof fit !== 'object' || Array.isArray(fit)) return null;
  const reasons = fit.forIt;
  return Array.isArray(reasons) && typeof reasons[0] === 'string' ? reasons[0] : null;
}

/** Delivery is an in-app database commit, not an email side effect. */
export async function deliverDigest(profileId: string, opts: { now?: Date; check?: (url: string) => Promise<PostingStatus> } = {}) {
  const day = (opts.now ?? new Date()).toISOString().slice(0, 10);
  const where = { profileId_day: { profileId, day } };
  const existing = await prisma.matchDigest.findUnique({ where, include: { items: true } });
  if (existing) return existing;
  const candidates = await prisma.jobLead.findMany({
    where: { profileId, status: 'NEW', deepScored: true, score: { gte: 70 }, posting: { is: { availability: { not: 'closed' }, company: { verifiedAt: { not: null } } } } },
    orderBy: { score: 'desc' }, take: 50,
    include: { posting: true },
  });
  const seen = new Set((await prisma.postingExposure.findMany({ where: { profileId }, select: { postingId: true } })).map(r => r.postingId));
  const delivered = new Set((await prisma.digestItem.findMany({ where: { profileId }, select: { postingId: true } })).map(r => r.postingId));
  const counts = { checked: 0, open: 0, closed: 0, unknown: 0, repeatsSuppressed: 0 };
  const items: Array<{ postingId: string; leadId: string; reason: string; verifiedAt: Date }> = [];
  for (const lead of candidates) {
    if (!lead.postingId) continue;
    if (seen.has(lead.postingId) || delivered.has(lead.postingId)) { counts.repeatsSuppressed++; continue; }
    const reason = reasonFor(lead.scoreReasons);
    if (!reason || items.length >= 10 || counts.checked >= 20) continue;
    const status = await verifyPosting(lead.postingId, opts.check);
    counts.checked++; counts[status]++;
    if (status === 'open') items.push({ postingId: lead.postingId, leadId: lead.id, reason, verifiedAt: new Date() });
  }
  // The day and per-person posting constraints make retries and overlapping workers idempotent.
  try {
    return await prisma.$transaction(async tx => {
      const digest = await tx.matchDigest.create({ data: { profileId, day, ...counts } });
      for (const item of items) {
        // Recheck decisions/seen state after the network calls.
        const seenNow = await tx.postingExposure.findUnique({ where: { profileId_postingId: { profileId, postingId: item.postingId } } });
        const lead = await tx.jobLead.findFirst({ where: { id: item.leadId, profileId, status: 'NEW' } });
        if (!seenNow && lead) await tx.digestItem.createMany({ data: [{ ...item, profileId, digestId: digest.id }], skipDuplicates: true });
      }
      return tx.matchDigest.findUniqueOrThrow({ where: { id: digest.id }, include: { items: true } });
    });
  } catch (error) {
    const raced = await prisma.matchDigest.findUnique({ where, include: { items: true } });
    if (raced) return raced;
    throw error;
  }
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
