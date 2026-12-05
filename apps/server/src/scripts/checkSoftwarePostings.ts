import { prisma } from '../lib/db.js';
import { wrongDomain } from '../discovery/leadCleanup.js';

async function checkSoftwarePostings() {
  console.log('=== Checking Software Engineering Postings ===\n');

  const allPostings = await prisma.catalogPosting.findMany({
    where: {
      availability: { not: 'closed' },
    },
    include: { company: true },
    orderBy: { lastSeenAt: 'desc' },
    take: 100,
  });

  // Filter for software roles (not wrong domain)
  const softwarePostings = allPostings.filter(p => !wrongDomain(p.title));

  console.log(`Found ${softwarePostings.length} software postings out of ${allPostings.length} total\n`);

  // Group by company
  const byCompany = new Map<string, typeof softwarePostings>();
  for (const posting of softwarePostings) {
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
  for (const posting of softwarePostings.slice(0, 30)) {
    const posted = posting.postedAt ? posting.postedAt.toISOString().split('T')[0] : 'no date';
    console.log(`  ${posting.title} at ${posting.company.name} (${posted})`);
  }

  await prisma.$disconnect();
}

checkSoftwarePostings().catch(console.error);
