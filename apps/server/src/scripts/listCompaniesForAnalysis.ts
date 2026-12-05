import { prisma } from '../lib/db.js';

async function listCompanies() {
  // Get companies grouped by source
  const companies = await prisma.company.findMany({
    where: { enabled: true },
    select: { name: true, source: true, handle: true },
    orderBy: { name: 'asc' }
  });

  const bySource: Record<string, string[]> = {};
  for (const c of companies) {
    if (!bySource[c.source]) bySource[c.source] = [];
    bySource[c.source].push(`${c.name} (${c.handle})`);
  }

  console.log('Companies by source:\n');
  for (const [source, names] of Object.entries(bySource)) {
    console.log(`${source}: ${names.length} companies`);
    for (const name of names.slice(0, 10)) {
      console.log(`  - ${name}`);
    }
    if (names.length > 10) {
      console.log(`  ... and ${names.length - 10} more`);
    }
    console.log('');
  }

  await prisma.$disconnect();
}

listCompanies().catch(console.error);
