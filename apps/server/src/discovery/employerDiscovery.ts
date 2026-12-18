import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { prisma } from '../lib/db.js';
import { parseBoardUrl, boardKey, type BoardRef } from './boardUrls.js';
import { firecrawlSearch, isFirecrawlConfigured } from './firecrawl.js';
import { topCompanies } from './topCompanies.js';
import { registerCompany } from './companyRegistration.js';

export interface EmployerDiscoveryReport {
  candidates: number; verified: number; newVerified: number; creditsUsed: number; errors: string[];
}

const MAX_BYTES = 2_000_000;
const REDIRECTS = 5;
const CONCURRENCY = 4;
const MAX_REPORTED_ERRORS = 20;

/* ------------------------------------------------------------------ safe fetch */

/** Every range that is not a public host. net.BlockList does the matching, so IPv6 forms are not missed. */
const NOT_PUBLIC = new net.BlockList();
for (const [a, p] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) NOT_PUBLIC.addSubnet(a, p, 'ipv4');
for (const [a, p] of [
  ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['100::', 64], ['2001::', 23],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) NOT_PUBLIC.addSubnet(a, p, 'ipv6');

const isPublicAddress = (address: string, family: number) => !NOT_PUBLIC.check(address, family === 6 ? 'ipv6' : 'ipv4');
const NOT_PUBLIC_MESSAGE = 'Careers URL must resolve to a public address';

/**
 * Runs when the socket connects, so the address checked is the address used.
 * Looking the name up first and then calling fetch() resolved it twice, and a
 * host that answers differently the second time (DNS rebinding) got through.
 */
const publicOnlyLookup = ((hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = addresses as LookupAddress[];
    if (!list.length || list.some((a) => !isPublicAddress(a.address, a.family))) return callback(new Error(NOT_PUBLIC_MESSAGE));
    return options.all ? callback(null, list) : callback(null, list[0]!.address, list[0]!.family);
  });
}) as unknown as net.LookupFunction;

function assertPublicTarget(url: URL) {
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Expected a public careers URL');
  if (url.port && !['80', '443'].includes(url.port)) throw new Error('Expected a public careers URL');
  // A literal IP skips the lookup above, so check it directly.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = net.isIP(host);
  if (family && !isPublicAddress(host, family)) throw new Error(NOT_PUBLIC_MESSAGE);
}

type Fetched = { status: number; location: string | null; type: string; body: string };

/** One request, no redirects. Stops reading at MAX_BYTES instead of loading a huge body first. */
function fetchOnce(url: URL): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const timer = setTimeout(() => req.destroy(new Error('Careers page timed out')), 20_000);
    const finish = (fn: () => void) => { clearTimeout(timer); fn(); };
    const req = lib.get(url, {
      lookup: publicOnlyLookup,
      timeout: 15_000,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; JobApplierBot/1.0)', accept: 'text/html,application/xhtml+xml' },
    }, (res) => {
      const status = res.statusCode ?? 0;
      const location = typeof res.headers.location === 'string' ? res.headers.location : null;
      const type = String(res.headers['content-type'] ?? '');
      if (status < 200 || status >= 300) { res.destroy(); return finish(() => resolve({ status, location, type, body: '' })); }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => { chunks.push(c); size += c.length; if (size >= MAX_BYTES) res.destroy(); });
      res.on('close', () => finish(() => resolve({ status, location, type, body: Buffer.concat(chunks).toString('utf8').slice(0, MAX_BYTES) })));
    });
    req.on('timeout', () => req.destroy(new Error('Careers page timed out')));
    req.on('error', (e) => finish(() => reject(e)));
  });
}

/** Search untrusted pages only on public hosts, including every redirect hop. */
export async function readPublicPage(raw: string): Promise<{ url: string; html: string }> {
  let url = new URL(raw);
  for (let hop = 0; hop < REDIRECTS; hop++) {
    assertPublicTarget(url);
    const res = await fetchOnce(url);
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      if (!res.location) throw new Error('Redirect without a destination');
      url = new URL(res.location, url);
      continue;
    }
    if (res.status < 200 || res.status >= 300) throw new Error(`Careers page returned ${res.status}`);
    if (res.type && !/html|xml/i.test(res.type)) throw new Error('Careers page is not a web page');
    return { url: url.href, html: res.body };
  }
  throw new Error('Too many careers redirects');
}

export function pageLinks(html: string, base: string): string[] {
  const links = new Set<string>();
  for (const m of html.matchAll(/(?:href|src)\s*=\s*["']([^"']+)["']/gi)) {
    try {
      const url = new URL(m[1]!.replace(/&amp;/g, '&'), base);
      if (url.protocol === 'https:' || url.protocol === 'http:') links.add(url.href);
    } catch { /* Ignore malformed links. */ }
  }
  return [...links];
}

/** Verification records an actual link from the supplied employer domain to its board. */
export async function verifyEmployer(
  name: string, officialUrl: string, discoveryUrl = officialUrl,
  read = readPublicPage,
): Promise<number> {
  let domain: string;
  try {
    domain = new URL(officialUrl).hostname.replace(/^www\./, '');
  } catch {
    throw new Error('Enter the full website address, like https://acme.com');
  }
  const own = (url: string) => {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return host === domain || host.endsWith(`.${domain}`);
  };
  const first = await read(officialUrl);
  if (!own(first.url)) throw new Error('Official URL redirected to another domain; verify that domain separately');
  const pages = [first];
  for (const url of pageLinks(first.html, first.url).filter(u => own(u) && /career|jobs|join-us|work-with-us/i.test(new URL(u).pathname)).slice(0, 3)) {
    try { const page = await read(url); if (own(page.url)) pages.push(page); } catch { /* Other careers links may work. */ }
  }
  const boards = new Map<string, { ref: BoardRef; url: string; page: string }>();
  for (const page of pages) for (const url of pageLinks(page.html, page.url)) {
    const ref = parseBoardUrl(url);
    if (ref) boards.set(boardKey(ref), { ref, url, page: page.url });
  }
  let newlyVerified = 0;
  for (const { ref, url, page } of boards.values()) {
    const registered = await registerCompany(ref, name);
    const previous = await prisma.company.findUniqueOrThrow({ where: { id: registered.id } });
    if (previous.officialDomain && previous.officialDomain !== domain && previous.verifiedAt) continue;
    await prisma.company.update({ where: { id: registered.id }, data: {
      officialDomain: domain, careersUrl: url, discoveryUrl, discoveryMethod: 'official-careers-link',
      verificationUrl: page, verifiedAt: new Date(),
    } });
    if (!previous.verifiedAt) newlyVerified++;
  }
  return newlyVerified;
}

export function employerQueries(text: string, location: string): string[] {
  const teams: string[] = [];
  // Whole words only. "java" used to match "JavaScript", and "go" matched the English word.
  if (/\b(?:java|kafka|flink)\b/i.test(text)) teams.push('payments streaming platforms', 'regulatory reporting market data');
  if (/\bgolang\b|\bGo\b|\baws\b/i.test(text)) teams.push('infrastructure fulfillment event processing');
  if (!teams.length) teams.push('software engineering technology');
  return teams.flatMap(team => [`${team} companies careers ${location}`, `${team} industry directory ${location}`]);
}

/** Run `fn` over `items`, at most `size` at a time. */
async function inPool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

export async function discoverEmployers(): Promise<EmployerDiscoveryReport> {
  const report: EmployerDiscoveryReport = { candidates: 0, verified: 0, newVerified: 0, creditsUsed: 0, errors: [] };
  const fail = (message: string) => { if (report.errors.length < MAX_REPORTED_ERRORS) report.errors.push(message); };

  // Seed known domains without claiming verification or requiring any current vacancy.
  for (const row of await topCompanies(Number.POSITIVE_INFINITY)) {
    if (!row.domain || row.source === 'careers-page') continue;
    const registered = await registerCompany({ ats: row.source, slug: row.handle }, row.company);
    await prisma.company.updateMany({ where: { id: registered.id, officialDomain: null }, data: { officialDomain: row.domain, discoveryMethod: 'curated-list' } });
  }

  const candidates = await prisma.company.findMany({ where: { enabled: true, officialDomain: { not: null }, verifiedAt: null }, orderBy: [{ lastDiscoveryAt: 'asc' }, { createdAt: 'asc' }], take: 20 });
  // A few at a time: twenty slow sites one after another could run for many minutes.
  await inPool(candidates, CONCURRENCY, async (company) => {
    report.candidates++;
    try {
      const url = `https://${company.officialDomain}`;
      // Read the result first, then add it. `report.x += await y` reads x before the await,
      // so two companies finishing together would overwrite each other's count.
      const added = await verifyEmployer(company.name, url, company.discoveryUrl ?? url);
      report.newVerified += added;
      // Rotate unsuccessful candidates so one blocked page cannot starve discovery.
      await prisma.company.update({ where: { id: company.id }, data: { lastDiscoveryAt: new Date(), discoveryNote: 'Employer verification attempted; posting feed not fetched' } });
    } catch (error) {
      fail(`${company.name}: ${String(error)}`);
      await prisma.company.update({ where: { id: company.id }, data: { lastDiscoveryAt: new Date(), discoveryNote: `Verification failed: ${String(error)}` } });
    }
  });

  if (isFirecrawlConfigured()) {
    const profiles = await prisma.profile.findMany({ select: { summary: true, resumeText: true, discoveryCountry: true } });
    const queries = [...new Set(profiles.flatMap(p => employerQueries(`${p.summary ?? ''} ${p.resumeText ?? ''}`, p.discoveryCountry ?? 'worldwide')))];
    for (const query of queries.slice(0, 6)) {
      try {
        // No freshness restriction: employers can be discovered with zero current vacancies.
        const result = await firecrawlSearch(query, { limit: 8, tbs: '' });
        report.creditsUsed += result.creditsUsed;
        for (const hit of result.hits) {
          if (parseBoardUrl(hit.url)) continue;
          try {
            const page = await readPublicPage(hit.url);
            // A directory is a discovery route, not an employer. Require a named site
            // and an actual careers link before accepting its recruiting board.
            // Take the whole <meta> tag, so it works whichever attribute comes first.
            const tag = page.html.match(/<meta[^>]+property=["']og:site_name["'][^>]*>/i)?.[0];
            const name = tag?.match(/content=["']([^"']+)["']/i)?.[1]?.replace(/&amp;/g, '&').trim();
            if (!name || /directory|register|linkedin|indeed|glassdoor/i.test(name)) continue;
            report.candidates++;
            const added = await verifyEmployer(name, new URL(page.url).origin, hit.url);
            report.newVerified += added;
          } catch (error) { fail(`${hit.url}: ${String(error)}`); }
        }
      } catch (error) { fail(String(error)); break; }
    }
  }
  report.verified = await prisma.company.count({ where: { verifiedAt: { not: null } } });
  return report;
}
