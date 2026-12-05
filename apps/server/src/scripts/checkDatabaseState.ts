import { prisma } from '../lib/db.js';

async function checkDatabaseState() {
  console.log('=== Database State ===\n');

  const profileCount = await prisma.profile.count();
  console.log(`Profiles: ${profileCount}`);

  const companyCount = await prisma.company.count();
  console.log(`Companies: ${companyCount}`);

  const enabledCompanyCount = await prisma.company.count({ where: { enabled: true } });
  console.log(`Enabled Companies: ${enabledCompanyCount}`);

  const jobLeadCount = await prisma.jobLead.count();
  console.log(`Job Leads: ${jobLeadCount}`);

  const newJobLeadCount = await prisma.jobLead.count({ where: { status: 'NEW' } });
  console.log(`New Job Leads: ${newJobLeadCount}`);

  const catalogPostingCount = await prisma.catalogPosting.count();
  console.log(`Catalog Postings: ${catalogPostingCount}`);

  // Get recent job leads
  const recentLeads = await prisma.jobLead.findMany({
    orderBy: { discoveredAt: 'desc' },
    take: 5,
    select: {
      title: true,
      companyName: true,
      status: true,
      score: true,
      discoveredAt: true,
    },
  });

  console.log('\n=== Recent Job Leads ===\n');
  if (recentLeads.length === 0) {
    console.log('No job leads found.');
  } else {
    for (const lead of recentLeads) {
      console.log(`${lead.title} at ${lead.companyName}`);
      console.log(`  Status: ${lead.status}, Score: ${lead.score.toFixed(1)}`);
      console.log(`  Discovered: ${lead.discoveredAt.toISOString()}\n`);
    }
  }

  // Get companies with verified status
  const verifiedCompanies = await prisma.company.count({ where: { verifiedAt: { not: null } } });
  console.log(`Verified Companies: ${verifiedCompanies}`);

  // Get companies with recent crawls
  const recentCrawls = await prisma.company.findMany({
    where: { lastCrawledAt: { not: null } },
    orderBy: { lastCrawledAt: 'desc' },
    take: 5,
    select: {
      name: true,
      source: true,
      lastCrawledAt: true,
      lastCrawlNote: true,
    },
  });

  console.log('\n=== Recently Crawled Companies ===\n');
  if (recentCrawls.length === 0) {
    console.log('No companies have been crawled recently.');
  } else {
    for (const company of recentCrawls) {
      console.log(`${company.name} (${company.source})`);
      console.log(`  Last crawled: ${company.lastCrawledAt?.toISOString()}`);
      if (company.lastCrawlNote) {
        console.log(`  Note: ${company.lastCrawlNote}`);
      }
      console.log('');
    }
  }

  await prisma.$disconnect();
}

checkDatabaseState().catch(console.error);
