import { prisma } from '../lib/db.js';

async function checkCompanyHandles() {
  const companies = await prisma.company.findMany({
    where: {
      OR: [
        { name: { contains: 'Tower', mode: 'insensitive' } },
        { name: { contains: 'Wise', mode: 'insensitive' } },
      ]
    },
    select: { id: true, name: true, source: true, handle: true }
  });

  console.log('Found companies:');
  for (const c of companies) {
    console.log(`  ${c.name} | source: ${c.source} | handle: ${c.handle}`);
  }

  if (companies.length === 0) {
    console.log('\nNo matching companies found. Checking for any greenhouse companies...');
    const greenhouse = await prisma.company.findMany({
      where: { source: 'greenhouse' },
      select: { name: true, handle: true },
      take: 10
    });
    for (const c of greenhouse) {
      console.log(`  ${c.name} | handle: ${c.handle}`);
    }
  }

  await prisma.$disconnect();
}

checkCompanyHandles().catch(console.error);
