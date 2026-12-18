import { prisma } from '../lib/db.js';

const readable = (source: string, handle: string) => source !== 'careers-page' || /^https?:\/\//i.test(handle);

async function main() {
  const rows = await prisma.company.findMany({
    where: { enabled: true },
    select: { id: true, name: true, source: true, handle: true, officialDomain: true, _count: { select: { postings: true, leads: true } } },
    orderBy: { name: 'asc' },
  });
  const bad = rows.filter((r) => !readable(r.source, r.handle));
  const good = rows.filter((r) => readable(r.source, r.handle));
  const goodByDomain = new Map<string, (typeof rows)[number]>();
  for (const r of good) if (r.officialDomain) goodByDomain.set(r.officialDomain.toLowerCase(), r);
  let withData = 0;
  for (const r of bad) {
    const dup = goodByDomain.get((r.officialDomain ?? r.handle).toLowerCase());
    if (!dup) continue;
    if (r._count.postings || r._count.leads) {
      withData++;
      console.log(`DUP-WITH-DATA\t${r.name}\t${r.id}\tpostings=${r._count.postings}\tleads=${r._count.leads}\tdup=${dup.name}:${dup.source}:${dup.handle}`);
    }
  }
  console.log(`duplicates with data: ${withData}`);
}

main().finally(() => prisma.$disconnect());
