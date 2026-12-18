import type { Page } from 'playwright';
import { jobPostingsFromLd, type LdJobPosting } from './jobPostingLd.js';
import { looksRemote, remoteFrom } from './text.js';
import type { DiscoveredJob } from './types.js';

/** Links that look like a posting rather than navigation chrome. */
const JOB_URL_HINTS =
  /\/(jobs?|careers?|openings?|positions?|vacanc(y|ies)|opportunit(y|ies))\/[^/]+|\/job[-_]?(id|posting)|greenhouse\.io\/[^/]+\/jobs\/\d+|lever\.co\/[^/]+\/[0-9a-f-]{20,}|ashbyhq\.com\/[^/]+\/[0-9a-f-]{20,}/i;
const NON_JOB = /\.(pdf|png|jpe?g|gif|svg|zip|css|js)(\?|$)|\/(privacy|cookie|legal|terms|blog|news|press)\b/i;

/**
 * What the crawl saw, so an empty result can be told apart from a broken one:
 * a page with no openings is not the same as a page that would not load or one
 * whose markup no longer parses.
 */
export interface CareersPageStats {
  /** Pages taken off the queue. */
  pagesVisited: number;
  /** Pages that answered. */
  pagesLoaded: number;
  /** Pages that errored or timed out. */
  pagesFailed: number;
  /** Links that looked like postings, across every page read. */
  jobLinksSeen: number;
  /** Postings actually extracted. */
  postingsFound: number;
}

/**
 * Breadth-first crawl of a company's own careers site.
 *
 * Deliberately conservative: same origin only (plus the three ATS hosts a
 * careers page commonly links out to), a hard page budget, a depth limit, and
 * a pause between fetches. This is someone's website, not a dataset.
 *
 * A page's schema.org JobPosting block, when it has one, is read first: it
 * states the location and posting date the rendered page buries or leaves
 * out. Without it a posting has no location at all, and the queue says so
 * rather than assuming it is in the country you searched.
 */
export async function crawlCareersPage(
  page: Page,
  startUrl: string,
  opts: { maxPages?: number; maxDepth?: number; delayMs?: number; stats?: CareersPageStats } = {},
): Promise<DiscoveredJob[]> {
  const maxPages = opts.maxPages ?? 40;
  const maxDepth = opts.maxDepth ?? 10;
  const delayMs = opts.delayMs ?? 400;
  const stats = opts.stats;

  const start = new URL(startUrl);
  const ibmSearch = start.hostname === 'www.ibm.com' && start.pathname === '/careers/search' &&
    start.searchParams.get('q') === 'confluent';
  const ibmPostingLink = 'a[href^="https://careers.ibm.com/"][href*="/careers/JobDetail"]';
  const allowedHosts = new Set([
    start.hostname,
    'job-boards.greenhouse.io',
    'boards.greenhouse.io',
    'jobs.lever.co',
    'jobs.ashbyhq.com',
    'apply.workable.com',
  ]);

  const seen = new Set<string>([startUrl]);
  const queue: { url: string; depth: number }[] = [{ url: startUrl, depth: 0 }];
  const found = new Map<string, DiscoveredJob>();
  let fetched = 0;

  while (queue.length && fetched < maxPages) {
    const { url, depth } = queue.shift()!;
    fetched++;
    if (stats) stats.pagesVisited++;
    try {
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      if (ibmSearch && depth === 0) {
        if (!response?.ok()) throw new Error(`IBM Careers returned HTTP ${response?.status() ?? 'unknown'}`);
        await page.locator(ibmPostingLink).first().waitFor({ state: 'attached', timeout: 15_000 });
      } else {
        await page.waitForTimeout(delayMs);
      }
      if (stats) stats.pagesLoaded++;
    } catch (error) {
      if (stats) stats.pagesFailed++;
      if (ibmSearch && depth === 0) throw error;
      continue;
    }

    const info = await page.evaluate((listingSelector) => {
      const text = {
        clean(s: string | null | undefined) {
          return (s ?? '').replace(/\s+/g, ' ').trim();
        },
      };
      return {
        title: text.clean(document.querySelector('h1')?.textContent),
        // A page that has an application form is a posting, not an index.
        hasApplyForm: !!document.querySelector(
          'form input[type="file"], form#application-form, [class*="application"] form',
        ),
        bodyText: text.clean(document.querySelector('main, article, body')?.textContent).slice(0, 20000),
        links: Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]')).map((a) => a.href),
        cards: listingSelector ? Array.from(document.querySelectorAll<HTMLAnchorElement>(listingSelector), (card) => ({
          url: card.href,
          title: text.clean(card.querySelector('.bx--card__heading')?.textContent),
          location: card.querySelector<HTMLElement>('.ibm--card__copy__inner')?.innerText.split('\n').at(-1)?.trim(),
        })) : [],
        ld: Array.from(document.querySelectorAll('script[type="application/ld+json"]')).map((s) => s.textContent ?? ''),
        siteName:
          text.clean(document.querySelector('meta[property="og:site_name"]')?.getAttribute('content')) ||
          location.hostname.replace(/^(www|jobs|careers|apply)\./, '').split('.')[0] ||
          '',
      };
    }, ibmSearch && depth === 0 ? ibmPostingLink : null);

    const company = ibmSearch ? 'Confluent' : info.siteName || start.hostname;
    const ld = jobPostingsFromLd(info.ld);

    for (const card of info.cards) {
      if (!card.title) continue;
      const posting = new URL(card.url);
      posting.searchParams.delete('source');
      const href = posting.toString();
      found.set(href, {
        url: href,
        ats: 'generic',
        title: card.title,
        companyName: company,
        location: card.location === 'Multiple Cities' ? undefined : card.location,
        remote: looksRemote(card.location ?? ''),
        descriptionText: '',
      });
    }

    if (ld.length > 1) {
      // An index page describing each of its postings: keep the ones that say where they live.
      for (const posting of ld) {
        const at = resolve(posting.url, url);
        if (at && posting.title && !found.has(at)) found.set(at, fromLd(posting, at, company));
      }
    }

    const own = ld.length === 1 ? ld[0] : undefined;
    const isPosting = (!ibmSearch || depth > 0) && (
      !!own?.title ||
      info.hasApplyForm ||
      (JOB_URL_HINTS.test(url) && info.title.length > 0 && info.bodyText.length > 400));

    if (isPosting && (own?.title || info.title)) {
      const card = found.get(url);
      const job: DiscoveredJob = own ? fromLd(own, url, company, info) : {
        url,
        ats: detectAts(url),
        title: info.title,
        companyName: company,
        remote: looksRemote(`${info.title} ${info.bodyText.slice(0, 1500)}`),
        descriptionText: info.bodyText,
      };
      found.set(url, { ...job, location: job.location ?? card?.location });
    }

    if (depth >= maxDepth) continue;

    for (const raw of info.links) {
      let link: URL;
      try {
        link = new URL(raw);
      } catch {
        continue;
      }
      link.hash = '';
      if (ibmSearch) {
        if (depth !== 0 || link.origin !== 'https://careers.ibm.com' ||
            !/\/careers\/JobDetail\/?$/i.test(link.pathname) || !link.searchParams.get('jobId')) continue;
        link.searchParams.delete('source');
      }
      const href = link.toString();
      if (seen.has(href)) continue;
      if (!ibmSearch && !allowedHosts.has(link.hostname)) continue;
      if (NON_JOB.test(href)) continue;
      // Follow links that either look like postings or look like an index page
      // that would contain them.
      if (!JOB_URL_HINTS.test(href) && !/careers?|jobs?|openings?/i.test(href)) continue;
      if (stats && JOB_URL_HINTS.test(href)) stats.jobLinksSeen++;
      seen.add(href);
      queue.push({ url: href, depth: depth + 1 });
    }
  }

  if (stats) stats.postingsFound = found.size;
  return [...found.values()];
}

/**
 * A posting from its JSON-LD, with the rendered page filling only what the
 * block left out. Location and date come from the block or not at all.
 */
function fromLd(
  ld: LdJobPosting,
  url: string,
  company: string,
  page?: { title: string; bodyText: string },
): DiscoveredJob {
  const title = ld.title || page?.title || '';
  const descriptionText = ld.descriptionText || page?.bodyText || '';
  return {
    url,
    ats: detectAts(url),
    title,
    companyName: ld.companyName || company,
    location: ld.location,
    remote: remoteFrom(ld.remote, `${ld.location ?? ''} ${title} ${descriptionText.slice(0, 1500)}`),
    descriptionText,
    postedAt: ld.postedAt,
  };
}

const resolve = (href: string | undefined, base: string): string | undefined => {
  if (!href) return undefined;
  try {
    const u = new URL(href, base);
    u.hash = '';
    return u.toString();
  } catch {
    return undefined;
  }
};

function detectAts(url: string): string {
  if (/greenhouse\.io/.test(url)) return 'greenhouse';
  if (/lever\.co/.test(url)) return 'lever';
  if (/ashbyhq\.com/.test(url)) return 'ashby';
  if (/workable\.com/.test(url)) return 'workable';
  return 'generic';
}
