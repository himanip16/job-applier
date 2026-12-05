import { prisma } from '../lib/db.js';

async function investigate() {
  console.log('=== Discovery Run Investigation ===\n');

  // 1. Overall company stats
  const totalCompanies = await prisma.company.count({ where: { enabled: true } });
  console.log(`Total enabled companies: ${totalCompanies}`);

  // 2. Recent source snapshots (last 24 hours)
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const recentSnapshots = await prisma.sourceSnapshot.findMany({
    where: { attemptedAt: { gte: oneDayAgo } },
    orderBy: { attemptedAt: 'desc' },
    include: { company: { select: { name: true, source: true, handle: true } } },
  });

  console.log(`\nRecent snapshots (last 24h): ${recentSnapshots.length}`);

  const successful = recentSnapshots.filter(s => s.lastError === null && s.fetchedAt !== null);
  const failed = recentSnapshots.filter(s => s.lastError !== null);
  const noData = recentSnapshots.filter(s => s.fetchedAt === null);

  console.log(`  Successful: ${successful.length}`);
  console.log(`  Failed: ${failed.length}`);
  console.log(`  No data (stuck): ${noData.length}`);

  // 3. Total jobs returned by source adapters
  const totalJobsFetched = successful.reduce((sum, s) => sum + s.fetchedCount, 0);
  console.log(`\nTotal jobs fetched from successful crawls: ${totalJobsFetched}`);

  // 4. Per-company breakdown for the first 102 companies in recent snapshots
  console.log('\n=== Per-Company Breakdown (First 102 recent) ===\n');
  const first102 = recentSnapshots.slice(0, 102);

  for (const snapshot of first102) {
    const duration = snapshot.fetchedAt && snapshot.attemptedAt
      ? `${((snapshot.fetchedAt.getTime() - snapshot.attemptedAt.getTime()) / 1000).toFixed(1)}s`
      : 'N/A';

    console.log(`${snapshot.company.name} (${snapshot.company.source}/${snapshot.company.handle})`);
    console.log(`  Jobs fetched: ${snapshot.fetchedCount}`);
    console.log(`  Jobs kept: ${snapshot.keptCount}`);
    console.log(`  Complete: ${snapshot.complete}`);
    console.log(`  Duration: ${duration}`);
    if (snapshot.lastError) {
      console.log(`  Error: ${snapshot.lastError.substring(0, 200)}`);
    }
    if (snapshot.warnings.length > 0) {
      console.log(`  Warnings: ${snapshot.warnings.join('; ')}`);
    }
    console.log('');
  }

  // 5. Check job leads - when were the last ones created?
  const recentLeads = await prisma.jobLead.findMany({
    where: { discoveredAt: { gte: oneDayAgo } },
    orderBy: { discoveredAt: 'desc' },
    take: 10,
  });

  console.log(`\nRecent job leads created (last 24h): ${recentLeads.length}`);
  if (recentLeads.length > 0) {
    console.log('Last 10 leads:');
    for (const lead of recentLeads) {
      console.log(`  ${lead.title} at ${lead.companyName} - ${lead.discoveredAt.toISOString()}`);
    }
  }

  // 6. Check catalog postings - when were the last ones created/updated?
  const recentPostings = await prisma.catalogPosting.findMany({
    where: { lastSeenAt: { gte: oneDayAgo } },
    orderBy: { lastSeenAt: 'desc' },
    take: 10,
    include: { company: { select: { name: true } } },
  });

  console.log(`\nRecent catalog postings updated (last 24h): ${recentPostings.length}`);
  if (recentPostings.length > 0) {
    console.log('Last 10 postings:');
    for (const posting of recentPostings) {
      console.log(`  ${posting.title} at ${posting.company.name} - ${posting.lastSeenAt.toISOString()} - availability: ${posting.availability}`);
    }
  }

  // 7. Check for postings with needsVerification flag
  const needsVerification = await prisma.catalogPosting.count({
    where: { needsVerification: true, availability: { not: 'closed' } },
  });
  console.log(`\nPostings marked as needsVerification: ${needsVerification}`);

  // 8. Check rejection patterns from job leads
  const rejectedLeads = await prisma.jobLead.findMany({
    where: { status: 'REJECTED', decidedAt: { gte: oneDayAgo } },
    select: { rejectCategory: true },
  });

  const rejectionCounts: Record<string, number> = {};
  for (const lead of rejectedLeads) {
    const category = lead.rejectCategory || 'unspecified';
    rejectionCounts[category] = (rejectionCounts[category] || 0) + 1;
  }

  console.log('\nRejection counts by category (last 24h):');
  for (const [category, count] of Object.entries(rejectionCounts)) {
    console.log(`  ${category}: ${count}`);
  }

  // 9. Check if there are any profiles
  const profiles = await prisma.profile.findMany({
    select: { id: true, email: true, discoveryCountry: true, discoveryOpenToIndia: true },
  });
  console.log(`\nTotal profiles: ${profiles.length}`);
  for (const profile of profiles) {
    console.log(`  ${profile.email} - country: ${profile.discoveryCountry || 'any'}, openToIndia: ${profile.discoveryOpenToIndia}`);
  }

  // 10. Check most recent leads overall (not just last 24h)
  const allRecentLeads = await prisma.jobLead.findMany({
    orderBy: { discoveredAt: 'desc' },
    take: 20,
    select: { id: true, title: true, companyName: true, status: true, discoveredAt: true, score: true },
  });

  console.log('\nMost recent 20 leads (all time):');
  if (allRecentLeads.length === 0) {
    console.log('  NO LEADS FOUND IN DATABASE');
  } else {
    for (const lead of allRecentLeads) {
      console.log(`  ${lead.title} at ${lead.companyName} - ${lead.status} - score: ${lead.score} - ${lead.discoveredAt.toISOString()}`);
    }
  }

  // 11. Check catalog postings to see if they exist
  const totalCatalogPostings = await prisma.catalogPosting.count();
  const openCatalogPostings = await prisma.catalogPosting.count({ where: { availability: 'open' } });
  console.log(`\nTotal catalog postings: ${totalCatalogPostings}`);
  console.log(`Open catalog postings: ${openCatalogPostings}`);

  await prisma.$disconnect();
}

investigate().catch(console.error);
