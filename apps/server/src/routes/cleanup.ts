import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RequireProfile } from './types.js';
import { cleanupJobs } from '../cleanup/jobCleanup.js';

/**
 * Cleanup routes for removing dead/404 jobs and old leads.
 */
export async function cleanupRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  /**
   * Clean up jobs that are no longer open (404, closed, expired).
   *
   * POST /api/cleanup/jobs
   * Body: {
   *   olderThanDays?: number (default: 30)
   *   applicationStatus?: 'QUEUED' | 'PREPARING' | ... | 'ALL' (default: 'ALL')
   *   limit?: number (default: 100)
   *   dryRun?: boolean (default: false)
   *   concurrency?: number (default: 5)
   * }
   */
  app.post('/api/cleanup/jobs', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const body = z
      .object({
        olderThanDays: z.number().min(1).max(365).default(30),
        applicationStatus: z
          .enum(['QUEUED', 'PREPARING', 'FILLING', 'NEEDS_INPUT', 'NEEDS_HUMAN', 'REVIEW', 'SUBMITTING', 'SUBMITTED', 'FAILED', 'CANCELLED', 'ALL'])
          .default('ALL'),
        limit: z.number().min(1).max(1000).default(100),
        dryRun: z.boolean().default(false),
        concurrency: z.number().min(1).max(20).default(5),
      })
      .parse(req.body ?? {});

    const result = await cleanupJobs({
      profileId: profile.id,
      ...body,
    });

    return {
      success: true,
      ...result,
    };
  });

  /**
   * Get statistics about jobs that might need cleanup.
   *
   * GET /api/cleanup/jobs/stats
   * Query: {
   *   olderThanDays?: number (default: 30)
   * }
   */
  app.get('/api/cleanup/jobs/stats', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const query = z
      .object({
        olderThanDays: z.coerce.number().min(1).max(365).default(30),
      })
      .parse(req.query ?? {});

    const { prisma } = await import('../lib/db.js');

    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - query.olderThanDays);

    // Count jobs by status
    const jobsByStatus = await prisma.application.groupBy({
      by: ['status'],
      where: {
        profileId: profile.id,
        job: {
          discoveredAt: { lt: cutoffDate },
        },
      },
      _count: true,
    });

    // Total jobs to check
    const totalJobs = await prisma.job.count({
      where: {
        applications: {
          some: {
            profileId: profile.id,
          },
        },
        discoveredAt: { lt: cutoffDate },
      },
    });

    return {
      totalJobs,
      jobsByStatus: jobsByStatus.map((s) => ({
        status: s.status,
        count: s._count,
      })),
      olderThanDays: query.olderThanDays,
    };
  });
}
