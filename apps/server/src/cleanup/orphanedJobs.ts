/**
 * Cleanup script to remove jobs that have no applications.
 *
 * When a profile is deleted, its applications are cascade-deleted, but the
 * associated Job records remain orphaned. This script cleans up those jobs.
 *
 * Job rows are only ever created alongside an Application (every code path
 * upserts the job inside the apply flow), so "no applications" means the job
 * was orphaned - Discover/For-you/Saved lists live in JobLead and
 * CatalogPosting and are not touched by this.
 *
 * Usage:
 *   tsx src/cleanup/orphanedJobs.ts [--dry-run] [--older-than=30] [--batch=500]
 */

import { pathToFileURL } from 'node:url';
import { prisma } from '../lib/db.js';

const BATCH_SIZE = 500;
const DEFAULT_MAX_AGE_DAYS = 30;

export interface OrphanedJobsOptions {
  /** Only delete jobs discovered more than this many days ago. */
  olderThanDays?: number;
  /** Report what would be deleted without deleting it. */
  dryRun?: boolean;
  /** Max jobs to delete per deleteMany call. */
  batchSize?: number;
}

export async function cleanupOrphanedJobs(opts: OrphanedJobsOptions = {}) {
  const { olderThanDays = DEFAULT_MAX_AGE_DAYS, dryRun = false, batchSize = BATCH_SIZE } = opts;

  const cutoff = new Date(Date.now() - olderThanDays * 86_400_000);

  // A job is only safe to delete when nothing user-facing still points at it.
  // Applications are the main link; a tailored resume keeps a jobId back to the
  // posting it was written for, so jobs that still have one are left alone.
  // JobLead rows match on url, not jobId, so deleting a Job never orphans a
  // lead - the next apply simply upserts the Job again.
  const where = {
    applications: { none: {} },
    tailoredResumes: { none: {} },
    discoveredAt: { lt: cutoff },
  } as const;

  console.log(`Finding orphaned jobs (discovered before ${cutoff.toISOString()})...`);

  const orphaned = await prisma.job.findMany({
    where,
    select: { id: true, url: true, company: true, title: true },
    orderBy: { discoveredAt: 'asc' },
  });

  console.log(`Found ${orphaned.length} orphaned jobs`);

  if (orphaned.length === 0) {
    console.log('No orphaned jobs to clean up');
    return { found: 0, deleted: 0, dryRun };
  }

  if (dryRun) {
    console.log('[dry-run] Would delete:');
    orphaned.slice(0, 20).forEach((job) => {
      console.log(`  - ${job.company}: ${job.title} (${job.url})`);
    });
    if (orphaned.length > 20) {
      console.log(`  ... and ${orphaned.length - 20} more`);
    }
    return { found: orphaned.length, deleted: 0, dryRun };
  }

  // Delete by the ids we just selected, repeating `where` so a job that gained
  // an application between the find and the delete is still skipped.
  let deleted = 0;
  let errors = 0;
  for (let i = 0; i < orphaned.length; i += batchSize) {
    const ids = orphaned.slice(i, i + batchSize).map((job) => job.id);
    try {
      const result = await prisma.job.deleteMany({
        where: { id: { in: ids }, ...where },
      });
      deleted += result.count;
      console.log(`Deleted ${result.count} jobs (batch ${Math.floor(i / batchSize) + 1})`);
    } catch (error) {
      errors++;
      console.error(`Failed to delete batch starting at ${ids[0]}:`, error);
    }
  }

  console.log(`Done: ${deleted} deleted, ${errors} batch error(s)`);
  return { found: orphaned.length, deleted, errors, dryRun };
}

// Run if executed directly
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const arg = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];

  cleanupOrphanedJobs({
    dryRun: args.includes('--dry-run'),
    olderThanDays: arg('older-than') ? parseInt(arg('older-than')!, 10) : undefined,
    batchSize: arg('batch') ? parseInt(arg('batch')!, 10) : undefined,
  })
    .then(() => {
      console.log('Cleanup complete');
      process.exit(0);
    })
    .catch((error) => {
      console.error('Cleanup failed:', error);
      process.exit(1);
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
