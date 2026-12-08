import { prisma, Prisma } from '../../lib/db.js';
import { loadScoringContext, scoreLexically, serialiseReasons } from '../scoring.js';

/**
 * Coalesce rescoreLexical calls per profile to avoid redundant re-rankings.
 *
 * Multiple operations (reject, shortlist, apply, applied) trigger rescoreLexical,
 * which can be expensive. This ensures only one rescore runs at a time per profile,
 * and if multiple requests come in while one is running, only one more runs after.
 */
const pendingRescores = new Map<string, { timer: NodeJS.Timeout; count: number }>();
const RESCORE_COALESCE_MS = 500; // Wait 500ms for more requests before running

/**
 * Re-apply the lexical score to every undecided lead.
 *
 * Called immediately after each decision, because the whole promise of the
 * triage queue is that rejecting one job re-ranks the ones like it. Without
 * this, the sibling posting two rows down keeps the score it was crawled with
 * and the learning is invisible until the next crawl.
 *
 * No model calls; database writes are batched to keep decisions responsive.
 *
 * Leads that have had a model read keep it - their score is a blend the model
 * dominates, so re-deriving it from word counts alone would be a downgrade.
 * Their lexical component is refreshed on the next full rescore instead.
 */
export async function rescoreLexical(profileId: string): Promise<number> {
  // If a rescore is already pending for this profile, just increment the count
  const existing = pendingRescores.get(profileId);
  if (existing) {
    existing.count++;
    return 0; // Return 0 to indicate this was coalesced
  }

  // Set up a new pending rescore
  const timer = setTimeout(async () => {
    const pending = pendingRescores.get(profileId);
    if (!pending) return;

    // Clear the pending entry
    pendingRescores.delete(profileId);

    // Run the actual rescore
    try {
      await rescoreLexicalImpl(profileId);
    } catch (error) {
      console.error(`Error in coalesced rescore for profile ${profileId}:`, error);
    }

    // If more requests came in while this was running, schedule another
    if (pending.count > 1) {
      await rescoreLexical(profileId);
    }
  }, RESCORE_COALESCE_MS);

  pendingRescores.set(profileId, { timer, count: 1 });
  return 0; // Return 0 to indicate this was deferred
}

async function rescoreLexicalImpl(profileId: string): Promise<number> {
  const scoring = await loadScoringContext(profileId);
  const leads = await prisma.jobLead.findMany({
    where: { profileId, status: 'NEW', deepScored: false },
  });

  const scores = leads.map(lead => {
    const lex = scoreLexically({
      title: lead.title,
      descriptionText: lead.descriptionText ?? '',
      location: lead.location ?? undefined,
    }, scoring);
    return { id: lead.id, score: lex.score, reasons: JSON.stringify(serialiseReasons(lex, null)) };
  });
  let updated = 0;
  // Bound statement size for larger queues. A concurrent decision/model score
  // wins: re-check eligibility at the write, not only when reading the queue.
  for (let offset = 0; offset < scores.length; offset += 100) {
    const values = scores.slice(offset, offset + 100).map(row =>
      Prisma.sql`(${row.id}::text, ${row.score}::double precision, ${row.reasons}::jsonb)`,
    );
    updated += await prisma.$executeRaw(Prisma.sql`
      UPDATE job_leads AS lead SET score = scores.score,
        "scoreReasons" = scores.reasons, "scoredAt" = NOW()
      FROM (VALUES ${Prisma.join(values)}) AS scores(id, score, reasons)
      WHERE lead.id = scores.id AND lead."profileId" = ${profileId}
        AND lead.status = 'NEW' AND lead."deepScored" = false
    `);
  }
  return updated;
}
