/**
 * Merge duplicate companies that share the same normalized name AND source.
 *
 * The companies table is unique on (source, handle), but the same employer
 * ends up listed once per board slug variant ("Abnormal AI" on greenhouse as
 * both "abnormal" and "abnormalsecurity"). Each duplicate row is crawled
 * separately and counts separately on the watch list.
 *
 * Same-name rows on DIFFERENT sources are not merged automatically - they can
 * be different employers that share a name, or the same company on two boards
 * where only one slug is right. Those groups are printed under REVIEW for a
 * human to decide.
 *
 * For every mergeable group this picks one survivor - verified first, then
 * most postings, then most recent successful crawl - repoints the losers'
 * job leads onto the survivor, and deletes the losers inside one transaction
 * per group. Deleting a company cascades its postings, snapshots, limits and
 * exposures; leads keep their rows.
 *
 *   tsx src/scripts/dedupeCompanies.ts          # print the plan only
 *   tsx src/scripts/dedupeCompanies.ts --apply  # delete the losers
 */
import { prisma } from '../lib/db.js';

const APPLY = process.argv.includes('--apply');

const nameKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ');

type Row = {
  id: string;
  name: string;
  source: string;
  handle: string;
  verifiedAt: Date | null;
  lastSuccessAt: Date | null;
  lastCrawledAt: Date | null;
  postings: number;
  leads: number;
};

// Verified boards first: an unverified row with more postings can still be
// the wrong slug, while a verified one is known-good.
function rank(c: Row): readonly number[] {
  return [
    c.verifiedAt ? 1 : 0,
    c.postings,
    c.lastSuccessAt?.getTime() ?? 0,
    c.lastCrawledAt?.getTime() ?? 0,
  ];
}

function better(a: Row, b: Row) {
  const ra = rank(a);
  const rb = rank(b);
  for (let i = 0; i < ra.length; i++) {
    const av = ra[i] ?? 0;
    const bv = rb[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return a.id < b.id;
}

async function mergeGroup(keep: Row, drop: Row[]) {
  await prisma.$transaction(async (tx) => {
    for (const loser of drop) {
      // Leads survive the company delete but would lose their company link;
      // repoint them at the survivor first so filters and "hide company"
      // keep working.
      await tx.jobLead.updateMany({
        where: { companyId: loser.id },
        data: { companyId: keep.id },
      });
      await tx.company.delete({ where: { id: loser.id } });
    }
  });
}

async function main() {
  const companies = await prisma.company.findMany({
    include: { _count: { select: { postings: true, leads: true } } },
    orderBy: { name: 'asc' },
  });

  const byName = new Map<string, Row[]>();
  for (const c of companies) {
    const row: Row = {
      id: c.id,
      name: c.name,
      source: c.source,
      handle: c.handle,
      verifiedAt: c.verifiedAt,
      lastSuccessAt: c.lastSuccessAt,
      lastCrawledAt: c.lastCrawledAt,
      postings: c._count.postings,
      leads: c._count.leads,
    };
    const key = nameKey(c.name);
    const group = byName.get(key) ?? [];
    group.push(row);
    byName.set(key, group);
  }

  const mergeable: { name: string; keep: Row; drop: Row[] }[] = [];
  const review: { name: string; rows: Row[] }[] = [];

  for (const [key, group] of byName) {
    if (group.length < 2) continue;
    const sources = new Set(group.map((r) => r.source));
    if (sources.size > 1) {
      // Cross-source duplicates need a human: same name on two boards may be
      // the same employer twice or two employers that happen to share one.
      review.push({ name: key, rows: group });
    }
    const bySource = new Map<string, Row[]>();
    for (const r of group) {
      const g = bySource.get(r.source) ?? [];
      g.push(r);
      bySource.set(r.source, g);
    }
    for (const rows of bySource.values()) {
      if (rows.length < 2) continue;
      const sorted = [...rows].sort((a, b) => (better(a, b) ? -1 : better(b, a) ? 1 : 0));
      const keep = sorted[0];
      if (keep) mergeable.push({ name: key, keep, drop: sorted.slice(1) });
    }
  }

  console.log(`${companies.length} companies`);
  console.log(`\n== MERGE (same name + same source): ${mergeable.length} groups ==`);
  let removed = 0;
  for (const { name, keep, drop } of mergeable) {
    console.log(`"${name}" — keep ${keep.source}:${keep.handle}${keep.verifiedAt ? ' (verified)' : ''} (${keep.postings} postings)`);
    for (const d of drop) {
      console.log(`    drop ${d.source}:${d.handle} (${d.postings} postings, ${d.leads} leads)`);
      if (APPLY) {
        await mergeGroup(keep, [d]);
        removed++;
      }
    }
  }

  console.log(`\n== REVIEW (same name, different sources): ${review.length} groups ==`);
  for (const { name, rows } of review) {
    console.log(`"${name}"`);
    for (const r of rows) {
      console.log(`    ${r.source}:${r.handle} (${r.postings} postings${r.verifiedAt ? ', verified' : ''})`);
    }
  }

  console.log(
    APPLY
      ? `\nRemoved ${removed} duplicate rows.`
      : '\nDry run — pass --apply to delete the losers.',
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
