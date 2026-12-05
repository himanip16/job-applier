import { lookup } from 'node:dns/promises';
import { prisma } from '../lib/db.js';
import { parseBoardUrl, boardKey, type BoardRef } from './boardUrls.js';
import { firecrawlSearch, isFirecrawlConfigured } from './firecrawl.js';
import { topCompanies } from './topCompanies.js';
import { registerCompany } from './companyRegistration.js';

export interface EmployerDiscoveryReport {
  candidates: number; verified: number; newVerified: number; creditsUsed: number; errors: string[];
}

/** Search untrusted pages only on public hosts, including every redirect hop. */
export async function readPublicPage(raw: string): Promise<{ url: string; html: string }> {
  let url = new URL(raw);
  for (let hop = 0; hop < 5; hop++) {
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Expected a public careers URL');
    const addresses = await lookup(url.hostname, { all: true });
    if (!addresses.length || addresses.some(({ address, family }) => family === 6
      ? !/^[23][0-9a-f]{3}:/i.test(address)
      : /^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|22[4-9]|23\d|24\d|25[0-5])\./.test(address))) throw new Error('Careers URL must resolve to a public address');
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const next = response.headers.get('location');
      if (!next) throw new Error('Redirect without a destination');
      url = new URL(next, url); continue;
    }
    if (!response.ok) throw new Error(`Careers page returned ${response.status}`);
    return { url: url.href, html: (await response.text()).slice(0, 2_000_000) };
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
  const domain = new URL(officialUrl).hostname.replace(/^www\./, '');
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
  if (/java|kafka|flink/i.test(text)) teams.push('payments streaming platforms', 'regulatory reporting market data');
  if (/golang|\bgo\b|aws/i.test(text)) teams.push('infrastructure fulfillment event processing');
  if (!teams.length) teams.push('software engineering technology');
  return teams.flatMap(team => [`${team} companies careers ${location}`, `${team} industry directory ${location}`]);
}

export async function discoverEmployers(): Promise<EmployerDiscoveryReport> {
  const report: EmployerDiscoveryReport = { candidates: 0, verified: 0, newVerified: 0, creditsUsed: 0, errors: [] };
  // Seed known domains without claiming verification or requiring any current vacancy.
  for (const row of topCompanies(Number.POSITIVE_INFINITY)) {
    if (!row.domain || row.source === 'careers-page') continue;
    const registered = await registerCompany({ ats: row.source, slug: row.handle }, row.company);
    await prisma.company.updateMany({ where: { id: registered.id, officialDomain: null }, data: { officialDomain: row.domain, discoveryMethod: 'curated-list' } });
  }
  const candidates = await prisma.company.findMany({ where: { enabled: true, officialDomain: { not: null }, verifiedAt: null }, orderBy: [{ lastDiscoveryAt: 'asc' }, { createdAt: 'asc' }], take: 20 });
  for (const company of candidates) {
    report.candidates++;
    try {
      const url = `https://${company.officialDomain}`;
      report.newVerified += await verifyEmployer(company.name, url, company.discoveryUrl ?? url);
      // Rotate unsuccessful candidates so one blocked page cannot starve discovery.
      await prisma.company.update({ where: { id: company.id }, data: { lastDiscoveryAt: new Date(), discoveryNote: 'Employer verification attempted; posting feed not fetched' } });
    } catch (error) {
      report.errors.push(`${company.name}: ${String(error)}`);
      await prisma.company.update({ where: { id: company.id }, data: { lastDiscoveryAt: new Date(), discoveryNote: `Verification failed: ${String(error)}` } });
    }
  }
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
            const name = page.html.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i)?.[1];
            if (!name || /directory|register|linkedin|indeed|glassdoor/i.test(name)) continue;
            report.candidates++;
            report.newVerified += await verifyEmployer(name, new URL(page.url).origin, hit.url);
          } catch (error) { report.errors.push(`${hit.url}: ${String(error)}`); }
        }
      } catch (error) { report.errors.push(String(error)); break; }
    }
  }
  report.verified = await prisma.company.count({ where: { verifiedAt: { not: null } } });
  return report;
}
