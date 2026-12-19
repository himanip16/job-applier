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
  // Fast mode: skip review and use loose validation for speed
  fastMode: z.boolean().default(false),
});

export function registerApplicationRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  /** Start an application run. The card sits in Processing until it submits. */
  app.post<{ Params: { id: string } }>('/api/leads/:id/apply', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { requiresReview, writeCoverLetter, autoTailorResume, fastMode } = applyOptions.parse(req.body ?? {});

    const prepared = await prepareApplication(profile.id, req.params.id, { requiresReview, writeCoverLetter, manual: true, fastMode });
    if ('code' in prepared) {
      const { code, ...body } = prepared;
      return reply.code(code).send(body);
    }
    if (prepared.alreadyRunning) return { applicationId: prepared.applicationId, tailoredResumeId: null };

    // Run rescoreLexical in background like bulk apply to avoid blocking
    void rescoreLexical(profile.id).catch(() => {});

    // Use tailor-later approach for consistency with bulk apply and to avoid orphaning
    // if the model call fails. The queue will handle tailoring when the run starts.
    await enqueue(prepared.applicationId, { tailor: autoTailorResume });
    return { applicationId: prepared.applicationId, tailoredResumeId: null };
  });

  /**
   * Apply to many jobs in one go. Everything is queued here, on the server,
   * before this returns - the page can be closed straight after - and the
   * Preparation runs on its own lanes (`PREP_CONCURRENCY`) and execution on
   * `RUN_CONCURRENCY` browser tabs; each tailors its resume on a preparation
   * lane when its turn comes, before taking a tab, not now.
   *
   * NOTE: This is a synchronous version. The async batch endpoint with audit
   * records and proper caps should be used instead for production.
   */
  app.post('/api/leads/apply-bulk', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { ids, requiresReview, writeCoverLetter, autoTailorResume, fastMode } = applyOptions
      .extend({ ids: z.array(z.string().min(1)).min(1).max(MAX_APPLY_BATCH) })
      .parse(req.body ?? {});

    // Hoist validateProfile out of the loop - it's identical for every id
    const validation = await validateProfile(profile.id);
    if (!validation.valid) {
      return reply.code(400).send({ error: `Profile incomplete: ${validation.missing.join(', ')}` });
    }

    const queued: Array<{ id: string; applicationId: string }> = [];
    const failed: Array<{ id: string; error: string; code?: string }> = [];
    const BATCH_SIZE = 5;

    try {
      await exclusive(profile.id, 'bulk apply', async () => {
        const uniqueIds = [...new Set(ids)];

        // Process in batches of ~5 for parallelism
        for (let i = 0; i < uniqueIds.length; i += BATCH_SIZE) {
          const batch = uniqueIds.slice(i, i + BATCH_SIZE);
          const results = await Promise.allSettled(
            batch.map(async (id): Promise<
              | { id: string; success: true; applicationId: string; alreadyRunning?: boolean }
              | { id: string; success: false; error: string; code?: string }
            > => {
              try {
                // Pass manual: false to enforce eligibility rules for bulk apply
                const prepared = await prepareApplication(profile.id, id, { requiresReview, writeCoverLetter, manual: false, fastMode });
                if ('code' in prepared) {
                  return { id, error: prepared.error, code: prepared.reasonCode, success: false };
                }
                if (prepared.alreadyRunning) {
                  return { id, applicationId: prepared.applicationId, success: true, alreadyRunning: true };
                }
                if (autoTailorResume) await bus.emitEvent(prepared.applicationId, 'LOG', TAILOR_LATER_NOTE);
                await enqueue(prepared.applicationId, { tailor: autoTailorResume });
                return { id, applicationId: prepared.applicationId, success: true };
              } catch (err) {
                return { id, error: (err as Error).message, code: 'ERROR', success: false };
              }
            }),
          );

          // Collect results from batch
          for (const result of results) {
            if (result.status === 'fulfilled') {
              if (result.value.success) {
                if (!result.value.alreadyRunning) {
                  queued.push({ id: result.value.id, applicationId: result.value.applicationId });
                }
              } else {
                failed.push({ id: result.value.id, error: result.value.error, code: result.value.code });
              }
            } else {
              failed.push({ id: 'unknown', error: result.reason.message, code: 'ERROR' });
            }
          }
        }
      });
    } catch (err) {
      return reply.code(409).send({ error: (err as Error).message });
    }

    // Once for the batch, not once per job: it re-reads every unscored lead.
    void rescoreLexical(profile.id).catch(() => {});
    return { queued, failed, concurrency: CONCURRENCY, waiting: queuedRuns().length };
  });
}
