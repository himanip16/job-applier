import { deepScoreLeads } from './deepScore.js';
import { log } from './findLog.js';
import type { IntakeTally } from './leadIntake.js';
import { rescoreLexical } from './rescoring/lexicalRescoring.js';
import type { TargetCompany } from './topCompanies.js';

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/** What the scoring pass changed, for the report the caller owns. */
export interface ScoringResult {
  deepScored: number;
  errors: { where: string; error: string }[];
  rerankedExisting: number;
}

/** Deep-score the most promising leads, then re-rank what was already queued. */
export async function scoreAndRescore(
  profileId: string,
  deepScoreTop: number,
  companies: TargetCompany[],
  tally: IntakeTally,
): Promise<ScoringResult> {
  const fresh = tally.fresh;
  let deepScored = 0;
  const errors: { where: string; error: string }[] = [];
  if (deepScoreTop > 0) {
    // A search of one company reads that company's new jobs; a full search
    // reads the best of everything still waiting, old leads included.
    // Use companies.length (actual companies read) not listed.length (intended)
    // so a single-company search that was skipped due to recent crawl doesn't
    // incorrectly trigger single-company deep-scoring.
    const deepScoreResult = await deepScoreLeads(
      profileId,
      deepScoreTop,
      companies.length === 1 ? { only: fresh.map((f) => f.id) } : {},
    );
    deepScored = deepScoreResult.deepScored;
    errors.push(...deepScoreResult.errors.map(e => ({ where: `scoring ${e.company}`, error: e.error })));
    log(`deep scoring done: ${deepScored} lead(s) scored${deepScoreResult.errors.length ? `, ${deepScoreResult.errors.length} error(s)` : ''}${companies.length === 1 ? ' (single-company scope)' : ''}`);
  } else {
    log('deep scoring skipped: deepScoreTop is 0');
  }

  // Re-rank what was already in the queue too. Leads stored before the resume
  // was uploaded - or before the scorer learned to use it - keep the score
  // they were created with unless something goes back for them.
  log('re-ranking existing queue leads (lexical rescore)');
  const rerankedExisting = await rescoreLexical(profileId);
  log(`re-ranking done: ${rerankedExisting} existing lead(s) updated`);

  return { deepScored, errors, rerankedExisting };
}
