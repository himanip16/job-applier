import { log } from './findLog.js';
import { openRunSession, searchSettings } from './findSession.js';
import { planSearch, selectCompanies } from './findPlanning.js';
import { admitUndecidedCatalog, queueFreshApplications } from './findIntake.js';
import { readAllCompanies } from './findReading.js';
import {
  countTitleMatches,
  emptyReport,
  logRunRejections,
  logRunSummary,
  sortBoardsByCompanyOrder,
  summarizeRun,
} from './findReport.js';
import { scoreAndRescore } from './findScoring.js';
import type { FindJobsOptions, JobSearchReport } from './findTypes.js';
import type { TargetCompany } from './topCompanies.js';
import {
  acquireSearchLock,
  finishSearchProgress,
  releaseSearchLock,
} from './searchRunState.js';

export type { SearchProgress } from './searchRunState.js';
export type {
  BoardOutcome,
  FindJobsDeps,
  FindJobsOptions,
  JobSearchReport,
  SearchProgressSnapshot,
} from './findTypes.js';

/**
 * Finding openings at the companies worth working for.
 *
 * Search used to be an open web search over every ATS board, which surfaced
 * whoever ranked for the query - mostly small startups. Now it reads the
 * best-paying companies directly (topCompanies.ts), each through the crawler
 * that fits its careers site: a board API for Greenhouse/Lever/Ashby, a
 * careers-site API for Workday, Eightfold, Google, Apple and the rest, and a
 * headless-browser crawl for the few with nothing better.
 *
 * The shape is plan -> read -> filter:
 *
 *  1. Turn the profile into role titles (the same plan as before).
 *  2. Read every target company, passing those titles and the country so the
 *     big sites search server-side instead of handing back thousands of roles.
 *  3. Keep what matches the plan, in the chosen country, not too senior.
 *
 * Optional open search uses Firecrawl credits to find additional boards.
 * Everything joins the same scoring, triage and learning pipeline.
 *
 * This file is the entry point and the phase order. The phases live in:
 * findPlanning.ts (plan and company selection), findSession.ts (run state),
 * findReading.ts (reading and throttling), findIntake.ts (intake batches),
 * findReport.ts (the report) and findScoring.ts (scoring).
 */

/** Maximum time for the entire search operation before timing out. */
const OVERALL_SEARCH_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * How long an aborted search may take to wind down before the timeout is
 * reported anyway. The run's final intake flush saves leads, and that write
 * must finish before the caller is told the search timed out.
 */
const ABORT_DRAIN_MS = 30_000;

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function findJobs(profileId: string, opts: FindJobsOptions = {}): Promise<JobSearchReport> {
  const startedAt = Date.now();
  log(`search requested for profile ${profileId} (mode=${opts.mode ?? 'incremental'}${opts.force ? ', force' : ''}${opts.dryRun ? ', dry run' : ''}${opts.catalogOnly ? ', catalog only' : ''}${opts.country ? `, country=${opts.country}` : ''}${opts.maxBoards ? `, maxBoards=${opts.maxBoards}` : ''})`);
  acquireSearchLock(profileId, log);
  log(`search lock acquired for profile ${profileId}; overall timeout is ${OVERALL_SEARCH_TIMEOUT_MS / 60_000} min`);
  try {
    return await withOverallTimeout((signal) => runSearch(profileId, opts, signal));
  } finally {
    releaseSearchLock(profileId);
    finishSearchProgress(profileId);
    log(`search lock released for profile ${profileId} after ${Math.round((Date.now() - startedAt) / 1000)}s`);
  }
}

/**
 * Run a search with the overall deadline, aborting its signal when it passes.
 *
 * The race alone would reject at the deadline while the search kept running:
 * its final intake flush could then save leads after the caller already saw a
 * timeout, and the lock would be released underneath it. So after aborting we
 * wait for the work to settle (briefly) before reporting the timeout.
 */
async function withOverallTimeout<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const workPromise = work(controller.signal);
  // The deadline may win the race; the work's later rejection is then nobody's.
  workPromise.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      workPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Search timed out after ${OVERALL_SEARCH_TIMEOUT_MS / 60_000} minutes`));
        }, OVERALL_SEARCH_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    if (controller.signal.aborted) await drainAbortedWork(workPromise);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Let an aborted search reach its finally flush, but never wait on it forever. */
async function drainAbortedWork(work: Promise<unknown>): Promise<void> {
  log(`search timed out; waiting up to ${ABORT_DRAIN_MS / 1000}s for the aborted run to save what it read`);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work.catch(() => {}),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, ABORT_DRAIN_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One search, as a sequence of named phases. Each phase below owns one
 * responsibility; this function only decides their order.
 */
async function runSearch(
  profileId: string,
  opts: FindJobsOptions,
  signal?: AbortSignal,
): Promise<JobSearchReport> {
  const settings = searchSettings(opts);
  const report = emptyReport();

  const planned = await planSearch(profileId, opts, settings);
  report.planSource = planned.plan.source;
  report.roleTitles = planned.plan.roleTitles;
  report.notes.push(...planned.plan.notes);
  report.queries = planned.plan.roleTitles.map((query) => ({ query, hits: 0 }));

  const selection = await selectCompanies(opts, settings);
  report.noSource = selection.noSource;
  report.recentlyCrawled = selection.recentlyCrawled;
  report.notes.push(...selection.notes);
  if (opts.dryRun) return reportDryRun(report, selection.companies);
  if (!planned.plan.roleTitles.length) return reportNoRoleTitles(report);

  const session = await openRunSession(profileId, opts, planned, selection.companies, report);
  log(`starting read phase: ${selection.companies.length} company(ies) with concurrency ${settings.concurrency} for ${planned.plan.roleTitles.map((t) => `"${t}"`).join(', ')}`);

  // Leftovers from an earlier attempt of this run, admitted before any new read.
  await admitUndecidedCatalog(session, selection.cooledCompanies);

  await readAllCompanies({ session, settings, plan: planned.plan, target: planned.target, companies: selection.companies, doneKeys: selection.doneKeys, signal });

  if (signal?.aborted) {
    log('search aborted; returning the partial report (leads admitted so far are saved)');
    if (opts.queueApplications !== false) await queueFreshApplications(session);
    return report;
  }

  sortBoardsByCompanyOrder(report, selection.companies);

  session.progress.phase = 'scoring';
  log(`intake done: ${session.tally.saved} lead(s) saved, ${session.tally.relevant} relevant posting(s), ${(Object.values(session.tally.rejected) as number[]).reduce((a, b) => a + b, 0)} rejected`);

  logRunRejections(session.tally);

  report.queries = countTitleMatches(session.fetched, planned.plan, session.intake);
  const summary = summarizeRun(
    session.tally,
    report.boards,
    selection.companies,
    planned.target,
    report.errors.length + session.tally.errors.length,
  );
  const { notes, ...fields } = summary;
  Object.assign(report, fields);
  report.notes.push(...notes);
  report.errors.push(...session.tally.errors);
  logRunSummary(report, session.tally);

  const scoring = await scoreAndRescore(profileId, settings.deepScoreTop, selection.companies, session.tally);
  report.deepScored = scoring.deepScored;
  report.errors.push(...scoring.errors);
  report.rerankedExisting = scoring.rerankedExisting;
  session.progress.phase = 'done';

  // Queue new leads for auto-apply (batches of 5, no tailoring), after deep
  // scoring so the applications see the final scores.
  if (opts.queueApplications !== false) await queueFreshApplications(session);
  else log('application queuing disabled for this search; the caller creates applications');

  return report;
}

function reportDryRun(report: JobSearchReport, companies: TargetCompany[]): JobSearchReport {
  report.boards = companies.map((c) => ({ ats: c.source, slug: c.handle, company: c.company, openings: 0, kept: 0 }));
  report.notes.push(
    `Dry run: this would read the ${companies.length} best-paying companies (${companies
      .slice(0, 5)
      .map((c) => c.company)
      .join(', ')}, ...) for these roles. Nothing was read.`,
  );
  log(`dry run: stopping before reading any site (would read ${companies.length} company(ies))`);
  return report;
}

function reportNoRoleTitles(report: JobSearchReport): JobSearchReport {
  report.notes.push('The plan came back with no role titles, so there was nothing to match postings against.');
  log('stopping: the plan produced no role titles, so there is nothing to match postings against');
  return report;
}

export { canonicalUrl } from './jobSearchUtils.js';
