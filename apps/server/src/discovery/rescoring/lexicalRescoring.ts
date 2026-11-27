import { prisma } from '../../lib/db.js';
import { loadScoringContext, scoreLexically, serialiseReasons } from '../scoring.js';

/**
 * Re-apply the lexical score to every undecided lead.
 *
 * Called immediately after each decision, because the whole promise of the
 * triage queue is that rejecting one job re-ranks the ones like it. Without
 * this, the sibling posting two rows down keeps the score it was crawled with
 * and the learning is invisible until the next crawl.
 *
 * Free to run: no network, no model, and a queue is tens of rows.
 *
 * Leads that have had a model read keep it - their score is a blend the model
 * dominates, so re-deriving it from word counts alone would be a downgrade.
 * Their lexical component is refreshed on the next full rescore instead.
 */
export async function rescoreLexically(profileId: string): Promise<number> {
  const scoring = await loadScoringContext(profileId);
  const leads = await prisma.jobLead.findMany({
    where: { profileId, status: 'NEW', deepScored: false },
  });

  let updated = 0;
  for (const lead of leads) {
    const lex = scoreLexically(
      {
        title: lead.title,
        descriptionText: lead.descriptionText ?? '',
        location: lead.location ?? undefined,
      },
      scoring,
    );

    await prisma.jobLead.update({
      where: { id: lead.id },
      data: {
        score: lex.unreadScore,
        scoreReasons: serialiseReasons(lex, null),
        deepScored: false,
        scoredAt: new Date(),
      },
    });
    updated++;
  }
  return updated;
}
