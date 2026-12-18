import { prisma } from '../lib/db.js';

const readable = (source: string, handle: string) => source !== 'careers-page' || /^https?:\/\//i.test(handle);

async function main() {
  const rows = await prisma.company.findMany({
    where: { enabled: true },
    select: { id: true, name: true, source: true, handle: true, officialDomain: true },
    orderBy: { name: 'asc' },
  });
  const bad = rows.filter((r) => !readable(r.source, r.handle));
  console.log(`enabled: ${rows.length}, unreadable: ${bad.length}`);
  for (const r of bad) console.log(`${r.name}\t${r.officialDomain ?? ''}\t${r.source}\t${r.handle}\t${r.id}`);
}

main().finally(() => prisma.$disconnect());
