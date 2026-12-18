/**
 * Lead listing and detail route handlers.
 *
 * This module handles routes for listing leads, fetching individual leads,
 * and fetching leads by IDs.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../../../lib/db.js';
import { listLeadIds, listLeads } from '../../../discovery/leadListing.js';
import { cleanQuery } from '../../../discovery/leadQuery.js';
import { backCheck } from '../../../discovery/backCheck.js';
import { companyDirectory } from '../../../discovery/topCompanies.js';
import { leetcodeReports } from '../../../discovery/leetcode/store.js';
import { formatLeads } from '../../../discovery/leadPresentation.js';
import { NOT_YOURS, ownedLead } from '../../../auth/ownership.js';
import type { RequireProfile } from '../../types.js';
import { MAX_APPLY_BATCH, MAX_FETCH_BY_IDS } from '../constants.js';

const flag = z.enum(['true', 'false', '1', '0']).optional().transform((v) => v === 'true' || v === '1');
// Senior roles are hidden unless the client asks for them: the queue targets
// SDE2/SDE3, and "show me the staff roles too" is the exception, not the rule.
const seniorFlag = z.enum(['true', 'false', '1', '0']).optional()
  .transform((v) => (v === undefined ? true : v === 'true' || v === '1'));
const optionalNumber = z.preprocess((v) => (v === '' || v === undefined ? undefined : v), z.coerce.number().min(0).optional());
const LeadQuery = z.object({
  status: z.enum(['NEW', 'SHORTLISTED', 'REJECTED', 'APPLIED', 'EXPIRED', 'ALL', 'PROCESSING']).default('NEW'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  sort: z.enum(['recommended', 'score', 'pay', 'hiring', 'posted', 'discovered', 'title', 'company', 'location']).catch('recommended'),
  dir: z.enum(['asc', 'desc']).catch('desc'),
  q: z.string().trim().default(''),
  remote: z.enum(['any', 'yes', 'no']).default('any'),
  minScore: optionalNumber,
  depth: z.enum(['any', 'deep', 'quick']).default('any'),
  postedWithin: optionalNumber,
  country: z.string().length(2).optional().or(z.literal('').transform(() => undefined)),
  city: z.string().optional(),
  company: z.string().optional(),
  // Repeated in the query string, one per company; a single one arrives as a string.
  notCompanies: z.union([z.string(), z.array(z.string())]).optional()
    .transform((v) => (v === undefined ? [] : [v].flat().filter(Boolean))),
  tier: z.string().optional(),
  minPay: optionalNumber,
  autoApply: flag,
  excludeSenior: seniorFlag,
  hiring: flag,
  maxYears: optionalNumber,
  // Ids only: the selection UI needs the ids behind a filter, not the rows.
  idsOnly: flag,
});

export function registerLeadListingRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  app.get('/api/leads', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { idsOnly, ...query } = LeadQuery.parse(req.query ?? {});
    const cleaned = cleanQuery(query);
    const listQuery = { ...cleaned, city: cleaned.city || undefined, company: cleaned.company || undefined, tier: cleaned.tier || undefined };
    if (idsOnly) {
      // One light read for "select all matching": no page, no facets, no
      // back-checking, and capped at what a bulk apply can queue anyway.
      const { ids, total } = await listLeadIds(profile.id, listQuery, MAX_APPLY_BATCH);
      return { ids, total };
    }
    const result = await listLeads(profile.id, listQuery);
    // A posting that has closed since it was found is not listed: the shown
    // cards are back-checked, and the ones found closed are removed.
    if (cleaned.status === 'NEW' || cleaned.status === 'SHORTLISTED') {
      // Fetch the actual database leads with status for back-check
      const leadIds = result.leads.map((l) => l.id);
      const dbLeads = await prisma.jobLead.findMany({
        where: { id: { in: leadIds }, profileId: profile.id },
        select: { id: true, status: true },
      });
      const leadStatusMap = new Map(dbLeads.map((l) => [l.id, l.status]));

      const closed = await backCheck(profile.id, result.leads);
      if (closed.size) {
        // Count closed leads by status before filtering
        const closedByStatus: Record<string, number> = {};
        for (const lead of result.leads) {
          if (closed.has(lead.id)) {
            const status = leadStatusMap.get(lead.id);
            if (status) {
              closedByStatus[status] = (closedByStatus[status] || 0) + 1;
            }
          }
        }

        result.leads = result.leads.filter((l) => !closed.has(l.id));
        result.total = Math.max(0, result.total - closed.size);
        // Recalculate pages based on the new total
        result.pages = Math.max(1, Math.ceil(result.total / result.limit));
        // Adjust current page if it's now beyond the last page
        result.page = Math.min(result.page, result.pages);
        // Update counts to reflect the closed leads
        for (const [status, count] of Object.entries(closedByStatus)) {
          if (result.counts[status as keyof typeof result.counts]) {
            result.counts[status as keyof typeof result.counts] = Math.max(0, result.counts[status as keyof typeof result.counts] - count);
          }
        }
      }
    }
    return {
      ...result,
      maxRescoreBatch: 25, // Import from constants if needed
      // The same numbers under the shape the first paginated build returned,
      // so nothing that already reads `pagination` breaks on the way past.
      pagination: { page: result.page, pageSize: result.limit, total: result.total, totalPages: result.pages },
    };
  });

  app.get<{ Params: { id: string } }>('/api/leads/:id', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const lead = await ownedLead(profile.id, req.params.id);
    if (!lead) return reply.code(404).send(NOT_YOURS);
    return { lead };
  });

  /**
   * Fetch multiple leads by their IDs.
   *
   * Used for auto-apply when jobs are selected across multiple pages.
   * Returns only the fields needed for the confirm dialog to reduce payload size.
   */
  app.post('/api/leads/by-ids', async (req, reply) => {
    try {
      const profile = await requireProfile(req, reply);
      if (!profile) return;
      const { ids } = z
        .object({ ids: z.array(z.string().min(1)).min(1).max(MAX_FETCH_BY_IDS) })
        .parse(req.body ?? {});

      const leads = await prisma.jobLead.findMany({
        where: { id: { in: ids }, profileId: profile.id },
        select: {
          id: true,
          title: true,
          companyName: true,
          location: true,
          status: true,
          applicationId: true,
        },
      });

      return { leads };
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({ error: 'Invalid request', details: error.issues });
      }
      req.log.error({ err: error }, 'Error in /api/leads/by-ids');
      return reply.code(500).send({ error: 'Internal server error' });
    }
  });
}
