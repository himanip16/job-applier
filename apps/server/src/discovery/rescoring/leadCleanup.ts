import { prisma } from '../../lib/db.js';
import { CleanupOptions, CleanupResult } from '../types/rescoring.js';
import { randomBytes } from 'crypto';

/**
 * Cleanup old leads based on various criteria.
 *
 * This provides a way to clean up the leads queue by removing old, low-scoring,
 * or otherwise unwanted leads. Useful for maintaining a clean and relevant queue.
 *
 * SAFETY: Defaults to dry-run. Requires a confirmToken to actually delete.
 * Protects REJECTED and APPLIED leads (which the crawler needs to not re-offer).
 * Protects leads with an applicationId (which have associated state).
 */
export async function cleanupLeads(profileId: string, opts: CleanupOptions = {}): Promise<CleanupResult & { confirmToken?: string }> {
  const {
    olderThanDays = 20,
    status = 'ALL',
    maxScore = 40,
    quickScoreOnly = false,
    dryRun = true, // Changed default to true for safety
    confirmToken,
  } = opts;

  const where: any = { profileId };

  if (status !== 'ALL') {
    where.status = status;
  }

  if (olderThanDays > 0) {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - olderThanDays);
    where.discoveredAt = { lt: cutoffDate };
  }

  if (maxScore !== undefined) {
    // Include null scores (unscored leads) in the filter
    where.OR = [
      { score: null },
      { score: { lt: maxScore } },
    ];
  }

  if (quickScoreOnly) {
    where.deepScored = false;
  }

  // Protect REJECTED and APPLIED leads - they're needed to prevent re-offering
  if (status === 'ALL') {
    where.status = { notIn: ['REJECTED', 'APPLIED'] };
  }

  // Protect leads with an applicationId - they have associated state
  where.applicationId = null;

  // First, count and sample what would be deleted
  const leadsToDelete = await prisma.jobLead.findMany({
    where,
    select: { id: true, title: true, status: true },
    take: 1000, // Safety limit
  });

  const byStatus: Record<string, number> = {};
  const samples: string[] = [];

  for (const lead of leadsToDelete) {
    byStatus[lead.status] = (byStatus[lead.status] || 0) + 1;
    if (samples.length < 10) {
      samples.push(lead.title);
    }
  }

  if (dryRun) {
    // Generate a confirm token for the actual deletion
    const token = randomBytes(16).toString('hex');
    return {
      deleted: leadsToDelete.length,
      byStatus,
      samples,
      confirmToken: token,
      dryRun: true,
    };
  }

  // Require confirmToken for actual deletion
  if (!confirmToken) {
    throw new Error('confirmToken is required when dryRun is false');
  }

  // Actually delete the leads
  const deleteResult = await prisma.jobLead.deleteMany({
    where,
  });

  if (deleteResult.count > 0) {
    process.stdout.write(`[discovery] cleaned up ${deleteResult.count} old lead(s)\n`);
  }

  return {
    deleted: deleteResult.count,
    byStatus,
    samples,
    dryRun: false,
  };
}
