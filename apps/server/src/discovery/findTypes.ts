import type { Country } from '@ja/shared';
import type { SearchProgress } from './searchRunState.js';
import type { SearchPlan } from './searchQueries.js';
import type { TargetCompany } from './topCompanies.js';
import type { DiscoveredJob, FetchHints } from './sources/index.js';
import type { Rejection } from './screening.js';
import type { ScoreBands } from './leadIntake.js';

/**
 * The public shape of a "find jobs" run: its options, its report, and the
 * seams that make the whole flow testable without a network.
 */

export interface BoardOutcome {
  ats: string;
  slug: string;
  company: string;
  /** Openings the site reported for this search, or 0 if we could not reach it. */
  openings: number;
  /** How many became leads. */
  kept: number;
  /** Rejection reason counts for this company. */
  rejections?: Record<string, number>;
  error?: string;
  /**
   * Why a board returned nothing, when "failed" would be wrong:
   * - 'rate-limited': the site asked us to slow down (retry next run).
   * - 'fetch-failed': a careers page could not be loaded at all.
   * - 'parse-failed': a careers page loaded but yielded no postings, though
   *   it had posting-like links (or had postings on an earlier read) - the
   *   layout probably changed.
   * - 'parsed-empty': a careers page loaded cleanly and simply lists nothing.
   * - 'needs-adapter': the generic crawl cannot read this careers site
   *   (JS-rendered postings, a bot wall, or a source the curated list knows is
   *   unreadable), so its zero is not evidence of no openings.
   */
  status?: 'rate-limited' | 'fetch-failed' | 'parse-failed' | 'parsed-empty' | 'needs-adapter';
  warnings?: string[];
}

export interface JobSearchReport {
  planSource: SearchPlan['source'];
  roleTitles: string[];
  /** One entry per role title searched for, with how many relevant postings matched it. */
  queries: { query: string; hits: number }[];
  boards: BoardOutcome[];
  jobsSeen: number;
  /** All postings returned by sources, before intake filters. */
  jobsFetched: number;
  newLeads: number;
  skippedAlreadySeen: number;
  skippedTooSenior: number;
  skippedTooJunior: number;
  /** Posted more than MAX_POSTING_AGE_DAYS ago. */
  skippedTooOld: number;
  /** Outside the country you chose to search in, and not remote. */
  skippedOtherCountry: number;
  /** Titles that matched none of the planned roles. */
  skippedOffPlan: number;
  /** Sales, recruiting, legal and the like - not engineering, whatever the keywords. */
  skippedWrongDomain: number;
  /** A few titles behind each of those two counts, so a filter that is too strict is visible. */
  droppedExamples: { offPlan: string[]; wrongDomain: string[]; tooOld: string[]; tooSenior: string[]; tooJunior: string[]; otherCountry: string[] };
  /** Kept postings that did not say where they are: in the queue as "Location unknown". */
  keptUnknownLocation: number;
  /**
   * Listed companies with nothing to read: a bare domain instead of a careers
   * API or page. Not an error - nobody has set their source up yet.
   */
  noSource: string[];
  /** Read successfully within the last few hours, so not read again (crawlTracker.ts). */
  recentlyCrawled: { company: string; crawledAt: string }[];
  deepScored: number;
  companiesRegistered: number;
  /** Leads already in the queue whose cheap score was recomputed afterwards. */
  rerankedExisting: number;
  /**
   * Every rejection this run, by rule, biggest first. Sums the same funnel as
   * the per-company numbers, and includes the drops that happen after
   * screening (score cutoff, queue cap).
   */
  rejectionsByRule: { rule: Rejection; count: number; share: number }[];
  /** Lexical-score bands of postings that passed every screening rule. */
  scoreBands: ScoreBands;
  /** Scored postings just under the cutoff that a lower one would have kept. */
  nearMiss: number;
  /**
   * 'suspect' when the run's own numbers do not add up - many openings read,
   * nothing kept - so the page can say that instead of a plain "0 new jobs".
   */
  status: 'ok' | 'suspect';
  notes: string[];
  errors: { where: string; error: string }[];
}

/** Seams, so the whole flow is testable without a network. */
export interface FindJobsDeps {
  plan: (profileId: string, opts: { maxQueries: number; country?: Country; openToIndia?: boolean }) => Promise<SearchPlan>;
  companies: (limit: number) => TargetCompany[] | Promise<TargetCompany[]>;
  fetchCompany: (company: TargetCompany, hints: FetchHints) => Promise<DiscoveredJob[]>;
  /** Sites read within their source-specific recrawl window, keyed by crawlKey(source, handle). */
  recentCrawls: (refs: { source: string; handle: string }[]) => Promise<Map<string, Date>>;
}

export interface FindJobsOptions {
  /** Work out what it would search for and stop, without reading any site. */
  dryRun?: boolean;
  /** Match stored employer facts without making any source requests. */
  catalogOnly?: boolean;
  maxQueries?: number;
  /** Maximum number of top-ranked companies to consider. Defaults to all. */
  maxBoards?: number;
  deepScoreTop?: number;
  /** Where to look, as an ISO code. Asked for before every search. */
  country?: string;
  /** With no country: keep only jobs someone in India could take. */
  openToIndia?: boolean;
  /**
   * Discovery mode: 'incremental' (default) or 'full'.
   * - incremental: Only crawl companies whose cooldown has expired.
   * - full: Recheck all companies, ignoring the cooldown, with reduced concurrency.
   */
  mode?: 'incremental' | 'full';
  /** @deprecated Use mode: 'full' instead. Read every site, even ones read within their recrawl window. */
  force?: boolean;
  /**
   * Boards a previous attempt of this same run already finished. They are not
   * read again; their catalog postings still go through intake, so resuming
   * after a restart loses nothing.
   */
  completedBoards?: BoardOutcome[];
  /** Called after each company finishes, with the live progress plus boards so far. */
  onProgress?: (snapshot: SearchProgressSnapshot) => void;
  /**
   * Queue fresh leads for auto-apply at the end (default true). A caller that
   * creates its own applications - a policy automation run - turns this off so
   * leads are not queued twice through different gates.
   */
  queueApplications?: boolean;
  deps?: Partial<FindJobsDeps>;
}

/** SearchProgress plus the per-company outcomes, for persisting a run. */
export interface SearchProgressSnapshot extends SearchProgress {
  boards: BoardOutcome[];
}
