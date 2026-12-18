/**
 * Resolve a real source for every enabled watch-list company whose careers-page
 * handle is a bare domain, and for the two curated-list entries in that state.
 *
 *   tsx src/scripts/tmpApplySources.ts          # dry run
 *   tsx src/scripts/tmpApplySources.ts apply    # write changes
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { prisma } from '../lib/db.js';
import { getJson } from '../discovery/sources/http.js';

const APPLY = process.argv.includes('apply');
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
  return stem.split(/[-_]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}
const normalizeName = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');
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
      const data = await getJson<{ name?: string; jobs?: unknown[] }>(`https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(slug)}`);
      return { openings: data.jobs?.length ?? 0, name: data.name };
    },
  },
];

async function probeBoards(domain: string): Promise<ProbeResult[]> {
  const stems = slugCandidates(domain);
  const primary = prettify(baseLabels(domain).join('-'));
  const hits: ProbeResult[] = [];
  await Promise.all(stems.flatMap((slug) => PROBES.map(async (probe) => {
    try {
      const r = await probe.read(slug);
      const named = nameMatches(r.name, slug) || nameMatches(r.name, primary);
      if (r.name ? named : r.openings > 0) hits.push({ source: probe.source, handle: slug, openings: r.openings, name: r.name, named });
    } catch { /* board does not exist */ }
  })));
  const order = PROBES.map((p) => p.source);
  hits.sort((a, b) => Number(b.named) - Number(a.named) || b.openings - a.openings || order.indexOf(a.source) - order.indexOf(b.source));
  return hits;
}

/** A board is only used when it actually has openings. */
function usable(hit: ProbeResult | undefined): hit is ProbeResult {
  return !!hit && hit.openings > 0;
}

async function fetchOk(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(12_000),
      headers: { 'user-agent': BROWSER_UA, accept: 'text/html' },
    });
    return res.status < 400 ? res.url : null;
  } catch { return null; }
}

const CAREER_WORDS = /career|jobs?|hiring|join.?us|work.?with.?us|opportunit/i;

/** The most specific careers URL this site offers, homepage as a last resort. */
async function careersUrl(domain: string): Promise<string> {
  for (const path of ['/careers', '/career', '/jobs', '/join-us']) {
    const ok = await fetchOk(`https://${domain}${path}`);
    if (ok) return ok;
  }
  const home = await fetchOk(`https://${domain}`);
  if (home) {
    try {
      const res = await fetch(home, { headers: { 'user-agent': BROWSER_UA }, signal: AbortSignal.timeout(12_000) });
      const html = await res.text();
      const links = [...html.matchAll(/href=["']([^"']+)["']/gi)]
        .map((m) => m[1]!)
        .filter((href) => CAREER_WORDS.test(href))
        .map((href) => { try { return new URL(href, home).toString(); } catch { return null; } })
        .filter((u): u is string => !!u && new URL(u).hostname.endsWith(new URL(home).hostname.replace(/^www\./, '')));
      for (const link of [...new Set(links)].slice(0, 4)) {
        const ok = await fetchOk(link);
        if (ok) return ok;
      }
    } catch { /* fall through */ }
    return home;
  }
  return `https://${domain}`;
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

const readable = (source: string, handle: string) => source !== 'careers-page' || /^https?:\/\//i.test(handle);

/** Hand-checked sources where probing found nothing (or found the wrong company). */
const OVERRIDES = new Map<string, { source: string; handle: string }>([
  ['scalable.capital', { source: 'careers-page', handle: 'https://de.scalable.capital/careers' }],
  ['box.com', { source: 'careers-page', handle: 'https://careers.box.com/' }],
  ['docusign.com', { source: 'careers-page', handle: 'https://careers.docusign.com/' }],
  ['sap.com', { source: 'careers-page', handle: 'https://jobs.sap.com/' }],
  ['personio.com', { source: 'careers-page', handle: 'https://www.personio.com/about-personio/careers/' }],
  ['kredivo.com', { source: 'careers-page', handle: 'https://careers.kredivocorp.com/' }],
  ['justeattakeaway.com', { source: 'careers-page', handle: 'https://careers.justeattakeaway.com/' }],
  ['traderepublic.com', { source: 'careers-page', handle: 'https://traderepublic.com/en-de/about#career' }],
  ['whitefieldcareers.com', { source: 'careers-page', handle: 'https://whitefieldcareers.com/' }],
]);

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
  const goodByName = new Map<string, (typeof rows)[number]>();
  for (const r of good) goodByName.set(normalizeName(r.name), r);
  const taken = new Set(good.map((r) => `${r.source}:${r.handle}`));

  const stats = { disabled: 0, boards: 0, careers: 0 };
  const plan: { row: (typeof bad)[number]; action: 'disable' | 'update'; source?: string; handle?: string; note: string }[] = [];

  await pool(bad, 8, async (row) => {
    const domain = (row.officialDomain ?? row.handle).toLowerCase();
    const dup = goodByDomain.get(domain) ?? goodByName.get(normalizeName(row.name));
    if (dup) {
      plan.push({ row, action: 'disable', note: `duplicate of ${dup.name} (${dup.source}:${dup.handle})` });
      return;
    }
    const override = OVERRIDES.get(domain);
    if (override) {
      plan.push({ row, action: 'update', source: override.source, handle: override.handle, note: `${override.handle} (hand-checked)` });
      return;
    }
    const hits = await probeBoards(domain);
    const best = hits[0];
    if (usable(best) && !taken.has(`${best.source}:${best.handle}`)) {
      plan.push({ row, action: 'update', source: best.source, handle: best.handle, note: `${best.source}:${best.handle} (${best.openings} openings${best.name ? `, ${best.name}` : ''})` });
      taken.add(`${best.source}:${best.handle}`);
      return;
    }
    const url = await careersUrl(domain);
    plan.push({ row, action: 'update', source: 'careers-page', handle: url, note: url });
  });

  plan.sort((a, b) => a.row.name.localeCompare(b.row.name));
  for (const p of plan) {
    console.log(`${p.action.toUpperCase()}\t${p.row.name}\t${p.row.officialDomain ?? p.row.handle}\t${p.note}`);
    if (p.action === 'disable') stats.disabled++;
    else if (p.source === 'careers-page') stats.careers++;
    else stats.boards++;
  }
  console.log(`\n${bad.length} rows: ${stats.boards} boards, ${stats.careers} careers pages, ${stats.disabled} duplicates disabled`);

  if (APPLY) {
    for (const p of plan) {
      if (p.action === 'disable') {
        await prisma.company.update({
          where: { id: p.row.id },
          data: { enabled: false, discoveryMethod: 'dedupe', discoveryNote: `Disabled: ${p.note}` },
        });
      } else {
        await prisma.company.update({
          where: { id: p.row.id },
          data: { source: p.source!, handle: p.handle!, discoveryMethod: 'source-resolution', discoveryNote: p.note },
        });
      }
    }
    console.log('database updated');

    const curatedPath = new URL('../../../../companies_50lpa.json', import.meta.url);
    const curated = JSON.parse(readFileSync(curatedPath, 'utf8')) as { company: string; domain: string; source: string; handle: string }[];
    for (const row of curated) {
      if (row.company === 'Games24x7') { row.source = 'careers-page'; row.handle = 'https://www.games24x7.com/life#join-us'; }
      if (row.company === 'Mobile Premier League') { row.source = 'careers-page'; row.handle = 'https://www.mpl.live/'; }
    }
    writeFileSync(curatedPath, JSON.stringify(curated, null, 2));
    console.log('companies_50lpa.json updated');
  }
}

main().finally(() => prisma.$disconnect());
