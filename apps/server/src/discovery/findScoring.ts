import { deepScoreLeads } from './deepScore.js';
import { log } from './findLog.js';
import type { JobSearchReport } from './findTypes.js';
import type { IntakeTally } from './leadIntake.js';
import { rescoreLexical } from './rescoring/lexicalRescoring.js';
import type { SearchProgress } from './searchRunState.js';
import type { TargetCompany } from './topCompanies.js';

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/** Deep-score the most promising leads, then re-rank what was already queued. */
export async function scoreAndRescore(
  profileId: string,
  deepScoreTop: number,
  companies: TargetCompany[],
  tally: IntakeTally,
  report: JobSearchReport,
  progress: SearchProgress,
): Promise<void> {
  const fresh = tally.fresh;
  progress.phase = 'scoring';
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
    report.deepScored = deepScoreResult.deepScored;
    report.errors.push(...deepScoreResult.errors.map(e => ({ where: `scoring ${e.company}`, error: e.error })));
    log(`deep scoring done: ${report.deepScored} lead(s) scored${deepScoreResult.errors.length ? `, ${deepScoreResult.errors.length} error(s)` : ''}${companies.length === 1 ? ' (single-company scope)' : ''}`);
  } else {
    log('deep scoring skipped: deepScoreTop is 0');
  }

  // Re-rank what was already in the queue too. Leads stored before the resume
  // was uploaded - or before the scorer learned to use it - keep the score
  // they were created with unless something goes back for them.
  log('re-ranking existing queue leads (lexical rescore)');
  report.rerankedExisting = await rescoreLexical(profileId);
  log(`re-ranking done: ${report.rerankedExisting} existing lead(s) updated`);

  progress.phase = 'done';
  log(`search finished: ${report.newLeads} new lead(s), ${report.jobsSeen} relevant posting(s), ${report.deepScored} deep-scored, ${report.errors.length} error(s)`);
}
