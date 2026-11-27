import { prisma, type Prisma } from '../../lib/db.js';
import { renderCandidateContext } from '../../llm/candidateContext.js';
import {
  assessFit,
  assessFitBatch,
  blendScores,
  buildPreferences,
  buildRejectionHistory,
  loadScoringContext,
  scoreLexically,
  serialiseReasons,
} from '../scoring.js';
import { applyHardRules, candidateConstraints } from '../hardRules.js';
import { RescoreOutcome, RescoreFailure } from '../types/rescoring.js';
import { NO_DESCRIPTION_MESSAGE, DECLINED_MESSAGE } from '../constants/messages.js';

type Lead = Awaited<ReturnType<typeof prisma.jobLead.findFirstOrThrow>>;

/**
 * Reading postings properly, one batch at a time.
 *
 * A crawl only sends its top slice to a model, so most leads carry a keyword
 * score and a list of matched words. This is the "actually look at these"
 * path, and it exists as its own module because three callers want it: the
 * single-lead button, the "rescore the ones I picked" button, and the
 * automatic top-up after a crawl.
 *
 * Doing it as a batch is not just tidiness. The candidate context, the
 * preference summary and the rejection history are identical for every lead in
 * a run and cost three queries and a resume render to build, so building them
 * once per batch rather than once per lead is most of the work saved when you
 * tick twelve boxes.
 */

/**
 * Score a known set of leads with the model, in order, and report on each.
 *
 * Sequential on purpose: these are model calls, and a burst of twenty
 * parallel ones is the fastest way to earn the rate limit that the retry
 * layer then has to wait out.
 */
export async function rescoreLeads(profileId: string, leads: Lead[]): Promise<RescoreOutcome[]> {
  if (!leads.length) return [];

  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    include: { facts: true },
  });
  if (!profile) throw new Error('No profile to score against.');

  const [preferences, rejectionHistory, scoring] = await Promise.all([
    buildPreferences(profileId),
    buildRejectionHistory(profileId),
    loadScoringContext(profileId),
  ]);
  const candidateContext = renderCandidateContext(profile, profile.resumeText);
  const constraints = candidateConstraints(profile);

  const outcomes: RescoreOutcome[] = [];
  for (const lead of leads) {
    if (!lead.descriptionText) {
      outcomes.push({
        id: lead.id,
        ok: false,
        reason: 'no-description',
        error: NO_DESCRIPTION_MESSAGE,
      });
      continue;
    }

    const job = {
      title: lead.title,
      companyName: lead.companyName,
      location: lead.location ?? undefined,
      descriptionText: lead.descriptionText,
      remote: lead.remote ? 'remote' as const : 'unknown' as const,
    };

    try {
      const raw = await assessFit({
        candidateContext,
        preferences,
        rejectionHistory,
        candidateYears: constraints.candidateYears,
        job,
      });
      if (!raw) {
        outcomes.push({ id: lead.id, ok: false, reason: 'declined', error: DECLINED_MESSAGE });
        continue;
      }
      const fit = applyHardRules(raw, {
        candidateYears: constraints.candidateYears,
        needsSponsorship: constraints.needsSponsorship,
        salaryExpectations: constraints.salaryExpectations,
        currentCTC: constraints.currentCTC,
        job
      });
      const lex = scoreLexically(job, scoring);
      const blended = blendScores(fit, lex);

      // Ranking never changes a candidate decision. Low scores remain reviewable.
      await prisma.jobLead.update({
        where: { id: lead.id },
        data: {
          score: blended,
          scoreReasons: serialiseReasons(lex, fit) as Prisma.InputJsonValue,
          deepScored: true,
          scoredAt: new Date(),
        },
      });
      outcomes.push({ id: lead.id, ok: true, score: blended });
    } catch (err) {
      // A scoring failure must never lose the lead: it keeps the lexical score
      // it already had and can be picked again.
      // The lead remains in its current state (not marked as deep-scored if it wasn't)
      outcomes.push({ id: lead.id, ok: false, reason: 'failed', error: (err as Error).message });
    }
  }
  return outcomes;
}

/**
 * Score leads using batch LLM calls to reduce the number of API calls.
 * This is more efficient when rescoring many jobs at once.
 */
export async function rescoreLeadsBatch(profileId: string, leads: Lead[]): Promise<RescoreOutcome[]> {
  if (!leads.length) return [];

  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    include: { facts: true },
  });
  if (!profile) throw new Error('No profile to score against.');

  const [preferences, rejectionHistory, scoring] = await Promise.all([
    buildPreferences(profileId),
    buildRejectionHistory(profileId),
    loadScoringContext(profileId),
  ]);
  const candidateContext = renderCandidateContext(profile, profile.resumeText);
  const constraints = candidateConstraints(profile);

  // Cache: skip leads that were scored in the last 24 hours to avoid re-scoring on refreshes
  const SCORE_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
  const now = new Date();
  const cachedLeads = leads.filter(l => l.scoredAt && (now.getTime() - l.scoredAt.getTime()) < SCORE_CACHE_TTL_MS);
  const needsScoring = leads.filter(l => !l.scoredAt || (now.getTime() - l.scoredAt.getTime()) >= SCORE_CACHE_TTL_MS);

  // Add outcomes for cached leads
  const outcomes: RescoreOutcome[] = cachedLeads.map(lead => ({
    id: lead.id,
    ok: true,
    score: lead.score,
  }));

  // Filter out leads without descriptions from those that need scoring
  const validLeads = needsScoring.filter(l => l.descriptionText);
  const withoutDesc = needsScoring.filter(l => !l.descriptionText);

  outcomes.push(...withoutDesc.map(lead => ({
    id: lead.id,
    ok: false,
    reason: 'no-description' as const,
    error: NO_DESCRIPTION_MESSAGE,
  })));

  if (!validLeads.length) return outcomes;

  // Process in batches of 5 to balance between single-call efficiency and token limits
  // Batches are processed sequentially to maintain order, but each batch call
  // is limited by the LLM concurrency control in client.ts
  const BATCH_SIZE = 5;
  for (let i = 0; i < validLeads.length; i += BATCH_SIZE) {
    const batch = validLeads.slice(i, i + BATCH_SIZE);
    const jobs = batch.map(lead => ({
      title: lead.title,
      companyName: lead.companyName,
      location: lead.location ?? undefined,
      descriptionText: lead.descriptionText ?? '', // Ensure string, not null
      remote: lead.remote ? 'remote' as const : 'unknown' as const,
    }));

    // Track which leads were successfully processed in batch to avoid duplicates in fallback
    const processedLeadIds = new Set<string>();

    try {
      const assessments = await assessFitBatch({
        candidateContext,
        preferences,
        rejectionHistory,
        jobs
      });

      for (let j = 0; j < batch.length; j++) {
        const lead = batch[j];
        if (!lead) continue;

        // Bounds check: ensure assessments has enough items
        if (j >= assessments.length) {
          outcomes.push({ id: lead.id, ok: false, reason: 'failed', error: 'Assessment missing for this lead' });
          continue;
        }

        const raw = assessments[j];

        if (!raw) {
          outcomes.push({ id: lead.id, ok: false, reason: 'declined', error: DECLINED_MESSAGE });
          processedLeadIds.add(lead.id);
          continue;
        }

        const job = jobs[j];
        if (!job) {
          outcomes.push({ id: lead.id, ok: false, reason: 'failed', error: 'Job data missing' });
          processedLeadIds.add(lead.id);
          continue;
        }

        const fit = applyHardRules(raw, {
          candidateYears: constraints.candidateYears,
          needsSponsorship: constraints.needsSponsorship,
          salaryExpectations: constraints.salaryExpectations,
          currentCTC: constraints.currentCTC,
          job
        });
        const lex = scoreLexically(job, scoring);
        const blended = blendScores(fit, lex);

        await prisma.jobLead.update({
          where: { id: lead.id },
          data: {
            score: blended,
            scoreReasons: serialiseReasons(lex, fit) as Prisma.InputJsonValue,
            deepScored: true,
            scoredAt: new Date(),
          },
        });
        outcomes.push({ id: lead.id, ok: true, score: blended });
        processedLeadIds.add(lead.id);
      }
    } catch (err) {
      // If batch fails, fall back to individual scoring for this batch
      console.error('Batch scoring failed for batch, falling back to individual:', err);
      for (const lead of batch) {
        // Skip leads that were already processed before the batch failed
        if (processedLeadIds.has(lead.id)) {
          continue;
        }

        const job = {
          title: lead.title,
          companyName: lead.companyName,
          location: lead.location ?? undefined,
          descriptionText: lead.descriptionText ?? '', // Ensure string, not null
          remote: lead.remote ? 'remote' as const : 'unknown' as const,
        };

        try {
          const raw = await assessFit({ candidateContext, preferences, rejectionHistory, job });
          if (!raw) {
            outcomes.push({ id: lead.id, ok: false, reason: 'declined', error: DECLINED_MESSAGE });
            continue;
          }
          const fit = applyHardRules(raw, {
            candidateYears: constraints.candidateYears,
            needsSponsorship: constraints.needsSponsorship,
            salaryExpectations: constraints.salaryExpectations,
            currentCTC: constraints.currentCTC,
            job
          });
          const lex = scoreLexically(job, scoring);
          const blended = blendScores(fit, lex);
          await prisma.jobLead.update({
            where: { id: lead.id },
            data: {
              score: blended,
              scoreReasons: serialiseReasons(lex, fit) as Prisma.InputJsonValue,
              deepScored: true,
              scoredAt: new Date(),
            },
          });
          outcomes.push({ id: lead.id, ok: true, score: blended });
        } catch (innerErr) {
          // Lead remains unscored (deepScored = false) with its lexical score
          outcomes.push({ id: lead.id, ok: false, reason: 'failed', error: (innerErr as Error).message });
        }
      }
    }
  }

  return outcomes;
}

/**
 * Rescore exactly the leads the candidate ticked.
 *
 * Ids that do not belong to this profile come back as `not-found` rather than
 * being silently dropped, so a stale page cannot make the button look like it
 * did less than it claims.
 */
export async function rescoreByIds(profileId: string, ids: string[]): Promise<RescoreOutcome[]> {
  const unique = [...new Set(ids)];
  const leads = await prisma.jobLead.findMany({ where: { id: { in: unique }, profileId } });
  const byId = new Map(leads.map((l) => [l.id, l]));

  const found = unique.filter((id) => byId.has(id)).map((id) => byId.get(id)!);
  const outcomes = await rescoreLeads(profileId, found);
  const scored = new Map(outcomes.map((o) => [o.id, o]));

  // Reported in the order they were asked for, so the UI can line results up
  // against the boxes that were ticked.
  return unique.map(
    (id) =>
      scored.get(id) ?? {
        id,
        ok: false,
        reason: 'not-found' as const,
        error: 'That job is no longer in your list.',
      },
  );
}
