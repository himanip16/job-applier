import type { Country } from '@ja/shared';
import { DEFAULT_DEEP_SCORE_TOP } from './deepScore.js';
import { log } from './findLog.js';
import {
  emptyTally,
  openIntake,
  type CompanyRejectionBreakdown,
  type Intake,
  type IntakeTally,
} from './leadIntake.js';
import { loadScoringContext } from './scoring.js';
import { startSearchProgress, type SearchProgress } from './searchRunState.js';
import { buildSearchPlan, type SearchPlan } from './searchQueries.js';
import { sourceById, type DiscoveredJob } from './sources/index.js';
import { topCompanies, type TargetCompany } from './topCompanies.js';
import { recentCrawls } from './crawlTracker.js';
import type {
  BoardOutcome,
  FindJobsDeps,
  FindJobsOptions,
  JobSearchReport,
  SearchProgressSnapshot,
} from './findTypes.js';

/** Companies read at once. Each site is still read politely, one request at a time. */
const CONCURRENCY = 6;

/** Reduced concurrency for full refresh to implement rate limiting. */
const FULL_REFRESH_CONCURRENCY = 3;

/** Options resolved once, so every phase reads the same values. */
export interface SearchSettings {
  deps: FindJobsDeps;
  maxQueries: number;
  maxCompanies: number;
  deepScoreTop: number;
  forceFullRefresh: boolean;
  concurrency: number;
}

const defaultDeps: FindJobsDeps = {
  plan: (profileId, opts) => buildSearchPlan(profileId, opts),
  companies: (limit) => topCompanies(limit),
  fetchCompany: async (company, hints) => {
    const source = sourceById(company.source);
    if (!source) throw new Error(`No crawler registered for "${company.source}"`);
    return source.fetchJobs(company.handle, hints);
  },
  recentCrawls,
};

export function searchSettings(opts: FindJobsOptions): SearchSettings {
  const forceFullRefresh = opts.force || (opts.mode ?? 'incremental') === 'full';
  return {
    deps: { ...defaultDeps, ...opts.deps },
    maxQueries: opts.maxQueries ?? 6,
    // The whole list: the API sources answer in a second or two each.
    maxCompanies: opts.maxBoards ?? Number.POSITIVE_INFINITY,
    deepScoreTop: opts.deepScoreTop ?? DEFAULT_DEEP_SCORE_TOP,
    forceFullRefresh,
    concurrency: forceFullRefresh ? FULL_REFRESH_CONCURRENCY : CONCURRENCY,
  };
}

/** One company's read, kept until intake has seen its postings. */
export interface FetchedCompany {
  company: TargetCompany;
  registered: { id: string; name: string };
  outcome: BoardOutcome;
  jobs: DiscoveredJob[];
}

/** Bookkeeping for intake running in batches behind the read loop. */
export interface IntakeBatch {
  keptByCompany: Map<string, number>;
  rejectionsByCompany: Map<string, CompanyRejectionBreakdown>;
  /** Postings already handed to intake in this run, so a later pass skips them. */
  offeredCatalogIds: Set<string>;
  offeredUrls: Set<string>;
  admittedFetched: number;
  lastIntakeCompanies: number;
  chain: Promise<void>;
  freshQueued: boolean;
}

/** Everything the reading, intake and reporting phases share for one search. */
export interface RunSession {
  opts: FindJobsOptions;
  report: JobSearchReport;
  intake: Intake;
  tally: IntakeTally;
  progress: SearchProgress;
  fetched: FetchedCompany[];
  batch: IntakeBatch;
}

/** Open intake, publish progress, and start the per-run bookkeeping. */
export async function openRunSession(
  profileId: string,
  opts: FindJobsOptions,
  planned: { plan: SearchPlan; target?: Country },
  companies: TargetCompany[],
  report: JobSearchReport,
): Promise<RunSession> {
  // Opened before reading, so intake can run in batches while companies are
  // still being read, and a crash keeps every batch already admitted.
  log('opening lead intake (screening rules and scoring context)');
  const intake = await openIntake(
    profileId,
    { country: planned.target, openToIndia: !planned.target && opts.openToIndia, roleTitles: planned.plan.roleTitles, targetSkills: planned.plan.targetSkills },
    await loadScoringContext(profileId),
  );
  log('lead intake ready');
  return {
    opts,
    report,
    intake,
    tally: emptyTally(),
    progress: startSearchProgress(profileId, companies.length),
    fetched: [],
    batch: {
      keptByCompany: new Map(),
      rejectionsByCompany: new Map(),
      offeredCatalogIds: new Set(),
      offeredUrls: new Set(),
      admittedFetched: 0,
      lastIntakeCompanies: 0,
      chain: Promise.resolve(),
      freshQueued: false,
    },
  };
}

/** Live snapshot for whoever persists the run (findRun.ts). */
export function snapshot(session: RunSession): SearchProgressSnapshot {
  return {
    ...session.progress,
    reading: [...session.progress.reading],
    boards: session.report.boards.map((b) => ({ ...b })),
  };
}
