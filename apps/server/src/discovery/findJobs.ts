import { countryByCode, type Country } from '@ja/shared';
import { prisma } from '../lib/db.js';
import { collectSource, readCatalog } from './catalog.js';
import { newPage } from '../browser/session.js';
import { type Page } from 'playwright';
import { crawlCareersPage, sourceById, type DiscoveredJob, type FetchHints } from './sources/index.js';
import { admitRanked, emptyTally, openIntake } from './leadIntake.js';
import { screen, type Rejection } from './screening.js';
import { buildSearchPlan, jobMatchesPlan, type SearchPlan } from './searchQueries.js';
import { rescoreLexical } from './rescoring/lexicalRescoring.js';
import { loadScoringContext } from './scoring.js';
import { DEFAULT_DEEP_SCORE_TOP, deepScoreLeads } from './deepScore.js';
import { registerCompany } from './companyRegistration.js';
import { topCompanies, type TargetCompany } from './topCompanies.js';
import { isFirecrawlConfigured } from './firecrawl.js';
import { canonicalUrl } from './jobSearchUtils.js';
import { MAX_POSTING_AGE_DAYS } from './jobFilters.js';
import { ago, crawlKey, markCrawled, recentCrawls } from './crawlTracker.js';
import { openSearch } from './openSearch.js';
import { boardSearchTitles } from './titleMatch.js';
import { autoApply } from '../routes/leads/services/applicationService.js';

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
   * Why a board could not be read, when "failed" would be wrong:
   * 'rate-limited' means the site asked us to slow down (retry next run),
   * 'needs-page' means a careers-page crawl found nothing parseable and the
   * company needs a real careers URL or a headless pass.
   */
  status?: 'rate-limited' | 'needs-page';
  warnings?: string[];
  via?: 'list' | 'search';
}

export interface JobSearchReport {
  planSource: SearchPlan['source'];
  roleTitles: string[];
  /** One entry per role title searched for, with how many relevant postings matched it. */
  queries: { query: string; hits: number }[];
  /** Search credits used to discover additional company boards. */
  creditsUsed: number;
  openSearch?: { ran: boolean; queries: { query: string; hits: number }[]; companiesFound: number };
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
  notes: string[];
  errors: { where: string; error: string }[];
}

/** Seams, so the whole flow is testable without a network. */
export interface FindJobsDeps {
  plan: (profileId: string, opts: { maxQueries: number; country?: Country; openToIndia?: boolean }) => Promise<SearchPlan>;
  companies: (limit: number) => TargetCompany[];
  fetchCompany: (company: TargetCompany, hints: FetchHints) => Promise<DiscoveredJob[]>;
  /** Sites read within their source-specific recrawl window, keyed by crawlKey(source, handle). */
  recentCrawls: (refs: { source: string; handle: string }[]) => Promise<Map<string, Date>>;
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
  /** Search the web for additional company boards, using Firecrawl credits. */
  broaderSearch?: boolean;
  /**
   * Boards a previous attempt of this same run already finished. They are not
   * read again; their catalog postings still go through intake, so resuming
   * after a restart loses nothing.
   */
  completedBoards?: BoardOutcome[];
  /** Called after each company finishes, with the live progress plus boards so far. */
  onProgress?: (snapshot: SearchProgressSnapshot) => void;
  deps?: Partial<FindJobsDeps>;
}

/**
 * Whether a listed company has anything to read. A careers-page entry needs a
 * real URL; a bare domain like "amazon.com" is a placeholder, and crawling it
 * only fails.
 */
const hasSource = (c: TargetCompany): boolean => c.source !== 'careers-page' || /^https?:\/\//i.test(c.handle);

/** Companies read at once. Each site is still read politely, one request at a time. */
const CONCURRENCY = 6;

/** Reduced concurrency for full refresh to implement rate limiting. */
const FULL_REFRESH_CONCURRENCY = 3;
/** Minimum gap between starting company reads during a full refresh. */
const FULL_REFRESH_START_INTERVAL_MS = 500;

/** Maximum time to spend reading a single company before timing out. */
const COMPANY_READ_TIMEOUT_MS = 180_000;

/** Per-host concurrency limit for rate-limited sources like Workday. */
const HOST_CONCURRENCY_LIMIT = 1;
/** Minimum delay between requests to the same host (ms). */
const HOST_REQUEST_DELAY_MS = 2000;
/** Maximum retry attempts for rate-limited requests. */
const MAX_HOST_RETRIES = 3;

/**
 * Extract hostname from a company handle for throttling purposes.
 * For Workday: tenant.wdN/site -> tenant.wdN.myworkdayjobs.com
 * For other sources: extract domain from handle if it's a URL, otherwise use a generic key.
 */
function extractHostname(company: TargetCompany): string {
  if (company.source === 'workday') {
    const m = company.handle.match(/^([a-z0-9-]+)\.(wd\d+)\/([A-Za-z0-9_-]+)$/i);
    if (m) {
      const [, tenant, wd] = m as unknown as [string, string, string];
      return `${tenant}.${wd}.myworkdayjobs.com`;
    }
  }
  if (company.source === 'careers-page' && company.handle.startsWith('http')) {
    try {
      return new URL(company.handle).hostname;
    } catch {
      return company.handle;
    }
  }
  // For other sources, use the handle as-is or a derived key
  return `${company.source}:${company.handle}`;
}

/** Maximum time for the entire search operation before timing out. */
const OVERALL_SEARCH_TIMEOUT_MS = 20 * 60 * 1000;

/** TTL for in-memory search locks to prevent stale locks from hanging forever. */
const SEARCH_LOCK_TTL_MS = 30 * 60 * 1000; // 30 minutes

/**
 * How far a running search has got, so the page can show jobs as they are
 * saved instead of a spinner for the whole run.
 */
export interface SearchProgress {
  phase: 'reading' | 'scoring' | 'done';
  startedAt: string;
  finishedAt?: string;
  companiesTotal: number;
  companiesDone: number;
  /** Companies being read right now. */
  reading: string[];
  newLeads: number;
}

const progressByProfile = new Map<string, SearchProgress>();

/** SearchProgress plus the per-company outcomes, for persisting a run. */
export interface SearchProgressSnapshot extends SearchProgress {
  boards: BoardOutcome[];
}

/** Track active searches to prevent concurrent runs for the same profile. */
const activeSearchesByProfile = new Map<string, number>(); // profileId -> timestamp

/** The latest search for this profile: running, or the last one finished. */
export const searchProgress = (profileId: string): SearchProgress | null => progressByProfile.get(profileId) ?? null;

/**
 * Clear stale in-memory search locks.
 * Called on server startup to ensure no locks remain from a crashed process.
 */
export function clearStaleSearchLocks(): void {
  const now = Date.now();
  for (const [profileId, timestamp] of activeSearchesByProfile.entries()) {
    if (now - timestamp >= SEARCH_LOCK_TTL_MS) {
      activeSearchesByProfile.delete(profileId);
    }
  }
}

export async function findJobs(profileId: string, opts: FindJobsOptions = {}): Promise<JobSearchReport> {
  // Prevent concurrent searches for the same profile
  const now = Date.now();
  const existingLock = activeSearchesByProfile.get(profileId);
  if (existingLock && (now - existingLock) < SEARCH_LOCK_TTL_MS) {
    throw new Error('A search is already running for this profile. Please wait for it to complete.');
  }
  // Clear stale lock if it exists
  if (existingLock) {
    activeSearchesByProfile.delete(profileId);
  }
  activeSearchesByProfile.set(profileId, now);

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    // Wrap the entire search with an overall timeout
    return await Promise.race([
      runSearch(profileId, opts, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Search timed out after ${OVERALL_SEARCH_TIMEOUT_MS / 60_000} minutes`));
        }, OVERALL_SEARCH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    activeSearchesByProfile.delete(profileId);
    const progress = progressByProfile.get(profileId);
    if (progress && progress.phase !== 'done') {
      progress.phase = 'done';
      progress.reading = [];
      progress.finishedAt = new Date().toISOString();
    }
  }
}

async function runSearch(
  profileId: string,
  opts: FindJobsOptions,
  signal?: AbortSignal,
): Promise<JobSearchReport> {
  const deps: FindJobsDeps = { ...defaultDeps, ...opts.deps };
  const maxQueries = opts.maxQueries ?? 6;
  // The whole list: the API sources answer in a second or two each.
  const maxCompanies = opts.maxBoards ?? Number.POSITIVE_INFINITY;
  const deepScoreTop = opts.deepScoreTop ?? DEFAULT_DEEP_SCORE_TOP;
  const mode = opts.mode ?? 'incremental';
  const forceFullRefresh = opts.force || mode === 'full';

  const report: JobSearchReport = {
    planSource: 'profile',
    roleTitles: [],
    queries: [],
    creditsUsed: 0,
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
    notes: [],
    errors: [],
  };

  const target = countryByCode(opts.country);
  const plan = await deps.plan(profileId, { maxQueries, country: target, openToIndia: !target && opts.openToIndia });
  report.planSource = plan.source;
  report.roleTitles = plan.roleTitles;
  report.notes.push(...plan.notes);
  report.queries = plan.roleTitles.map((query) => ({ query, hits: 0 }));

  const listed = deps.companies(maxCompanies);
  const extraKeys = new Set<string>();
  // Database watch-list entries survive discovery and participate in every later match.
  if (!opts.deps?.companies) {
    const known = await prisma.company.findMany({ where: { enabled: true } });
    const keys = new Set(listed.map(c => crawlKey(c.source, c.handle)));
    for (const c of known) if (!keys.has(crawlKey(c.source, c.handle))) {
      listed.push({ company: c.name, domain: c.officialDomain ?? '', source: c.source, handle: c.handle, tier: '', sde2_ctc_lpa: '' });
    }
  }
  const withSource = listed.filter(hasSource);
  report.noSource = listed.filter((c) => !hasSource(c)).map((c) => c.company);

  // Collection reuses the snapshot, but matching must run for every person/scope.
  const companies = withSource;
  // Log the discovery mode
  const concurrency = forceFullRefresh ? FULL_REFRESH_CONCURRENCY : CONCURRENCY;
  if (forceFullRefresh) {
    report.notes.push(`Full refresh: rechecking all ${companies.length} companies with reduced concurrency (${concurrency}).`);
    log(`full refresh mode: reading ${companies.length} companies with concurrency ${concurrency}`);
  } else {
    log(`incremental mode: reading ${companies.length} companies whose cooldown has expired`);
  }

  if (opts.dryRun) {
    report.boards = companies.map((c) => ({ ats: c.source, slug: c.handle, company: c.company, openings: 0, kept: 0 }));
    report.notes.push(
      `Dry run: this would read the ${companies.length} best-paying companies (${companies
        .slice(0, 5)
        .map((c) => c.company)
        .join(', ')}, ...) for these roles. Nothing was read.`,
    );
    return report;
  }

  if (!plan.roleTitles.length) {
    report.notes.push('The plan came back with no role titles, so there was nothing to match postings against.');
    return report;
  }

  // Opened before reading, so each company's jobs are saved the moment it
  // answers and show up in the queue while the rest are still being read.
  const intake = await openIntake(
    profileId,
    { country: target, openToIndia: !target && opts.openToIndia, roleTitles: plan.roleTitles, targetSkills: plan.targetSkills },
    await loadScoringContext(profileId),
  );
  const tally = emptyTally();
  const progress: SearchProgress = {
    phase: 'reading',
    startedAt: new Date().toISOString(),
    companiesTotal: companies.length,
    companiesDone: 0,
    reading: [],
    newLeads: 0,
  };
  progressByProfile.set(profileId, progress);

  log(`reading ${companies.length} companies for ${plan.roleTitles.map((t) => `"${t}"`).join(', ')}`);

  // ---- 1. read every company ------------------------------------------------
  const fetched: { company: TargetCompany; registered: { id: string; name: string }; outcome: BoardOutcome; jobs: DiscoveredJob[] }[] = [];

  /**
   * Browser lifecycle for this search. Scoped to this search so concurrent
   * searches don't interfere with each other's browser pages.
   */
  let searchPage: Page | null = null;
  let pageQueue: Promise<unknown> = Promise.resolve();

  const crawlWithBrowser = async (url: string): Promise<DiscoveredJob[]> => {
    const run = pageQueue.then(async () => {
      searchPage ??= await newPage();
      return crawlCareersPage(searchPage, url, { maxPages: 25 });
    });
    pageQueue = run.catch(() => {});
    return run;
  };

  // Patch the fetchCompany dep to use the search-scoped browser
  const fetchCompany = async (company: TargetCompany, hints: FetchHints): Promise<DiscoveredJob[]> => {
    if (company.source === 'careers-page') return crawlWithBrowser(company.handle);
    const source = sourceById(company.source);
    if (!source) throw new Error(`No crawler registered for "${company.source}"`);
    return source.fetchJobs(company.handle, hints);
  };

  const readCompany = opts.deps?.fetchCompany ?? fetchCompany;

  // Companies a previous attempt of this run already read. Their postings are
  // still in the catalog, so they go straight to intake without a new fetch.
  const doneKeys = new Set(
    (opts.completedBoards ?? []).filter((b) => !b.error).map((b) => crawlKey(b.ats, b.slug)),
  );

  /** Live snapshot for whoever persists the run (findRun.ts). */
  const snapshot = (): SearchProgressSnapshot => ({
    ...progress,
    reading: [...progress.reading],
    boards: report.boards.map((b) => ({ ...b })),
  });

  let next = 0;
  let nextFullRefreshStart = 0;
  let fullRefreshStartQueue: Promise<void> = Promise.resolve();
  const paceFullRefresh = async () => {
    const scheduled = fullRefreshStartQueue.then(async () => {
      const now = Date.now();
      const delay = Math.max(0, nextFullRefreshStart - now);
      nextFullRefreshStart = Math.max(now, nextFullRefreshStart) + FULL_REFRESH_START_INTERVAL_MS;
      if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
    });
    fullRefreshStartQueue = scheduled.catch(() => {});
    await scheduled;
  };

  // Host-based throttling: track last request time per host and active requests
  const hostLastRequest = new Map<string, number>();
  const hostActiveRequests = new Map<string, number>();
  const hostQueues = new Map<string, Promise<void>>();

  /**
   * Wait for host availability: ensure only one request per host at a time,
   * with a minimum delay between requests.
   */
  const waitForHost = async (hostname: string): Promise<void> => {
    const queue = hostQueues.get(hostname) ?? Promise.resolve();
    const scheduled = queue.then(async () => {
      // Wait for any active request to complete
      while ((hostActiveRequests.get(hostname) ?? 0) >= HOST_CONCURRENCY_LIMIT) {
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
      // Wait for minimum delay since last request
      const lastRequest = hostLastRequest.get(hostname) ?? 0;
      const now = Date.now();
      const delay = Math.max(0, lastRequest + HOST_REQUEST_DELAY_MS - now);
      if (delay > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
      // Mark this host as having an active request
      hostActiveRequests.set(hostname, (hostActiveRequests.get(hostname) ?? 0) + 1);
      hostLastRequest.set(hostname, Date.now());
    });
    hostQueues.set(hostname, scheduled.catch(() => {}));
    await scheduled;
  };

  /**
   * Release a host after a request completes.
   */
  const releaseHost = (hostname: string): void => {
    hostActiveRequests.set(hostname, Math.max(0, (hostActiveRequests.get(hostname) ?? 0) - 1));
  };

  /**
   * Execute a company read with retry logic for rate-limited responses.
   */
  const readCompanyWithRetry = async (
    company: TargetCompany,
    hints: FetchHints,
    catalogCompany: { id: string; name: string; source: string; handle: string },
  ): Promise<DiscoveredJob[]> => {
    const hostname = extractHostname(company);
    let attempt = 0;
    let lastError: Error | null = null;

    while (attempt < MAX_HOST_RETRIES) {
      attempt++;
      try {
        await waitForHost(hostname);
        try {
          const jobs = await Promise.race([
            (opts.catalogOnly ? readCatalog(catalogCompany) : collectSource(catalogCompany, hints, {
              force: forceFullRefresh,
              fetchJobs: () => readCompany(company, hints),
            })),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error(`Company read timed out after ${COMPANY_READ_TIMEOUT_MS / 1000}s`)), COMPANY_READ_TIMEOUT_MS)
            ),
          ]);
          return jobs;
        } finally {
          releaseHost(hostname);
        }
      } catch (err) {
        lastError = err as Error;
        const error = err as Error;
        // Check if this is a rate limit error (429)
        const msg = error.message.toLowerCase();
        if (msg.includes('429') || msg.includes('rate limit') || msg.includes('too many requests')) {
          const retryAfter = extractRetryAfter(error.message);
          const delay = retryAfter ?? (Math.pow(2, attempt) * 1000); // Exponential backoff
          log(`  ${company.company}: Rate limited, retry ${attempt}/${MAX_HOST_RETRIES} after ${delay}ms`);
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
          continue;
        }
        // For other errors, don't retry
        throw err;
      }
    }
    throw lastError ?? new Error('Max retries exceeded');
  };

  /**
   * Extract Retry-After value from error message or headers if available.
   * This is a simple implementation; in production you'd parse actual HTTP headers.
   */
  const extractRetryAfter = (errorMessage: string): number | null => {
    const match = errorMessage.match(/retry-after[:\s]+(\d+)/i);
    return match && match[1] ? parseInt(match[1], 10) * 1000 : null;
  };

  const worker = async () => {
    while (next < companies.length && !signal?.aborted) {
      const company = companies[next++]!;
      const outcome: BoardOutcome = { ats: company.source, slug: company.handle, company: company.company, openings: 0, kept: 0, via: extraKeys.has(crawlKey(company.source, company.handle)) ? 'search' : 'list' };
      report.boards.push(outcome);
      progress.reading.push(company.company);
      try {
        const hints: FetchHints = {
          queries: boardSearchTitles(plan.roleTitles),
          country: target,
          onWarning: (message) => {
            outcome.warnings ??= [];
            if (!outcome.warnings.includes(message)) outcome.warnings.push(message);
          },
        };
        if (forceFullRefresh) await paceFullRefresh();
        const registered = await registerCompany({ ats: company.source, slug: company.handle }, company.company);
        const catalogCompany = { id: registered.id, name: company.company, source: company.source, handle: company.handle };

        let jobs: DiscoveredJob[];
        if (doneKeys.has(crawlKey(company.source, company.handle))) {
          // Finished by an earlier attempt of this run: reuse the catalog.
          jobs = await readCatalog(catalogCompany);
        } else {
          // Use host-throttled read with retry logic
          jobs = await readCompanyWithRetry(company, hints, catalogCompany);
        }

        outcome.openings = jobs.length;
        const missingDescriptions = jobs.filter((j) => !j.descriptionText.trim()).length;
        if (missingDescriptions) hints.onWarning?.(`${missingDescriptions} posting(s) have no description; matching and scoring have less evidence.`);
        fetched.push({ company, registered: { id: registered.id, name: company.company }, outcome, jobs });
        if (registered.created) report.companiesRegistered++;

        // Log careers-page with 0 openings as a parse failure
        if (company.source === 'careers-page' && jobs.length === 0) {
          const errorMsg = 'could not parse (JS-rendered page or missing careers section)';
          outcome.error = errorMsg;
          outcome.status = 'needs-page';
          await prisma.company.update({
            where: { id: registered.id },
            data: { lastCrawlNote: 'needs a page: careers site could not be parsed' },
          }).catch(() => {});
          report.errors.push({ where: company.company, error: errorMsg });
          log(`  ${company.company} (${company.source}): ${errorMsg}`);
        } else {
          log(`  ${company.company} (${company.source}): ${jobs.length} opening(s)`);
        }
      } catch (err) {
        outcome.error = (err as Error).message;
        if (/429|rate.?limit|too many requests/i.test(outcome.error)) outcome.status = 'rate-limited';
        report.errors.push({ where: company.company, error: outcome.error });
        log(`  ${company.company} (${company.source}): FAILED - ${outcome.error}`);
      } finally {
        progress.reading = progress.reading.filter((name) => name !== company.company);
        progress.companiesDone++;
        progress.newLeads = tally.saved;
        opts.onProgress?.(snapshot());
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, companies.length) }, worker));
  } finally {
    if (searchPage) {
      await (searchPage as Page).close().catch(() => {});
      searchPage = null;
    }
  }
  if (signal?.aborted) return report;
  // Report in pay order, not in whichever order the sites happened to answer.
  const rank = new Map(companies.map((c, i) => [c.company, i]));
  report.boards.sort((a, b) => rank.get(a.company)! - rank.get(b.company)!);
  fetched.sort((a, b) => rank.get(a.company.company)! - rank.get(b.company.company)!);

  const { kept, companyRejections } = await admitRanked(intake, fetched.map(f => ({ company: f.registered, jobs: f.jobs })), tally, true, { fastMode: true });

  // Queue new leads for auto-apply in fast mode (batches of 5, no tailoring)
  if (tally.fresh.length > 0) {
    log(`  Auto-queuing ${tally.fresh.length} new leads for application...`);
    const result = await autoApply(intake.profileId, tally.fresh.map(l => l.id));
    log(`  Queued ${result.queued} applications, ${result.failed} failed`);
  }

  for (const f of fetched) {
    f.outcome.kept = kept.get(f.registered.id) ?? 0;
    if (companyRejections) {
      const breakdown = companyRejections.get(f.registered.id);
      if (breakdown) {
        // Map rejection reasons to user-friendly labels
        const labelMap: Record<string, string> = {
          tooOld: 'too old',
          wrongDomain: 'wrong domain',
          tooSenior: 'too senior',
          tooJunior: 'too junior',
          otherCountry: 'location/country',
          offPlan: 'title mismatch',
          alreadySeen: 'already seen',
          scoreBelow40: 'score < 40',
          queueFull: 'queue full',
        };
        const rejections: Record<string, number> = {};
        for (const [reason, count] of Object.entries(breakdown.rejected)) {
          if (count > 0) {
            rejections[labelMap[reason] || reason] = count;
          }
        }
        f.outcome.rejections = rejections;

        // Log funnel for this company
        const funnel = { openings: f.outcome.openings, ...rejections, kept: f.outcome.kept };
        log(`  ${f.company.company}: ${JSON.stringify(funnel)}`);
      }
    }
  }

  const rejectedSorted = (Object.keys(tally.rejected) as Rejection[])
    .filter(r => tally.rejected[r] > 0)
    .sort((a, b) => tally.rejected[b] - tally.rejected[a]);
  if (rejectedSorted.length) {
    log(`  run rejections: ${rejectedSorted.map(r => `${r}=${tally.rejected[r]}`).join(', ')}`);
    for (const r of rejectedSorted) {
      const examples = tally.examples[r];
      if (examples.length) log(`    ${r}: ${examples.slice(0, 5).join(' | ')}`);
    }
  }

  progress.newLeads = tally.saved;

  // ---- 2. what matched -------------------------------------------------------
  //
  // Each company's jobs were screened and saved as it answered. The big sites'
  // own search is loose - Apple answers "Software Engineer" with retail
  // specialists - so the plan's titles were the real gate; count what each
  // title caught.
  for (const { jobs } of fetched) {
    for (const job of jobs) {
      if (screen(job, intake.rules)) continue;
      for (const q of report.queries) if (jobMatchesPlan(job, [q.query], plan.targetSkills)) q.hits++;
    }
  }
  report.jobsSeen = tally.relevant;
  report.jobsFetched = report.boards.reduce((sum, b) => sum + b.openings, 0);
  report.newLeads = tally.saved;
  report.keptUnknownLocation = tally.unknownLocation;
  report.skippedAlreadySeen = tally.rejected.alreadySeen;
  report.skippedTooSenior = tally.rejected.tooSenior;
  report.skippedTooJunior = tally.rejected.tooJunior;
  report.skippedTooOld = tally.rejected.tooOld;
  report.skippedOtherCountry = tally.rejected.otherCountry;
  report.skippedOffPlan = tally.rejected.offPlan;
  report.skippedWrongDomain = tally.rejected.wrongDomain;
  report.droppedExamples = {
    offPlan: tally.examples.offPlan, wrongDomain: tally.examples.wrongDomain,
    tooOld: tally.examples.tooOld, tooSenior: tally.examples.tooSenior, tooJunior: tally.examples.tooJunior, otherCountry: tally.examples.otherCountry,
  };
  report.errors.push(...tally.errors);
  const fresh = tally.fresh;

  log(`${report.newLeads} new lead(s) from ${report.jobsSeen} relevant posting(s)`);
  log(`dropped ${report.skippedOffPlan} not in plan, ${report.skippedWrongDomain} not engineering`);
  if (report.skippedTooOld) {
    report.notes.push(`Skipped ${report.skippedTooOld} posting(s) older than ${MAX_POSTING_AGE_DAYS} days.`);
  }

  if (!report.jobsSeen && !report.errors.length && companies.length) {
    report.notes.push(
      `No matching openings were returned by the ${companies.length} companies for these roles${
        target ? ` in ${target.name}` : ''
      }. Check source coverage and filter exclusions below before broadening the roles on your profile.`,
    );
  }

  if (report.newLeads === 0 && rejectedSorted.length) {
    const top = rejectedSorted.slice(0, 3).map(r => `${tally.rejected[r]} ${r}`).join(', ');
    report.notes.push(`No new leads this run; rejections: ${top}${rejectedSorted.length > 3 ? ', …' : ''}.`);
  }

  // ---- 4. read the most promising in full ----------------------------------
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
  }

  // Re-rank what was already in the queue too. Leads stored before the resume
  // was uploaded - or before the scorer learned to use it - keep the score
  // they were created with unless something goes back for them.
  report.rerankedExisting = await rescoreLexical(profileId);

  return report;
}

/**
 * Progress on stdout.
 *
 * A search run takes tens of seconds and, until it finishes, the UI can only
 * say "Searching...". Without this the honest report from a user is "it is not
 * doing anything", and there is nowhere to look to find out otherwise.
 */
const log = (message: string) => process.stdout.write(`[find] ${message}\n`);

export { isFirecrawlConfigured, canonicalUrl };
