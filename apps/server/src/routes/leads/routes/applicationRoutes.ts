/**
 * Application route handlers.
 *
 * This module handles routes for applying to jobs (single and bulk apply).
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { rescoreLexical } from '../../../discovery/rescoring/lexicalRescoring.js';
import { CONCURRENCY } from '../../../engine/slots.js';
import { TAILOR_LATER_NOTE } from '../../../engine/tailorForApplication.js';
import { bus } from '../../../lib/events.js';
import { enqueue, queuedRuns } from '../../../engine/queue.js';
import { validateProfile } from '../../../engine/applicationReliability.js';
import { exclusive } from '../../../engine/runGuard.js';
import type { RequireProfile } from '../../types.js';
import { prepareApplication } from '../services/applicationService.js';
import { MAX_APPLY_BATCH } from '../constants.js';

const applyOptions = z.object({
  requiresReview: z.boolean().default(true),
  // Off unless asked for. Most applications do not need one.
  writeCoverLetter: z.boolean().default(false),
  // Automatically tailor resume for this job
  autoTailorResume: z.boolean().default(true),
});

export function registerApplicationRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  /** Start an application run. The card sits in Processing until it submits. */
  app.post<{ Params: { id: string } }>('/api/leads/:id/apply', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { requiresReview, writeCoverLetter, autoTailorResume } = applyOptions.parse(req.body ?? {});

    const prepared = await prepareApplication(profile.id, req.params.id, { requiresReview, writeCoverLetter, manual: true });
    if ('code' in prepared) {
      const { code, ...body } = prepared;
      return reply.code(code).send(body);
    }
    if (prepared.alreadyRunning) return { applicationId: prepared.applicationId, tailoredResumeId: null };

    await rescoreLexical(profile.id);

    // Use tailor-later approach for consistency with bulk apply and to avoid orphaning
    // if the model call fails. The queue will handle tailoring when the run starts.
    await enqueue(prepared.applicationId, { tailor: autoTailorResume });
    return { applicationId: prepared.applicationId, tailoredResumeId: null };
  });

  /**
   * Apply to many jobs in one go. Everything is queued here, on the server,
   * before this returns - the page can be closed straight after - and the
   * queue works through them RUN_CONCURRENCY at a time. Each tailors its
   * resume when its turn comes, not now.
   *
   * NOTE: This is a synchronous version. The async batch endpoint with audit
   * records and proper caps should be used instead for production.
   */
  app.post('/api/leads/apply-bulk', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { ids, requiresReview, writeCoverLetter, autoTailorResume } = applyOptions
      .extend({ ids: z.array(z.string().min(1)).min(1).max(MAX_APPLY_BATCH) })
      .parse(req.body ?? {});

    // Hoist validateProfile out of the loop - it's identical for every id
    const validation = await validateProfile(profile.id);
    if (!validation.valid) {
      return reply.code(400).send({ error: `Profile incomplete: ${validation.missing.join(', ')}` });
    }

    const queued: Array<{ id: string; applicationId: string }> = [];
    const failed: Array<{ id: string; error: string }> = [];

    await exclusive(profile.id, 'bulk apply', async () => {
      for (const id of [...new Set(ids)]) {
        try {
          // Pass manual: false to enforce eligibility rules for bulk apply
          const prepared = await prepareApplication(profile.id, id, { requiresReview, writeCoverLetter, manual: false });
          if ('code' in prepared) {
            failed.push({ id, error: prepared.error });
            continue;
          }
          if (!prepared.alreadyRunning) {
            if (autoTailorResume) await bus.emitEvent(prepared.applicationId, 'LOG', TAILOR_LATER_NOTE);
            await enqueue(prepared.applicationId, { tailor: autoTailorResume });
          }
          queued.push({ id, applicationId: prepared.applicationId });
        } catch (err) {
          failed.push({ id, error: (err as Error).message });
        }
      }
    }).catch((err) => {
      return reply.code(409).send({ error: (err as Error).message });
    });

    // Once for the batch, not once per job: it re-reads every unscored lead.
    void rescoreLexical(profile.id).catch(() => {});
    return { queued, failed, concurrency: CONCURRENCY, waiting: queuedRuns().length };
  });
}
