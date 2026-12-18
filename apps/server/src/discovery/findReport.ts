import type { Country } from '@ja/shared';
import { log } from './findLog.js';
import type { FetchedCompany } from './findSession.js';
import type { BoardOutcome, JobSearchReport } from './findTypes.js';
import { MAX_POSTING_AGE_DAYS } from './jobFilters.js';
import type { Intake, IntakeTally, ScoreBands } from './leadIntake.js';
import { screen, type Rejection } from './screening.js';
import { jobMatchesPlan, type SearchPlan } from './searchQueries.js';
import type { TargetCompany } from './topCompanies.js';

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

/** A run that reads at least this many openings and keeps none is worth flagging. */
const SUSPECT_MIN_FETCHED = 200;
/** A single rejection rule taking this share of the funnel deserves a note. */
const DOMINANT_RULE_SHARE = 0.7;
/** Below this many rejections a lopsided funnel is just a small run. */
const DOMINANT_RULE_MIN_REJECTIONS = 20;

export const emptyReport = (): JobSearchReport => ({
  planSource: 'profile',
  roleTitles: [],
  queries: [],
  rerankedExisting: 0,
  boards: [],
  jobsSeen: 0,
  jobsFetched: 0,
  newLeads: 0,
  skippedAlreadySeen: 0,
  skippedTooSenior: 0,
  skippedTooJunior: 0,
  skippedTooOld: 0,
  skippedOtherCountry: 0,
  skippedOffPlan: 0,
  skippedWrongDomain: 0,
  droppedExamples: { offPlan: [], wrongDomain: [], tooOld: [], tooSenior: [], tooJunior: [], otherCountry: [] },
  keptUnknownLocation: 0,
  noSource: [],
  recentlyCrawled: [],
  deepScored: 0,
  companiesRegistered: 0,
  rejectionsByRule: [],
  scoreBands: { under15: 0, from15to24: 0, from25to39: 0, from40: 0 },
  nearMiss: 0,
  status: 'ok',
  notes: [],
  errors: [],
});

/**
 * Report in pay order, not in whichever order the sites happened to answer.
 *
 * Only the boards are sorted. Intake has already run over the fetched jobs in
 * read order, so sorting those afterwards does nothing useful - and would
 * break the "admitted so far" index if intake ever ran again.
 */
export function sortBoardsByCompanyOrder(report: JobSearchReport, companies: TargetCompany[]): void {
  const rank = new Map(companies.map((c, i) => [c.company, i]));
  report.boards.sort((a, b) => rank.get(a.company)! - rank.get(b.company)!);
}

/**
 * Count which planned role matched each posting.
 *
 * Each company's jobs were screened and saved as it answered. The big sites'
 * own search is loose - Apple answers "Software Engineer" with retail
 * specialists - so the plan's titles were the real gate; count what each
 * title caught.
 */
export function countTitleMatches(
  fetched: FetchedCompany[],
  plan: SearchPlan,
  intake: Intake,
): { query: string; hits: number }[] {
  const queries = plan.roleTitles.map((query) => ({ query, hits: 0 }));
  log(`counting which planned role matched each of ${fetched.reduce((sum, f) => sum + f.jobs.length, 0)} posting(s)`);
  for (const { jobs } of fetched) {
    for (const job of jobs) {
      if (screen(job, intake.rules)) continue;
      for (const q of queries) if (jobMatchesPlan(job, [q.query], plan.targetSkills)) q.hits++;
    }
  }
  log(`title match counts: ${queries.map((q) => `"${q.query}"=${q.hits}`).join(', ') || '(no planned roles)'}`);
  return queries;
}

export const sortedRejections = (tally: IntakeTally): Rejection[] =>
  (Object.keys(tally.rejected) as Rejection[])
    .filter(r => tally.rejected[r] > 0)
    .sort((a, b) => tally.rejected[b] - tally.rejected[a]);

export function logRunRejections(tally: IntakeTally): void {
  const rejectedSorted = sortedRejections(tally);
  if (!rejectedSorted.length) return;
  log(`  run rejections: ${rejectedSorted.map(r => `${r}=${tally.rejected[r]}`).join(', ')}`);
  for (const r of rejectedSorted) {
    const examples = tally.examples[r];
    if (examples.length) log(`    ${r}: ${examples.slice(0, 5).join(' | ')}`);
  }
}

/** The report fields that follow from a run's tally and board outcomes. */
export interface RunSummary {
  jobsSeen: number;
  jobsFetched: number;
  newLeads: number;
  keptUnknownLocation: number;
  skippedAlreadySeen: number;
  skippedTooSenior: number;
  skippedTooJunior: number;
  skippedTooOld: number;
  skippedOtherCountry: number;
  skippedOffPlan: number;
  skippedWrongDomain: number;
  droppedExamples: JobSearchReport['droppedExamples'];
  rejectionsByRule: JobSearchReport['rejectionsByRule'];
  scoreBands: ScoreBands;
  nearMiss: number;
  status: JobSearchReport['status'];
  notes: string[];
}

/**
 * Everything the report says about a finished run, as a pure function of its
 * numbers: the funnel, the rejection shares and the notes worth showing.
 *
 * No logging, no database, no session state. `errorCount` stands in for the
 * errors collected elsewhere, so this is testable with a hand-made tally.
 */
function buildReport(
  tally: IntakeTally,
  boards: BoardOutcome[],
  companies: TargetCompany[],
  target?: Country,
  errorCount = 0,
): RunSummary {
  const rejectedTotal = (Object.values(tally.rejected) as number[]).reduce((a, b) => a + b, 0);
  // Same rules as the per-company numbers, plus the drops that happen after
  // screening (score cutoff, queue cap). Biggest first, so the rule taking the
  // most is the first thing read.
  const rejectionsByRule = (Object.entries(tally.rejected) as [Rejection, number][])
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([rule, count]) => ({ rule, count, share: rejectedTotal ? count / rejectedTotal : 0 }));
  const jobsFetched = boards.reduce((sum, b) => sum + b.openings, 0);
  const notes: string[] = [];
  let status: JobSearchReport['status'] = 'ok';

  const dominant = rejectionsByRule[0];
  if (dominant && dominant.count >= DOMINANT_RULE_MIN_REJECTIONS && dominant.share >= DOMINANT_RULE_SHARE) {
    notes.push(
      `Most postings were dropped for "${dominant.rule}" (${dominant.count} of ${rejectedTotal}, ${Math.round(dominant.share * 100)}%) - check that rule first if the results look too narrow.`,
    );
  }
  if (jobsFetched >= SUSPECT_MIN_FETCHED && tally.saved === 0) {
    status = 'suspect';
    notes.push(
      `Read ${jobsFetched} openings but kept none. That is usually a filter that is too strict, not an empty market - the funnel in the report shows which stage dropped them.`,
    );
  }
  const scored = Object.values(tally.scoreBands).reduce((a, b) => a + b, 0);
  if (tally.nearMiss > 0 && scored > 0 && tally.nearMiss >= Math.max(10, Math.round(scored * 0.2))) {
    notes.push(
      `${tally.nearMiss} of ${scored} scored posting(s) fell just under the ${tally.scoreCutoff}-point cutoff; a lower cutoff or a low-confidence tier would keep them.`,
    );
  }
  const parseFailed = boards.filter((b) => b.status === 'parse-failed').length;
  if (parseFailed) {
    notes.push(`${parseFailed} careers page(s) loaded but could not be parsed - their layouts may have changed.`);
  }
  const needsAdapter = boards.filter((b) => b.status === 'needs-adapter').length;
  if (needsAdapter) {
    notes.push(
      `${needsAdapter} careers site(s) need a real adapter - the generic crawl returned nothing, so treat them as unread, not as having no openings.`,
    );
  }
  if (tally.rejected.tooOld) {
    notes.push(`Skipped ${tally.rejected.tooOld} posting(s) older than ${MAX_POSTING_AGE_DAYS} days.`);
  }
  if (!tally.relevant && !errorCount && companies.length && !needsAdapter) {
    notes.push(
      `No matching openings were returned by the ${companies.length} companies for these roles${
        target ? ` in ${target.name}` : ''
      }. Check source coverage and filter exclusions below before broadening the roles on your profile.`,
    );
  }
  const rejectedSorted = sortedRejections(tally);
  if (tally.saved === 0 && rejectedSorted.length) {
    const top = rejectedSorted.slice(0, 3).map((r) => `${tally.rejected[r]} ${r}`).join(', ');
    notes.push(`No new leads this run; rejections: ${top}${rejectedSorted.length > 3 ? ', …' : ''}.`);
  }

  return {
    jobsSeen: tally.relevant,
    jobsFetched,
    newLeads: tally.saved,
    keptUnknownLocation: tally.unknownLocation,
    skippedAlreadySeen: tally.rejected.alreadySeen,
    skippedTooSenior: tally.rejected.tooSenior,
    skippedTooJunior: tally.rejected.tooJunior,
    skippedTooOld: tally.rejected.tooOld,
    skippedOtherCountry: tally.rejected.otherCountry,
    skippedOffPlan: tally.rejected.offPlan,
    skippedWrongDomain: tally.rejected.wrongDomain,
    droppedExamples: {
      offPlan: tally.examples.offPlan, wrongDomain: tally.examples.wrongDomain,
      tooOld: tally.examples.tooOld, tooSenior: tally.examples.tooSenior, tooJunior: tally.examples.tooJunior, otherCountry: tally.examples.otherCountry,
    },
    rejectionsByRule,
    scoreBands: tally.scoreBands,
    nearMiss: tally.nearMiss,
    status,
    notes,
  };
}

/** The summary a finished run's tally and board outcomes add up to. */
export function summarizeRun(
  tally: IntakeTally,
  boards: BoardOutcome[],
  companies: TargetCompany[],
  target?: Country,
  errorCount = 0,
): RunSummary {
  return buildReport(tally, boards, companies, target, errorCount);
}

/** Log the funnel the summary describes. */
export function logRunSummary(report: JobSearchReport, tally: IntakeTally): void {
  log(`${report.newLeads} new lead(s) from ${report.jobsSeen} relevant posting(s)`);
  log(`dropped ${report.skippedOffPlan} not in plan, ${report.skippedWrongDomain} not engineering`);
  log(`  scores: <15=${tally.scoreBands.under15}, 15-24=${tally.scoreBands.from15to24}, 25-39=${tally.scoreBands.from25to39}, 40+=${tally.scoreBands.from40} (cutoff ${tally.scoreCutoff}, ${tally.nearMiss} near miss)`);
  if (report.rejectionsByRule.length) {
    log(`  funnel: ${report.rejectionsByRule.map((r) => `${r.rule}=${r.count} (${Math.round(r.share * 100)}%)`).join(', ')}`);
  }
}
