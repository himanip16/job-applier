import { prisma } from '../lib/db.js';

async function checkFreshPostings() {
  console.log('=== Checking Fresh Catalog Postings ===\n');

  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

  const freshPostings = await prisma.catalogPosting.findMany({
    where: {
      postedAt: { gte: ninetyDaysAgo },
      availability: { not: 'closed' },
    },
    include: { company: true },
    orderBy: { postedAt: 'desc' },
    take: 30,
  });

  console.log(`Found ${freshPostings.length} fresh postings (posted in last 90 days)\n`);

  // Group by company
  const byCompany = new Map<string, typeof freshPostings>();
  for (const posting of freshPostings) {
    const name = posting.company.name;
    if (!byCompany.has(name)) {
      byCompany.set(name, []);
    }
    byCompany.get(name)!.push(posting);
  }

  console.log('By company:\n');
  for (const [company, postings] of byCompany) {
    console.log(`${company}: ${postings.length} postings`);
  }

  console.log('\nSample titles:\n');
  for (const posting of freshPostings.slice(0, 20)) {
    console.log(`  ${posting.title} at ${posting.company.name} (${posting.postedAt?.toISOString().split('T')[0]})`);
  }

  await prisma.$disconnect();
}

checkFreshPostings().catch(console.error);
