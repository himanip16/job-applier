import { countryByCode, type Country } from '@ja/shared';
import { ago, crawlKey } from './crawlTracker.js';
import { log } from './findLog.js';
import type { SearchSettings } from './findSession.js';
import type { FindJobsOptions } from './findTypes.js';
import type { SearchPlan } from './searchQueries.js';
import type { TargetCompany } from './topCompanies.js';

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

export interface PlannedSearch {
  plan: SearchPlan;
  requested?: Country;
  target?: Country;
}

/** Turn the profile into a plan, and settle which country narrows the sources. */
export async function planSearch(
  profileId: string,
  opts: FindJobsOptions,
  settings: SearchSettings,
): Promise<PlannedSearch> {
  const requested = countryByCode(opts.country);
  log(`building search plan for profile ${profileId} (max ${settings.maxQueries} queries${requested ? `, country ${requested.name}` : !requested && opts.openToIndia ? ', open to India' : ', no country'})`);
  const plan = await settings.deps.plan(profileId, { maxQueries: settings.maxQueries, country: requested, openToIndia: !requested && opts.openToIndia });
  // The plan falls back to the profile's own discovery country. Use the same
  // country for source-side narrowing, not just for intake: a Workday/Eightfold
  // search without it pages through every office and hits the result cap.
  const target = requested ?? countryByCode(plan.country);
  if (!requested && target) log(`using the profile's discovery country ${target.name} for source-side narrowing`);
  log(`plan ready (source: ${plan.source}): ${plan.roleTitles.length} role title(s)${plan.roleTitles.length ? ` - ${plan.roleTitles.map((t) => `"${t}"`).join(', ')}` : ''}${plan.targetSkills?.length ? `; ${plan.targetSkills.length} target skill(s)` : ''}`);
  for (const note of plan.notes) log(`  plan note: ${note}`);
  return { plan, requested, target };
}

// ---------------------------------------------------------------------------
// Company selection
// ---------------------------------------------------------------------------

/**
 * Whether a listed company has anything to read. A careers-page entry needs a
 * real URL; a bare domain like "amazon.com" is a placeholder, and crawling it
 * only fails.
 */
const hasSource = (c: TargetCompany): boolean => c.source !== 'careers-page' || /^https?:\/\//i.test(c.handle);

export interface CompanySelection {
  companies: TargetCompany[];
  /** Companies skipped this run for cooldown; their catalog still needs intake. */
  cooledCompanies: TargetCompany[];
  doneKeys: Set<string>;
  /** Listed companies with nothing to read (bare domain only). */
  noSource: string[];
  /** Read successfully within their recrawl window, so not read again. */
  recentlyCrawled: { company: string; crawledAt: string }[];
  notes: string[];
}

/** Build the company list and apply the recrawl cooldown. */
export async function selectCompanies(
  opts: FindJobsOptions,
  settings: SearchSettings,
): Promise<CompanySelection> {
  const notes: string[] = [];
  log(`loading the target company list${Number.isFinite(settings.maxCompanies) ? ` (max ${settings.maxCompanies})` : ' (no cap)'}`);
  const listed = await settings.deps.companies(settings.maxCompanies);
  log(`company list: ${listed.length} entr(ies) from the target list`);
  const withSource = listed.filter(hasSource);
  const withoutSource = listed.filter((c) => !hasSource(c));
  const noSource = withoutSource.map((c) => c.company);
  log(`company list: ${withSource.length} readable, ${withoutSource.length} skipped for having no source (bare domain only)${withoutSource.length ? ` - e.g. ${withoutSource.slice(0, 5).map((c) => c.company).join(', ')}${withoutSource.length > 5 ? ', …' : ''}` : ''}`);

  // Companies a previous attempt of this run already read. Their postings are
  // still in the catalog, so they go straight to intake without a new fetch.
  const doneKeys = new Set(
    (opts.completedBoards ?? []).filter((b) => !b.error).map((b) => crawlKey(b.ats, b.slug)),
  );
  log(`resume check: ${doneKeys.size} board(s) already finished by an earlier attempt of this run`);

  // Collection reuses the snapshot, but matching must run for every person/scope.
  let companies = withSource;
  const cooledCompanies: TargetCompany[] = [];
  const recentlyCrawled: { company: string; crawledAt: string }[] = [];
  if (!settings.forceFullRefresh) {
    // A board read minutes ago has not changed; its postings are already in
    // the catalog and go to intake through readCatalog below. Boards this run
    // already finished are kept, so resuming still feeds their postings in.
    log(`cooldown check: asking when ${companies.length} company site(s) were last read`);
    const recent = await settings.deps.recentCrawls(companies.map((c) => ({ source: c.source, handle: c.handle })));
    const cooling = companies.filter((c) => {
      const at = recent.get(crawlKey(c.source, c.handle));
      return at !== undefined && !doneKeys.has(crawlKey(c.source, c.handle));
    });
    if (cooling.length) {
      recentlyCrawled.push(...cooling.map((c) => ({
        company: c.company,
        crawledAt: recent.get(crawlKey(c.source, c.handle))!.toISOString(),
      })));
      const coolingKeys = new Set(cooling.map((c) => crawlKey(c.source, c.handle)));
      cooledCompanies.push(...cooling);
      companies = companies.filter((c) => !coolingKeys.has(crawlKey(c.source, c.handle)));
      log(`cooldown: ${cooling.length} company(ies) read within their recrawl window are skipped this run (${companies.length} left to read) - their catalog postings still go through intake`);
      log(`  skipped: ${recentlyCrawled.slice(0, 10).map((c) => `${c.company} (${ago(new Date(c.crawledAt))})`).join(', ')}${recentlyCrawled.length > 10 ? ', …' : ''}`);
    } else {
      log(`cooldown: none of ${companies.length} company(ies) were read recently, reading all of them`);
    }
  } else {
    log('cooldown: full refresh, ignoring recrawl windows');
  }

  if (settings.forceFullRefresh) {
    notes.push(`Full refresh: rechecking all ${companies.length} companies with reduced concurrency (${settings.concurrency}).`);
    log(`full refresh mode: reading ${companies.length} companies with concurrency ${settings.concurrency}`);
  } else {
    log(`incremental mode: reading ${companies.length} companies whose cooldown has expired${recentlyCrawled.length ? ` (${recentlyCrawled.length} skipped, read recently)` : ''}`);
  }

  return { companies, cooledCompanies, doneKeys, noSource, recentlyCrawled, notes };
}
