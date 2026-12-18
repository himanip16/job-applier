/**
 * Dry run: probe ATS boards for enabled watch-list companies whose careers-page
 * handle is a bare domain, and report what each would resolve to.
 */
import { readFileSync } from 'node:fs';
import { prisma } from '../lib/db.js';
import { getJson } from '../discovery/sources/http.js';

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';

const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'ac', 'ne', 'or', 'go', 'edu', 'gov', 'mil', 'int']);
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

function slugCandidates(domain: string): string[] {
  const labels = domain.split('.');
  const base = baseLabels(domain);
  const stems = new Set<string>();
  for (const sep of ['', '-', '_']) stems.add(base.join(sep));
  if (base.length > 1) stems.add(base[base.length - 1]!);
  if (labels.length === 2 && labels[1]!.length >= 4 && !GENERIC_TLD.has(labels[1]!)) stems.add(labels[1]!);
  return [...stems].filter((s) => s.length >= 3 && !RESERVED_SLUG.has(s));
}

function prettify(stem: string): string {
  return stem
    .split(/[-_]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function normalizeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function nameMatches(boardName: string | undefined, stem: string): boolean {
  if (!boardName) return false;
  const a = normalizeName(boardName);
  const b = normalizeName(stem);
  if (!a || !b) return false;
  return a === b || (Math.min(a.length, b.length) >= 4 && (a.includes(b) || b.includes(a)));
}

interface ProbeResult { source: string; handle: string; openings: number; name?: string; named: boolean }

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
          if (r.name ? named : r.openings > 0) hits.push({ source: probe.source, handle: slug, openings: r.openings, name: r.name, named });
        } catch { /* board does not exist */ }
      }),
    ),
  );
  const order = PROBES.map((p) => p.source);
  hits.sort((a, b) => Number(b.named) - Number(a.named) || b.openings - a.openings || order.indexOf(a.source) - order.indexOf(b.source));
  return hits;
}

async function careersUrl(domain: string): Promise<string> {
  for (const path of ['/careers', '/jobs', '/']) {
    try {
      const res = await fetch(`https://${domain}${path}`, {
        redirect: 'follow',
        signal: AbortSignal.timeout(10_000),
        headers: { 'user-agent': BROWSER_UA, accept: 'text/html' },
      });
      if (res.status < 400) return res.url;
    } catch { /* try the next */ }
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

const readable = (source: string, handle: string) => source !== 'careers-page' || /^https?:\/\//i.test(handle);

async function main() {
  const rows = await prisma.company.findMany({
    where: { enabled: true },
    select: { id: true, name: true, source: true, handle: true, officialDomain: true },
    orderBy: { name: 'asc' },
  });
  const bad = rows.filter((r) => !readable(r.source, r.handle));
  const good = rows.filter((r) => readable(r.source, r.handle));
  const goodByDomain = new Map<string, (typeof rows)[number]>();
  for (const r of good) if (r.officialDomain) goodByDomain.set(r.officialDomain.toLowerCase(), r);

  const curated = JSON.parse(readFileSync(new URL('../../../../companies_50lpa.json', import.meta.url), 'utf8')) as
    { company: string; domain: string; source: string; handle: string }[];
  const curatedByDomain = new Map<string, (typeof curated)[number]>();
  for (const r of curated) if (readable(r.source, r.handle)) curatedByDomain.set(r.domain.toLowerCase(), r);

  await pool(bad, 8, async (row) => {
    const domain = (row.officialDomain ?? row.handle).toLowerCase();
    const dupDb = goodByDomain.get(domain);
    const dupCurated = curatedByDomain.get(domain);
    if (dupDb || dupCurated) {
      const d = dupDb ? `db:${dupDb.name}:${dupDb.source}:${dupDb.handle}` : `curated:${dupCurated!.company}:${dupCurated!.source}:${dupCurated!.handle}`;
      console.log(`DUP\t${row.name}\t${domain}\t${d}`);
      return;
    }
    const hits = await probeBoards(domain);
    const best = hits[0];
    if (best) console.log(`BOARD\t${row.name}\t${domain}\t${best.source}\t${best.handle}\t${best.openings}\t${best.name ?? ''}`);
    else console.log(`CAREERS\t${row.name}\t${domain}\t${await careersUrl(domain)}`);
  });
}

main().finally(() => prisma.$disconnect());
