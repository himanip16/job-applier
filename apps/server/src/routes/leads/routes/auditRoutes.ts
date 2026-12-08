/**
 * Audit and validation route handlers.
 *
 * This module handles routes for audit logs, statistics, and profile validation.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../../lib/db.js';
import { validateProfile } from '../../../engine/applicationReliability.js';
import { cleanupLeads } from '../../../discovery/rescoring/leadCleanup.js';
import type { RequireProfile } from '../../types.js';

export function registerAuditRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  /**
   * Delete old, low-scoring leads in bulk. `dryRun` counts them and deletes nothing.
   */
  app.post('/api/leads/cleanup', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const body = z
      .object({
        olderThanDays: z.number().min(1).max(365).default(20),
        status: z.enum(['NEW', 'SHORTLISTED', 'REJECTED', 'APPLIED', 'EXPIRED', 'ALL']).default('ALL'),
        maxScore: z.number().min(0).max(100).default(40),
        quickScoreOnly: z.boolean().default(false),
        dryRun: z.boolean().default(true), // Changed default to true for safety
        confirmToken: z.string().optional(),
      })
      .parse(req.body ?? {});
    return cleanupLeads(profile.id, body);
  });

  /**
   * Validate that the profile is ready for applications.
   */
  app.get('/api/leads/validate-profile', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const validation = await validateProfile(profile.id);
    return validation;
  });

  /**
   * Get application audit logs and statistics for the dashboard.
   */
  app.get('/api/leads/audit', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const { limit, offset } = z
      .object({
        limit: z.coerce.number().int().min(1).max(100).default(50),
        offset: z.coerce.number().int().min(0).default(0),
      })
      .parse(req.query ?? {});

    // Get recent applications with selective fields (not fieldPlan, coverLetter)
    const applications = await prisma.application.findMany({
      where: { profileId: profile.id },
      select: {
        id: true,
        status: true,
        outcome: true,
        outcomeAt: true,
        submittedAt: true,
        requiresReview: true,
        writeCoverLetter: true,
        notes: true,
        retryCount: true,
        deadLettered: true,
        createdAt: true,
        updatedAt: true,
        job: {
          select: {
            company: true,
            title: true,
            url: true,
          },
        },
        events: {
          select: {
            id: true,
            type: true,
            message: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: 5,
        },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      skip: offset,
    });

    // Get statistics with a single groupBy query instead of four separate counts
    const statusCounts = await prisma.application.groupBy({
      by: ['status'],
      where: { profileId: profile.id },
      _count: true,
    });

    const countsByStatus = Object.fromEntries(
      statusCounts.map((c) => [c.status, c._count])
    );

    const total = Object.values(countsByStatus).reduce((sum, count) => sum + count, 0);
    const submitted = countsByStatus['SUBMITTED'] || 0;
    const failed = countsByStatus['FAILED'] || 0;
    const processing = (
      (countsByStatus['QUEUED'] || 0) +
      (countsByStatus['PREPARING'] || 0) +
      (countsByStatus['FILLING'] || 0) +
      (countsByStatus['NEEDS_INPUT'] || 0) +
      (countsByStatus['REVIEW'] || 0) +
      (countsByStatus['SUBMITTING'] || 0)
    );

    // Success rate only counts terminal states (SUBMITTED, FAILED, CANCELLED)
    const terminalStates = (submitted || 0) + (failed || 0) + (countsByStatus['CANCELLED'] || 0);
    const successRate = terminalStates > 0 ? ((submitted / terminalStates) * 100).toFixed(1) : '0';

    // Get dead-lettered applications
    const deadLettered = await prisma.application.findMany({
      where: {
        profileId: profile.id,
        deadLettered: true,
      },
      select: {
        id: true,
        status: true,
        deadLetterReason: true,
        retryCount: true,
        job: {
          select: {
            company: true,
            title: true,
          },
        },
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    return {
      applications,
      statistics: {
        total,
        submitted,
        failed,
        processing,
        successRate,
      },
      deadLettered,
    };
  });
}
