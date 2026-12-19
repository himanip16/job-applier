import type { Country } from '@ja/shared';
import { type Page } from 'playwright';
import { newPage } from '../browser/session.js';
import { prisma } from '../lib/db.js';
import { collectSource, readCatalog } from './catalog.js';
import { registerCompany } from './companyRegistration.js';
import { crawlKey } from './crawlTracker.js';
import { queueIntake } from './findIntake.js';
import { log } from './findLog.js';
import type { RunSession, SearchSettings } from './findSession.js';
import { snapshot } from './findSession.js';
import type { BoardOutcome } from './findTypes.js';
import { HostGate, hostFamily } from './hostGate.js';
import type { SearchPlan } from './searchQueries.js';
import { crawlCareersPage, sourceById, type CareersPageStats, type DiscoveredJob, type FetchHints } from './sources/index.js';
import { HttpError, isRateLimitError } from './sources/http.js';
import { boardSearchTitles } from './titleMatch.js';
import { adapterOnlyCompanies, type TargetCompany } from './topCompanies.js';

// ---------------------------------------------------------------------------
// Reading and throttling
// ---------------------------------------------------------------------------

/** Minimum gap between starting company reads during a full refresh. */
const FULL_REFRESH_START_INTERVAL_MS = 500;

/**
 * Companies one worker reads before it is done with its batch.
 *
 * Each worker claims its own batch, so the same company is never read by two
 * workers. 50 keeps a worker busy for a while without making one slow site
 * hold up hundreds of companies.
 */
const COMPANIES_PER_WORKER = 50;

/**
 * Ceiling on simultaneous workers. The current catalog needs a handful;
 * the cap only matters if it grows much larger, and bounds memory and the
 * number of open sockets.
 */
const MAX_WORKERS = 12;

/** Maximum time to spend reading a single company before timing out. */
const COMPANY_READ_TIMEOUT_MS = 180_000;

/**
 * Pages a careers crawl may walk without seeing one posting-like link before
 * the site is called JS-heavy rather than empty. A small static site has a
 * handful of career links; a SPA keeps serving navigation pages the crawler
 * can follow but never a posting.
 */
const JS_HEAVY_PAGE_THRESHOLD = 10;

/** Per-host concurrency limit for rate-limited sources like Workday. */
const HOST_CONCURRENCY_LIMIT = 1;
/** Minimum delay between requests to the same host (ms). */
const HOST_REQUEST_DELAY_MS = 2000;
/** Maximum retry attempts for rate-limited requests. */
const MAX_HOST_RETRIES = 3;
/** First pause after a rate limit that did not say when to return (ms). */
const RATE_LIMIT_BACKOFF_MS = 5000;
/** Longest single rate-limit pause, however long the site asks (ms). */
const MAX_RATE_LIMIT_WAIT_MS = 120_000;

/**
 * Platform-wide read caps, for sites that throttle a caller across tenants.
 *
 * Workday rate-limits by caller, not just by tenant: six different
 * myworkdayjobs.com hosts read at once (the global pool) still arrive as six
 * fast streams from one IP. Two at a time keeps the biggest real failure
 * (NVIDIA and friends answering 429) rare without serialising the whole run.
 */
const FAMILY_CONCURRENCY: Record<string, number> = { workday: 2 };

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

/** The site's own Retry-After when it sent one, else a number in the message. */
function extractRetryAfter(error: unknown): number | null {
  if (error instanceof HttpError && error.retryAfterMs != null) return error.retryAfterMs;
  const match = (error as Error).message.match(/retry-after[:\s]+(\d+)/i);
  return match && match[1] ? parseInt(match[1], 10) * 1000 : null;
}

/** What the read loop needs beyond the session: where and how to read. */
export interface ReadRun {
  session: RunSession;
  settings: SearchSettings;
  plan: SearchPlan;
  target?: Country;
  companies: TargetCompany[];
  doneKeys: Set<string>;
  signal?: AbortSignal;
}

/** Per-run tools the read loop hands to each company read. */
export interface ReadTools {
  browser: SearchBrowser;
  acquireHost(company: TargetCompany): Promise<() => void>;
  pace(): Promise<void>;
  /** The dep override when a test passed one, else the browser-backed fetch. */
  readCompany(company: TargetCompany, hints: FetchHints): Promise<DiscoveredJob[]>;
  /** Names the curated list says the generic crawl cannot read. */
  adapterOnly: Set<string>;
}

/** The search-scoped browser: one page, one crawl at a time, closed with the run. */
export interface SearchBrowser {
  fetch(company: TargetCompany, hints: FetchHints): Promise<DiscoveredJob[]>;
  /** HTTP from inside the page, for sites that challenge plain fetch (Cloudflare). */
  fetchJson(
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; text: string; retryAfter: string | null }>;
  statsFor(handle: string): CareersPageStats | undefined;
  close(): Promise<void>;
}

/**
 * Browser lifecycle for this search. Scoped to this search so concurrent
 * searches don't interfere with each other's browser pages.
 */
function createSearchBrowser(): SearchBrowser {
  let searchPage: Page | null = null;
  let pageQueue: Promise<unknown> = Promise.resolve();
  /** What the browser crawl saw per careers URL, to tell empty from broken. */
  const careersStats = new Map<string, CareersPageStats>();

  const crawlWithBrowser = async (url: string): Promise<DiscoveredJob[]> => {
    const run = pageQueue.then(async () => {
      searchPage ??= await newPage();
      const stats: CareersPageStats = { pagesVisited: 0, pagesLoaded: 0, pagesFailed: 0, jobLinksSeen: 0, postingsFound: 0 };
      careersStats.set(url, stats);
      return crawlCareersPage(searchPage, url, { maxPages: 25, stats });
    });
    pageQueue = run.catch(() => {});
    return run;
  };

  /**
   * Run an HTTP request from inside the page, sharing the one-page queue with
   * the careers crawl. The API is same-origin with the careers site, so the
   * page is first put on that tenant's site: that is where the browser picks
   * up Cloudflare clearance and the site cookies a bare fetch never has.
   */
  const fetchJson = async (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; text: string; retryAfter: string | null }> => {
    const run = pageQueue.then(async () => {
      searchPage ??= await newPage();
      const target = new URL(url);
      if (new URL(searchPage.url()).origin !== target.origin) {
        // /wday/cxs/<tenant>/<site>/... - the site path is what the careers URL uses.
        const site = target.pathname.split('/')[4];
        await searchPage.goto(site ? `${target.origin}/${site}` : target.origin, { waitUntil: 'domcontentloaded' });
      }
      return searchPage.evaluate(async ({ url, init }) => {
        const res = await fetch(url, init);
        return { status: res.status, text: await res.text(), retryAfter: res.headers.get('retry-after') };
      }, { url, init });
    });
    pageQueue = run.catch(() => {});
    return run;
  };

  return {
    fetch: async (company, hints) => {
      if (company.source === 'careers-page') return crawlWithBrowser(company.handle);
      const source = sourceById(company.source);
      if (!source) throw new Error(`No crawler registered for "${company.source}"`);
      return source.fetchJobs(company.handle, hints);
    },
    fetchJson,
    statsFor: (handle) => careersStats.get(handle),
    close: async () => {
      if (!searchPage) return;
      log('closing the search browser page');
      await (searchPage as Page).close().catch(() => {});
      searchPage = null;
    },
  };
}

/** Space company-read starts during a full refresh without changing order. */
function createFullRefreshPacer(): () => Promise<void> {
  let nextStart = 0;
  let queue: Promise<void> = Promise.resolve();
  return async () => {
    const scheduled = queue.then(async () => {
      const now = Date.now();
      const delay = Math.max(0, nextStart - now);
      nextStart = Math.max(now, nextStart) + FULL_REFRESH_START_INTERVAL_MS;
      if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
    });
    queue = scheduled.catch(() => {});
    await scheduled;
  };
}

/**
 * Host-based throttling: one read per host at a time, with a minimum gap,
 * plus a platform-family cap for sites that throttle across tenants.
 */
function createHostGate(): { acquire(company: TargetCompany): Promise<() => void> } {
  const hostGate = new HostGate({
    hostConcurrency: HOST_CONCURRENCY_LIMIT,
    requestDelayMs: HOST_REQUEST_DELAY_MS,
    familyConcurrency: FAMILY_CONCURRENCY,
  });
  return { acquire: (company) => hostGate.acquire(extractHostname(company), hostFamily(company.source)) };
}

/** Read every selected company, flushing intake as reads finish. */
export async function readAllCompanies(run: ReadRun): Promise<void> {
  const browser = createSearchBrowser();
  const pace = createFullRefreshPacer();
  const hostGate = createHostGate();
  const tools: ReadTools = {
    browser,
    acquireHost: hostGate.acquire,
    pace,
    readCompany: run.session.opts.deps?.fetchCompany ?? browser.fetch,
    adapterOnly: await adapterOnlyCompanies(),
  };

  let next = 0;
  const worker = async () => {
    while (next < run.companies.length && !run.signal?.aborted) {
      // Claim one batch of distinct companies for this worker. The counter is
      // read and moved synchronously, before the first await, so two workers
      // can never receive the same batch.
      const start = next;
      const end = Math.min(start + COMPANIES_PER_WORKER, run.companies.length);
      next = end;
      for (let index = start; index < end && !run.signal?.aborted; index++) {
        await readOneCompany(run, tools, run.companies[index]!, index);
      }
    }
    if (run.signal?.aborted) log('worker stopping: the search was aborted');
  };

  // One worker per 50-company batch, so every company is read exactly once.
  const workers = Math.min(Math.max(1, Math.ceil(run.companies.length / COMPANIES_PER_WORKER)), MAX_WORKERS);
  try {
    log(`spawning ${workers} worker(s) of up to ${COMPANIES_PER_WORKER} companies for ${run.companies.length} company(ies)`);
    await Promise.all(Array.from({ length: workers }, worker));
    log(`read phase done: ${run.session.report.boards.length} board(s) read, ${run.session.report.boards.filter((b) => b.error).length} error(s)`);
  } finally {
    // Whatever was read - even a partial batch cut short by an abort or the
    // overall timeout - goes through intake before the run reports. The
    // postings are already in the catalog, so this is retryable, not final.
    await queueIntake(run.session, true);
    await browser.close();
  }
}

/** Read one company and record everything the report needs about it. */
async function readOneCompany(run: ReadRun, tools: ReadTools, company: TargetCompany, index: number): Promise<void> {
  const { session } = run;
  const { report, progress, tally, fetched, opts } = session;
  const companyStartedAt = Date.now();
  const tag = `[${index + 1}/${run.companies.length}] ${company.company}`;
  const outcome: BoardOutcome = { ats: company.source, slug: company.handle, company: company.company, openings: 0, kept: 0 };
  report.boards.push(outcome);
  progress.reading.push(company.company);
  log(`${tag}: START (${company.source}:${company.handle}) - ${progress.companiesDone}/${run.companies.length} done so far`);
  try {
    const hints: FetchHints = {
      queries: boardSearchTitles(run.plan.roleTitles),
      country: run.target,
      browserFetch: tools.browser.fetchJson,
      onWarning: (message) => {
        outcome.warnings ??= [];
        if (!outcome.warnings.includes(message)) outcome.warnings.push(message);
        log(`${tag}: warning - ${message}`);
      },
      onRateLimit: (message) => {
        outcome.status = 'rate-limited';
        outcome.warnings ??= [];
        const warning = `rate limited; partial results kept: ${message}`;
        if (!outcome.warnings.includes(warning)) outcome.warnings.push(warning);
        log(`${tag}: rate limited during the read - partial results kept, retrying next run`);
      },
    };
    if (run.settings.forceFullRefresh) {
      log(`${tag}: waiting for the full-refresh pacing slot`);
      await tools.pace();
    }
    log(`${tag}: registering company and catalog entry`);
    const registered = await registerCompany({ ats: company.source, slug: company.handle }, company.company);
    if (registered.created) log(`${tag}: new company registered in the catalog`);
    const catalogCompany = { id: registered.id, name: company.company, source: company.source, handle: company.handle };

    // What the catalog held before this read, for spotting a page that
    // used to parse and now returns nothing.
    const previouslyListed = company.source === 'careers-page' && !run.doneKeys.has(crawlKey(company.source, company.handle))
      ? await prisma.catalogPosting.count({ where: { companyId: registered.id, availability: { not: 'closed' } } }).catch(() => 0)
      : 0;
    if (previouslyListed) log(`${tag}: catalog held ${previouslyListed} open posting(s) before this read`);

    let jobs: DiscoveredJob[];
    if (run.doneKeys.has(crawlKey(company.source, company.handle))) {
      // Finished by an earlier attempt of this run: reuse the catalog.
      log(`${tag}: already read by an earlier attempt of this run - reusing the catalog`);
      jobs = await readCatalog(catalogCompany);
    } else {
      // Use host-throttled read with retry logic
      log(`${tag}: fetching postings from ${company.source} (host ${extractHostname(company)})`);
      jobs = await readCompanyWithRetry(run, tools, company, hints, catalogCompany);
    }

    outcome.openings = jobs.length;
    log(`${tag}: source returned ${jobs.length} posting(s) after ${Date.now() - companyStartedAt}ms`);
    const missingDescriptions = jobs.filter((j) => !j.descriptionText.trim()).length;
    if (missingDescriptions) {
      log(`${tag}: ${missingDescriptions} posting(s) have no description text`);
      hints.onWarning?.(`${missingDescriptions} posting(s) have no description; matching and scoring have less evidence.`);
    }
    fetched.push({ company, registered: { id: registered.id, name: company.company }, outcome, jobs });
    if (registered.created) report.companiesRegistered++;

    if (company.source === 'careers-page' && jobs.length === 0) {
      await recordCareersPageOutcome(run, tools, company, registered, outcome, previouslyListed, tag);
    } else {
      log(`${tag}: DONE - ${jobs.length} opening(s) in ${Date.now() - companyStartedAt}ms`);
    }
  } catch (err) {
    outcome.error = (err as Error).message;
    if (/429|rate.?limit|too many requests/i.test(outcome.error)) outcome.status = 'rate-limited';
    else if (company.source === 'careers-page') outcome.status = 'fetch-failed';
    report.errors.push({ where: company.company, error: outcome.error });
    log(`${tag}: FAILED after ${Date.now() - companyStartedAt}ms - ${outcome.error}`);
  } finally {
    progress.reading = progress.reading.filter((name) => name !== company.company);
    progress.companiesDone++;
    progress.newLeads = tally.saved;
    opts.onProgress?.(snapshot(session));
    // Every few companies, hand what was read to intake. Serialized, so
    // concurrent workers cannot flush the same batch twice.
    await queueIntake(session);
    log(`${tag}: progress ${progress.companiesDone}/${run.companies.length} company(ies) done, ${progress.newLeads} new lead(s) so far, ${progress.reading.length} reading now`);
  }
}

/**
 * Decide why a careers page yielded nothing, and record it on the board and
 * the company row. A generic crawl that returns nothing is weak evidence of
 * "no openings": JS-heavy career sites render their postings client-side, so
 * zero often means the crawler never saw them.
 */
async function recordCareersPageOutcome(
  run: ReadRun,
  tools: ReadTools,
  company: TargetCompany,
  registered: { id: string },
  outcome: BoardOutcome,
  previouslyListed: number,
  tag: string,
): Promise<void> {
  const report = run.session.report;
  const stats = tools.browser.statsFor(company.handle);
  const jsHeavy = !!stats && stats.pagesLoaded > 0 && stats.jobLinksSeen === 0 &&
    stats.pagesVisited >= JS_HEAVY_PAGE_THRESHOLD;
  const wantsAdapter = tools.adapterOnly.has(company.company.trim().toLowerCase()) || jsHeavy;
  // Loaded nothing at all is a fetch problem; loaded pages with
  // posting-like links, or a page that used to list jobs, is a parse
  // problem; a page that loads and lists nothing is empty only when
  // there is no reason to distrust it. No stats at all means the
  // crawler never ran (the catalog answered from its snapshot), which
  // is not a failure.
  const status: NonNullable<BoardOutcome['status']> | null =
    wantsAdapter
      ? 'needs-adapter'
      : stats && stats.pagesLoaded === 0
        ? 'fetch-failed'
        : (stats && stats.jobLinksSeen > 0) || previouslyListed > 0
          ? 'parse-failed'
          : stats
            ? 'parsed-empty'
            : null;
  if (status) outcome.status = status;
  if (stats) log(`${tag}: browser crawl stats - ${stats.pagesVisited} page(s) visited, ${stats.pagesLoaded} loaded, ${stats.pagesFailed} failed, ${stats.jobLinksSeen} job link(s) seen, ${stats.postingsFound} posting(s) found`);
  if (!status) {
    log(`${tag}: nothing new in the catalog`);
  } else if (status === 'parsed-empty') {
    outcome.warnings ??= [];
    outcome.warnings.push('page read, but it lists no openings');
    log(`${tag}: page read, no openings listed`);
  } else if (status === 'needs-adapter') {
    const why = !stats
      ? 'the catalog has no postings for it'
      : stats.pagesLoaded === 0
        ? 'the careers page could not be loaded'
        : stats.jobLinksSeen > 0
          ? `${stats.jobLinksSeen} posting link(s) seen but nothing extracted`
          : `the crawl visited ${stats.pagesVisited} page(s) and saw no posting links`;
    outcome.warnings ??= [];
    outcome.warnings.push(`needs a real adapter: ${why}`);
    await prisma.company.update({
      where: { id: registered.id },
      data: { lastCrawlNote: `needs a real adapter: ${why}` },
    }).catch(() => {});
    log(`${tag}: needs a real adapter - ${why}`);
  } else {
    const errorMsg =
      status === 'fetch-failed'
        ? 'careers page could not be loaded'
        : `could not parse (JS-rendered page or missing careers section)${previouslyListed ? `; ${previouslyListed} posting(s) were listed before, so the layout probably changed` : ''}`;
    outcome.error = errorMsg;
    await prisma.company.update({
      where: { id: registered.id },
      data: {
        lastCrawlNote: status === 'fetch-failed'
          ? `failed: ${errorMsg}`
          : `needs a page: ${errorMsg}`,
      },
    }).catch(() => {});
    report.errors.push({ where: company.company, error: errorMsg });
    log(`${tag}: ${errorMsg}`);
  }
}

/**
 * Stop waiting on `work` after `ms`, or when the search is aborted.
 *
 * The underlying read cannot be cancelled (source fetches take no signal), but
 * the caller stops waiting for it and the timer is always cleared - a leaked
 * 180s timer used to keep the process alive long after a fast read.
 */
async function withDeadline<T>(work: Promise<T>, ms: number, signal?: AbortSignal, what = 'Company read'): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
      }),
      new Promise<never>((_, reject) => {
        if (!signal) return;
        if (signal.aborted) return reject(new Error(`${what} aborted`));
        onAbort = () => reject(new Error(`${what} aborted`));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

/** Execute a company read with retry logic for rate-limited responses. */
async function readCompanyWithRetry(
  run: ReadRun,
  tools: ReadTools,
  company: TargetCompany,
  hints: FetchHints,
  catalogCompany: { id: string; name: string; source: string; handle: string },
): Promise<DiscoveredJob[]> {
  const hostname = extractHostname(company);
  let attempt = 0;
  let lastError: Error | null = null;

  while (attempt < MAX_HOST_RETRIES) {
    attempt++;
    try {
      log(`  ${company.company}: read attempt ${attempt}/${MAX_HOST_RETRIES} (host ${hostname})`);
      const release = await tools.acquireHost(company);
      try {
        return await withDeadline(
          run.session.opts.catalogOnly ? readCatalog(catalogCompany) : collectSource(catalogCompany, hints, {
            force: run.settings.forceFullRefresh,
            fetchJobs: () => tools.readCompany(company, hints),
          }),
          COMPANY_READ_TIMEOUT_MS,
          run.signal,
        );
      } finally {
        release();
      }
    } catch (err) {
      lastError = err as Error;
      if (!isRateLimitError(err)) throw err;
      const retryAfter = extractRetryAfter(err);
      // The site's number wins; otherwise 5s, 10s, 20s, each spread out so
      // workers do not all come back at the same moment.
      const base = RATE_LIMIT_BACKOFF_MS * 2 ** (attempt - 1);
      const delay = Math.min(
        retryAfter != null ? retryAfter + Math.random() * 1000 : base * (0.5 + Math.random()),
        MAX_RATE_LIMIT_WAIT_MS,
      );
      log(`  ${company.company}: rate limited (attempt ${attempt}/${MAX_HOST_RETRIES}), waiting ${Math.round(delay)}ms${retryAfter != null ? ' (Retry-After)' : ''} before retrying`);
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError ?? new Error('Max retries exceeded');
}
