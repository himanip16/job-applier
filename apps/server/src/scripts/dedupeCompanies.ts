/**
 * Merge duplicate companies that share the same normalized name.
 *
 * The companies table is unique on (source, handle), but the same employer
 * ends up listed once per board slug variant or per source ("Abnormal AI" on
 * greenhouse twice, "Adobe" on careers-page and workday). Each duplicate row
 * is crawled separately and counts separately on the watch list.
 *
 * For every name group this picks one survivor - the row with the most catalog
 * postings, then the most recent successful crawl, then a verified row - and
 * deletes the rest. Deleting a company cascades its postings and snapshots;
 * job leads keep their rows with companyId/postingId set to null.
 *
 *   tsx src/scripts/dedupeCompanies.ts          # print the plan only
 *   tsx src/scripts/dedupeCompanies.ts --apply  # delete the losers
 */
import { prisma } from '../lib/db.js';

const APPLY = process.argv.includes('--apply');

const nameKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ');

function rank(c: {
  id: string;
  postings: number;
  lastSuccessAt: Date | null;
  verifiedAt: Date | null;
  lastCrawledAt: Date | null;
}) {
  return [
    c.postings,
    c.lastSuccessAt?.getTime() ?? 0,
    c.verifiedAt ? 1 : 0,
    c.lastCrawledAt?.getTime() ?? 0,
  ] as const;
}

function better(a: ReturnType<typeof rank>, b: ReturnType<typeof rank>) {
  for (let i = 0; i < a.length; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av > bv;
  }
  return false;
}

async function main() {
  const companies = await prisma.company.findMany({
    include: { _count: { select: { postings: true, leads: true } } },
    orderBy: { name: 'asc' },
  });

  const groups = new Map<string, typeof companies>();
  for (const c of companies) {
    const key = nameKey(c.name);
    const group = groups.get(key) ?? [];
    group.push(c);
    groups.set(key, group);
  }

  const dupes = [...groups.entries()].filter(([, g]) => g.length > 1);
  console.log(`${companies.length} companies, ${dupes.length} duplicate name groups\n`);

  let removed = 0;
  for (const [key, group] of dupes) {
    const scored = group.map((c) => ({
      c,
      r: rank({
        id: c.id,
        postings: c._count.postings,
        lastSuccessAt: c.lastSuccessAt,
        verifiedAt: c.verifiedAt,
        lastCrawledAt: c.lastCrawledAt,
      }),
    }));
    scored.sort((a, b) => (better(a.r, b.r) ? -1 : better(b.r, a.r) ? 1 : a.c.id.localeCompare(b.c.id)));
    const keep = scored[0];
    const drop = scored.slice(1);
    if (!keep) continue;

    console.log(`"${key}" — keep ${keep.c.source}:${keep.c.handle} (${keep.c._count.postings} postings)`);
    for (const d of drop) {
      console.log(`    drop ${d.c.source}:${d.c.handle} (${d.c._count.postings} postings, ${d.c._count.leads} leads)`);
      if (APPLY) {
        await prisma.company.delete({ where: { id: d.c.id } });
        removed++;
      }
    }
  }

  console.log(APPLY ? `\nRemoved ${removed} duplicate rows.` : '\nDry run — pass --apply to delete the losers.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
