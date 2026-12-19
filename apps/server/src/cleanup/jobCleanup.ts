/**
 * Cleanup jobs that are no longer open (404, closed, expired).
 *
 * This script checks job posting URLs and removes jobs that are no longer available.
 * It uses the postingStatus module to detect:
 * - 404 errors
 * - Redirects to job search pages
 * - "no longer accepting applications" banners
 * - Expired job postings
 */

import { prisma } from '../lib/db.js';
import { postingStatus, eachLimited } from '../discovery/postingStatus.js';
import { removePosting } from '../discovery/removeClosed.js';
import { logger } from '../lib/logger.js';

export interface JobCleanupOptions {
  /** Only clean up jobs older than this many days */
  olderThanDays?: number;
  /** Only clean up jobs for a specific profile */
  profileId?: string;
  /** Status of jobs to check (default: all jobs) */
  applicationStatus?: 'QUEUED' | 'PREPARING' | 'FILLING' | 'NEEDS_INPUT' | 'NEEDS_HUMAN' | 'REVIEW' | 'SUBMITTING' | 'SUBMITTED' | 'FAILED' | 'CANCELLED' | 'ALL';
  /** Maximum number of jobs to check in one run */
  limit?: number;
  /** Dry run - don't actually delete, just report what would be deleted */
  dryRun?: boolean;
  /** Concurrency limit for checking URLs */
  concurrency?: number;
}

export interface JobCleanupResult {
  /** Number of jobs checked */
  checked: number;
  /** Number of jobs found to be closed */
  closed: number;
  /** Number of jobs deleted */
  deleted: number;
  /** Number of jobs that were unknown (couldn't determine status) */
  unknown: number;
  /** Number of errors encountered */
  errors: number;
  /** Details of closed jobs */
  closedJobs: Array<{
    jobId: string;
    url: string;
    company: string;
    title: string;
    reason: string;
  }>;
  /** Error messages */
  errorMessages: string[];
}

/**
 * Check if a job posting is still open and remove it if closed.
 *
 * This function:
 * 1. Fetches jobs based on the provided criteria
 * 2. Checks each job's URL using postingStatus
 * 3. If closed, removes the job and its associated data
 * 4. Returns a summary of what was done
 */
export async function cleanupJobs(opts: JobCleanupOptions = {}): Promise<JobCleanupResult> {
  const {
    olderThanDays = 30,
    profileId,
    applicationStatus = 'ALL',
    limit = 100,
    dryRun = false,
    concurrency = 5,
  } = opts;

  logger.info({ olderThanDays, profileId, applicationStatus, limit, dryRun }, '[jobCleanup] Starting job cleanup');

  const result: JobCleanupResult = {
    checked: 0,
    closed: 0,
    deleted: 0,
    unknown: 0,
    errors: 0,
    closedJobs: [],
    errorMessages: [],
  };

  // Build the where clause
  const where: any = {};

  if (olderThanDays > 0) {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - olderThanDays);
    where.discoveredAt = { lt: cutoffDate };
  }

  // Build applications filter
  const applicationFilter: any = {};
  if (profileId) {
    applicationFilter.profileId = profileId;
  }
  if (applicationStatus !== 'ALL') {
    applicationFilter.status = applicationStatus;
  }

  // Only add applications filter if we have conditions
  if (Object.keys(applicationFilter).length > 0) {
    where.applications = {
      some: applicationFilter,
    };
  }

  // Fetch jobs to check
  const jobs = await prisma.job.findMany({
    where,
    select: {
      id: true,
      url: true,
      company: true,
      title: true,
      discoveredAt: true,
      applications: {
        select: {
          id: true,
          status: true,
          profileId: true,
        },
      },
    },
    take: limit,
    orderBy: { discoveredAt: 'asc' },
  });

  logger.info(`[jobCleanup] Found ${jobs.length} jobs to check`);

  if (jobs.length === 0) {
    return result;
  }

  // Check each job's status in parallel with concurrency limit
  const jobStatuses = new Map<string, 'open' | 'closed' | 'unknown'>();
  const jobReasons = new Map<string, string>();

  await eachLimited(jobs, concurrency, async (job) => {
    try {
      result.checked++;
      const status = await postingStatus(job.url);
      jobStatuses.set(job.id, status);

      if (status === 'closed') {
        result.closed++;
        jobReasons.set(job.id, 'Posting is closed or no longer accepting applications');
        result.closedJobs.push({
          jobId: job.id,
          url: job.url,
          company: job.company,
          title: job.title,
          reason: jobReasons.get(job.id)!,
        });
      } else if (status === 'unknown') {
        result.unknown++;
      }
    } catch (error) {
      result.errors++;
      const errorMsg = error instanceof Error ? error.message : String(error);
      result.errorMessages.push(`${job.url}: ${errorMsg}`);
      logger.error({ error: errorMsg }, `[jobCleanup] Error checking job ${job.url}`);
    }
  });

  logger.info(`[jobCleanup] Checked ${result.checked} jobs: ${result.closed} closed, ${result.unknown} unknown, ${result.errors} errors`);

  // Delete closed jobs if not dry run
  if (!dryRun && result.closed > 0) {
    for (const job of jobs) {
      if (jobStatuses.get(job.id) === 'closed') {
        try {
          await deleteJobAndRelatedData(job.id, job.applications);
          result.deleted++;
          logger.info(`[jobCleanup] Deleted closed job: ${job.url}`);
        } catch (error) {
          result.errors++;
          const errorMsg = error instanceof Error ? error.message : String(error);
          result.errorMessages.push(`Failed to delete ${job.url}: ${errorMsg}`);
          logger.error({ error: errorMsg }, `[jobCleanup] Error deleting job ${job.url}`);
        }
      }
    }
  }

  logger.info(`[jobCleanup] Cleanup complete: ${result.deleted} jobs deleted`);
  return result;
}

/**
 * Delete a job and its related data.
 *
 * This deletes:
 * - Job leads (except those with status APPLIED)
 * - Applications
 * - The job itself (if no other applications exist)
 */
async function deleteJobAndRelatedData(jobId: string, applications: Array<{ id: string; status: string; profileId: string }>): Promise<void> {
  const url = (await prisma.job.findUnique({ where: { id: jobId }, select: { url: true } }))?.url;

  // Delete job leads for each profile (except APPLIED ones)
  for (const app of applications) {
    await prisma.jobLead.deleteMany({
      where: {
        profileId: app.profileId,
        url,
        status: { not: 'APPLIED' },
      },
    });
  }

  // Delete all applications for this job
  await prisma.application.deleteMany({
    where: { jobId },
  });

  // Delete the job if it has no applications left
  await prisma.job.deleteMany({
    where: {
      id: jobId,
      applications: { none: {} },
    },
  });

  // A closed posting is deleted from the shared catalog too, never marked closed.
  if (url) {
    const postings = await prisma.catalogPosting.findMany({
      where: { OR: [{ url }, { applyUrl: url }] },
      select: { id: true },
    });
    for (const posting of postings) {
      await removePosting(posting.id);
    }
  }
}

// Run if executed directly
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const profileId = args.find((a) => a.startsWith('--profile='))?.split('=')[1];
  const olderThanDays = args.find((a) => a.startsWith('--older-than='))?.split('=')[1];
  const limit = args.find((a) => a.startsWith('--limit='))?.split('=')[1];

  cleanupJobs({
    dryRun,
    profileId,
    olderThanDays: olderThanDays ? parseInt(olderThanDays, 10) : undefined,
    limit: limit ? parseInt(limit, 10) : undefined,
  })
    .then((result) => {
      console.log('Job cleanup result:');
      console.log(`  Checked: ${result.checked}`);
      console.log(`  Closed: ${result.closed}`);
      console.log(`  Deleted: ${result.deleted}`);
      console.log(`  Unknown: ${result.unknown}`);
      console.log(`  Errors: ${result.errors}`);
      if (result.closedJobs.length > 0) {
        console.log('\nClosed jobs:');
        result.closedJobs.slice(0, 10).forEach((job) => {
          console.log(`  - ${job.company}: ${job.title} (${job.url})`);
        });
        if (result.closedJobs.length > 10) {
          console.log(`  ... and ${result.closedJobs.length - 10} more`);
        }
      }
      if (result.errorMessages.length > 0) {
        console.log('\nErrors:');
        result.errorMessages.slice(0, 5).forEach((msg) => {
          console.log(`  - ${msg}`);
        });
        if (result.errorMessages.length > 5) {
          console.log(`  ... and ${result.errorMessages.length - 5} more`);
        }
      }
      process.exit(0);
    })
    .catch((error) => {
      console.error('Job cleanup failed:', error);
      process.exit(1);
    });
}
