/**
 * Exclusion route handlers.
 *
 * This module handles routes for managing company exclusions.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { excludeCompany, removeCompanyExclusion, getExcludedCompanies } from '../../../engine/applicationReliability.js';
import type { RequireProfile } from '../../types.js';

export function registerExclusionRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  /**
   * Get all excluded companies for the current profile.
   */
  app.get('/api/leads/exclusions', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const exclusions = await getExcludedCompanies(profile.id);
    return { exclusions };
  });

  /**
   * Add a company to the exclusion list.
   */
  app.post('/api/leads/exclusions', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const { companyName, reason } = z
      .object({
        companyName: z.string().min(1).max(200),
        reason: z.string().max(500).optional(),
      })
      .parse(req.body ?? {});

    await excludeCompany(profile.id, companyName, reason);
    return { ok: true, message: `Added ${companyName} to exclusion list` };
  });

  /**
   * Remove a company from the exclusion list.
   */
  app.delete<{ Params: { companyName: string } }>('/api/leads/exclusions/:companyName', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    await removeCompanyExclusion(profile.id, req.params.companyName);
    return { ok: true, message: `Removed ${req.params.companyName} from exclusion list` };
  });
}
