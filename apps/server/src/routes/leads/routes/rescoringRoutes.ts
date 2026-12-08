/**
 * Rescoring route handlers.
 *
 * This module handles routes for rescoring individual leads and batches of leads.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { rescoreByIds, rescoreLeadsBatch } from '../../../discovery/rescoring/llmRescoring.js';
import { ownedLead } from '../../../auth/ownership.js';
import { prisma } from '../../../lib/db.js';
import { exclusive } from '../../../engine/runGuard.js';
import type { RequireProfile } from '../../types.js';
import { MAX_RESCORE_BATCH } from '../constants.js';

export function registerRescoringRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  /**
   * Read one posting properly.
   *
   * A crawl only sends its top slice to a model, so most leads carry a keyword
   * score and a list of matched words - which is honest but thin, and next to
   * a lead that did get read it looks broken. This is the "actually look at
   * this one" button.
   */
  app.post<{ Params: { id: string } }>('/api/leads/:id/rescore', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const [outcome] = await rescoreByIds(profile.id, [req.params.id]);
    if (!outcome) return reply.code(404).send({ error: 'Not found' });
    if (!outcome.ok) {
      const code =
        outcome.reason === 'not-found' ? 404 : outcome.reason === 'declined' ? 502 : 400;
      return reply.code(code).send({ error: outcome.error });
    }

    const lead = await ownedLead(profile.id, req.params.id);
    return { lead: lead && { ...lead, descriptionText: undefined } };
  });

  /**
   * Read the postings the candidate picked.
   *
   * Deliberately by id rather than "rescore everything": a model pass costs
   * money and a minute of waiting per lead, and most of a queue is jobs you
   * have already decided you do not want. Ticking four boxes and pressing the
   * button spends four calls, not sixty.
   */
  app.post('/api/leads/rescore', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { ids } = z
      .object({ ids: z.array(z.string().min(1)).min(1).max(MAX_RESCORE_BATCH) })
      .parse(req.body ?? {});

    const results = await rescoreByIds(profile.id, ids);
    return { results, rescored: results.filter((r) => r.ok).length };
  });

  /**
   * Read the top of the queue in full, a batch of leads per model call
   * rather than one call each.
   */
  app.post('/api/leads/rescore-all', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { status, limit } = z
      .object({
        status: z.enum(['NEW', 'ALL']).default('NEW'),
        limit: z.coerce.number().int().min(1).max(25).default(25), // Capped at 25 as per comment
      })
      .parse(req.body ?? {});

    let results, rescored, failed, message;

    await exclusive(profile.id, 'bulk rescore', async () => {
      const leads = await prisma.jobLead.findMany({
        where: {
          profileId: profile.id,
          ...(status === 'ALL' ? {} : { status }),
          deepScored: false, // Skip leads that have already been deep scored
        },
        orderBy: [{ score: 'desc' }, { discoveredAt: 'desc' }],
        take: limit,
      });
      if (!leads.length) {
        results = [];
        rescored = 0;
        failed = 0;
        message = 'No jobs to rescore.';
        return;
      }

      results = await rescoreLeadsBatch(profile.id, leads);
      rescored = results.filter((r) => r.ok).length;
      failed = results.length - rescored;
      message = `Rescored ${rescored} job${rescored === 1 ? '' : 's'}.${failed ? ` ${failed} failed.` : ''}`;
    }).catch((err) => {
      return reply.code(409).send({ error: (err as Error).message });
    });

    return { results, rescored, failed, message };
  });
}
