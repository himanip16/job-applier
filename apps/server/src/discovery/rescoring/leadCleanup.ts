import { prisma } from '../../lib/db.js';
import { CleanupOptions, CleanupResult } from '../types/rescoring.js';

/**
 * Cleanup old leads based on various criteria.
 *
 * This provides a way to clean up the leads queue by removing old, low-scoring,
 * or otherwise unwanted leads. Useful for maintaining a clean and relevant queue.
 */
export async function cleanupLeads(profileId: string, opts: CleanupOptions = {}): Promise<CleanupResult> {
  const {
    olderThanDays = 20,
    status = 'ALL',
    maxScore = 40,
    quickScoreOnly = false,
    dryRun = false,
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
    return {
      deleted: leadsToDelete.length,
      byStatus,
      samples,
    };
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
  };
}
