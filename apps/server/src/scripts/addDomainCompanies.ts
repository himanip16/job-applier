/**
 * Add the domains in companies_domains.json to the watch list (companies table).
 *
 * For each domain we first probe the four board APIs the crawler supports
 * (Greenhouse, Ashby, Lever, Workable) with slugs derived from the domain.
 * A board only wins when it names itself after the company or, for the APIs
 * that do not return a name, when it actually has openings - a bare slug like
 * "app" or "you" must not attach to somebody else's board.
 *
 * Whatever does not resolve becomes a careers-page row pointing at the first
 * of /careers, /jobs or the homepage that answers, with officialDomain set so
 * a later employer-discovery pass can still upgrade it to a real board.
 *
 *   tsx src/scripts/addDomainCompanies.ts          # add only
 *   tsx src/scripts/addDomainCompanies.ts verify   # then verify careers pages
 */
import { readFileSync } from 'node:fs';
import { prisma } from '../lib/db.js';
import { getJson } from '../discovery/sources/http.js';
import { normalizeName } from '../discovery/companySearch.js';
import { verifyEmployer } from '../discovery/employerDiscovery.js';

const DOMAINS_URL = new URL('../../../../companies_domains.json', import.meta.url);
const CURATED_URL = new URL('../../../../companies_50lpa.json', import.meta.url);

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';

// Labels that are public suffixes, not the company: deliveroo.co.uk -> deliveroo.
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'ac', 'ne', 'or', 'go', 'edu', 'gov', 'mil', 'int']);
// TLDs that are generic: on a two-label domain the company is the first label
// (zeta.tech -> zeta). Anything else (home.barclays -> barclays) is also tried.
const GENERIC_TLD = new Set(
  `com net org edu gov mil int io ai co in us uk app dev xyz tech live bike group finance cloud today me tv cc ws gg im ly
   be at by my no on up we do go hi he ox ex ax ix ux qz cx gs ms ps rs vc ac ad ae af ag al ao aq ar as aw az ba bb bd bf
   bg bh bi bj bl bm bn bo bq br bs bt bv bw bz ca cd cf cg ch ci ck cl cm cn cr cu cv cw cy cz de dj dk dm dz ec ee eg eh
   er es et eu fi fj fk fo fr ga gb gd ge gf gh gi gl gm gn gp gq gr gt gu gw gy hk hm hn hr ht hu id ie il iq ir is it je
   jm jo jp ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ma mc md mg mh mk ml mm mn mo mp mq mr mt mu mv
   mw mx mz na nc ne nf ng ni nl np nr nu nz om pa pe pf pg ph pk pl pm pn pr pt pw py qa re ro rs ru rw sa sb sc sd se sg
   si sj sk sl sm sn sr ss st su sv sx sy sz tc td tf tg th tj tk tl tm tn to tt ua ug um uy uz va vc ve vg vi vn vu wf ye
   yt za zm zw jobs mobi museum tel travel aero asia cat coop xxx post idv biz info name pro shop store site online digital
   agency solutions systems software network ventures capital partners holdings international global world life company
   enterprises industries labs security money zone world wide group today live online tech`.split(/\s+/),
);
const RESERVED_SLUG = new Set(['embed', 'jobs', 'job', 'apply', 'api', 'search', 'j', '']);

function baseLabels(domain: string): string[] {
  const labels = domain.split('.');
  if (labels.length >= 3 && SECOND_LEVEL.has(labels[labels.length - 2]!) && labels[labels.length - 1]!.length === 2) {
    return labels.slice(0, -2);
  }
  return labels.slice(0, -1);
}

/** Slugs a board for this domain plausibly uses. */
function slugCandidates(domain: string): string[] {
  const labels = domain.split('.');
  const base = baseLabels(domain);
  const stems = new Set<string>();
  for (const sep of ['', '-', '_']) stems.add(base.join(sep));
  if (base.length > 1) stems.add(base[base.length - 1]!);
  // Brand TLDs: home.barclays is Barclays, zeta.tech is Zeta (filtered above).
  if (labels.length === 2 && labels[1]!.length >= 4 && !GENERIC_TLD.has(labels[1]!)) stems.add(labels[1]!);
  return [...stems].filter((s) => s.length >= 3 && !RESERVED_SLUG.has(s));
}

/** Dedupe key: the domain stem with all separators removed. */
function dedupeKey(domain: string): string {
  return baseLabels(domain).join('').replace(/[^a-z0-9]/g, '');
}

function prettify(stem: string): string {
  return stem
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/** Same company, allowing "JPMorgan" to match a board named "JPMorgan Chase". */
function nameMatches(boardName: string | undefined, stem: string): boolean {
  if (!boardName) return false;
  const a = normalizeName(boardName);
  const b = normalizeName(stem);
  if (!a || !b) return false;
  return a === b || (Math.min(a.length, b.length) >= 4 && (a.includes(b) || b.includes(a)));
}

interface ProbeResult {
  source: string;
  handle: string;
  openings: number;
  name?: string;
  named: boolean;
}

const PROBES: { source: string; read: (slug: string) => Promise<{ openings: number; name?: string }> }[] = [
  {
    source: 'greenhouse',
    read: async (slug) => {
      const enc = encodeURIComponent(slug);
      const [board, jobs] = await Promise.all([
        getJson<{ name?: string }>(`https://boards-api.greenhouse.io/v1/boards/${enc}`),
        getJson<{ jobs?: unknown[] }>(`https://boards-api.greenhouse.io/v1/boards/${enc}/jobs`),
      ]);
      return { openings: jobs.jobs?.length ?? 0, name: board.name };
    },
  },
  {
    source: 'ashby',
    read: async (slug) => {
      const data = await getJson<{ jobs?: unknown[] }>(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`);
      return { openings: data.jobs?.length ?? 0 };
    },
  },
  {
    source: 'lever',
    read: async (slug) => {
      const data = await getJson<unknown[]>(`https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`);
      return { openings: Array.isArray(data) ? data.length : 0 };
    },
  },
  {
    source: 'workable',
    read: async (slug) => {
      const data = await getJson<{ name?: string; jobs?: unknown[] }>(
        `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(slug)}`,
      );
      return { openings: data.jobs?.length ?? 0, name: data.name };
    },
  },
];

async function probeBoards(domain: string): Promise<ProbeResult[]> {
  const stems = slugCandidates(domain);
  const primary = prettify(baseLabels(domain).join('-'));
  const hits: ProbeResult[] = [];
  await Promise.all(
    stems.flatMap((slug) =>
      PROBES.map(async (probe) => {
        try {
          const r = await probe.read(slug);
          const named = nameMatches(r.name, slug) || nameMatches(r.name, primary);
          // A named board must name itself after us; a nameless one must have jobs.
          if (r.name ? named : r.openings > 0) {
            hits.push({ source: probe.source, handle: slug, openings: r.openings, name: r.name, named });
          }
        } catch {
          /* board does not exist */
        }
      }),
    ),
  );
  // Verified names first, then the busiest board, then probe order.
  const order = PROBES.map((p) => p.source);
  hits.sort((a, b) => Number(b.named) - Number(a.named) || b.openings - a.openings || order.indexOf(a.source) - order.indexOf(b.source));
  return hits;
}

/** First of /careers, /jobs or the homepage that answers. */
async function careersUrl(domain: string): Promise<string> {
  for (const path of ['/careers', '/jobs', '/']) {
    try {
      const res = await fetch(`https://${domain}${path}`, {
        redirect: 'follow',
        signal: AbortSignal.timeout(10_000),
        headers: { 'user-agent': BROWSER_UA, accept: 'text/html' },
      });
      if (res.status < 400) return res.url;
    } catch {
      /* try the next */
    }
  }
  return `https://${domain}`;
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]!);
    }),
  );
}

interface Row {
  company: string;
  domain: string;
  source: string;
  handle: string;
}

const readable = (source: string, handle: string) => source !== 'careers-page' || /^https?:\/\//i.test(handle);

async function add() {
  const domains: string[] = JSON.parse(readFileSync(DOMAINS_URL, 'utf8'));
  const curated = JSON.parse(readFileSync(CURATED_URL, 'utf8')) as Row[];
  const curatedDomains = new Set(curated.filter((r) => readable(r.source, r.handle)).map((r) => r.domain));

  // Dedupe the input by domain stem; skip what the curated list already covers.
  const seen = new Set<string>();
  const todo: string[] = [];
  for (const raw of domains) {
    const domain = raw.trim().toLowerCase();
    const key = dedupeKey(domain);
    if (!key || seen.has(key) || curatedDomains.has(domain)) continue;
    seen.add(key);
    todo.push(domain);
  }
  console.log(`${domains.length} domains -> ${todo.length} unique after dedupe and curated-list overlap`);

  // Existing rows we can adopt instead of duplicating: keyed by domain.
  const existing = await prisma.company.findMany({
    select: { id: true, name: true, source: true, handle: true, officialDomain: true },
  });
  const byDomain = new Map<string, (typeof existing)[number]>();
  for (const row of existing) {
    const keys = [row.officialDomain];
    if (/^https?:\/\//i.test(row.handle)) {
      try {
        keys.push(new URL(row.handle).hostname.replace(/^www\./, ''));
      } catch { /* not a url */ }
    } else if (row.handle.includes('.')) {
      keys.push(row.handle.replace(/^www\./, ''));
    }
    for (const k of keys) if (k) byDomain.set(k.toLowerCase(), row);
  }

  const stats = { ats: 0, careers: 0, curated: 0, failed: 0 };
  let done = 0;

  await pool(todo, 12, async (domain) => {
    try {
      const stem = prettify(baseLabels(domain).join('-'));
      const hits = await probeBoards(domain);
      const best = hits[0];
      const source = best?.source ?? 'careers-page';
      const handle = best?.handle ?? (await careersUrl(domain));
      const name = best?.name?.trim() || stem;

      const bySourceHandle = await prisma.company.findUnique({
        where: { source_handle: { source, handle } },
        select: { id: true },
      });
      const placeholder = byDomain.get(domain);

      if (bySourceHandle) {
        await prisma.company.update({
          where: { id: bySourceHandle.id },
          data: { name, enabled: true, officialDomain: domain },
        });
        // A careers-page placeholder for the same domain is now redundant.
        if (placeholder && placeholder.id !== bySourceHandle.id && placeholder.source === 'careers-page') {
          await prisma.company.update({ where: { id: placeholder.id }, data: { enabled: false } }).catch(() => {});
        }
      } else if (placeholder) {
        await prisma.company.update({
          where: { id: placeholder.id },
          data: { name, source, handle, enabled: true, officialDomain: domain },
        });
      } else {
        await prisma.company.create({
          data: { name, source, handle, enabled: true, officialDomain: domain },
        });
      }

      if (source === 'careers-page') stats.careers++;
      else stats.ats++;
      if (++done % 50 === 0) console.log(`  ...${done}/${todo.length}`);
    } catch (err) {
      stats.failed++;
      console.error(`  x ${domain}: ${(err as Error).message}`);
    }
  });

  console.log(`\nDone. ATS boards: ${stats.ats}, careers-page: ${stats.careers}, failed: ${stats.failed}`);
}

async function verify() {
  const rows = await prisma.company.findMany({
    where: { enabled: true, source: 'careers-page', officialDomain: { not: null }, verifiedAt: null },
    select: { id: true, name: true, officialDomain: true },
    orderBy: { createdAt: 'asc' },
  });
  console.log(`Verifying ${rows.length} careers-page companies...`);
  let done = 0, found = 0, failed = 0;
  await pool(rows, 4, async (row) => {
    try {
      const added = await verifyEmployer(row.name, `https://${row.officialDomain}`);
      found += added;
      if (++done % 25 === 0) console.log(`  ...${done}/${rows.length} (${found} boards found)`);
    } catch (err) {
      failed++;
      await prisma.company.update({
        where: { id: row.id },
        data: { lastDiscoveryAt: new Date(), discoveryNote: `Verification failed: ${String(err)}` },
      }).catch(() => {});
      if (++done % 25 === 0) console.log(`  ...${done}/${rows.length} (${found} boards found)`);
    }
  });
  console.log(`\nVerify done. Processed: ${done}, boards registered: ${found}, failed: ${failed}`);
}

const mode = process.argv[2] ?? 'all';
if (mode === 'add' || mode === 'all') await add();
if (mode === 'verify' || mode === 'all') await verify();
await prisma.$disconnect();
