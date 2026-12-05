import { prisma } from '../lib/db.js';
import { buildSearchPlan } from '../discovery/searchQueries.js';
import { screen } from '../discovery/screening.js';
import { jobMatchesPlan } from '../discovery/titleMatch.js';
import { scoreLexically } from '../discovery/scoring.js';
import { loadScoringContext } from '../discovery/scoring.js';

async function analyzeCatalogMatch() {
  console.log('=== Analyzing Catalog Posting Match ===\n');

  const profile = await prisma.profile.findFirst();
  if (!profile) {
    console.log('No profile found!');
    await prisma.$disconnect();
    return;
  }

  console.log(`Profile: ${profile.email}\n`);

  // Build search plan - don't pass country from profile.countryCode as it may be a phone code
  const plan = await buildSearchPlan(profile.id, {
    maxQueries: 6,
    country: profile.discoveryCountry ? undefined : undefined, // Let it use discoveryCountry
    openToIndia: profile.discoveryOpenToIndia,
  });
  console.log('Search Plan:');
  console.log(`  Role Titles: ${plan.roleTitles.join(', ')}`);
  console.log(`  Country: ${plan.country || 'Not set'}`);
  console.log(`  Profile Discovery Country: ${profile.discoveryCountry || 'Not set'}`);
  console.log(`  Open to India: ${profile.discoveryOpenToIndia}\n`);

  // Load scoring context
  const scoring = await loadScoringContext(profile.id);

  // Build intake rules
  const rules = {
    country: plan.country,
    openToIndia: !plan.country && profile.discoveryOpenToIndia,
    roleTitles: plan.roleTitles,
    targetSkills: plan.targetSkills,
    candidateYears: scoring.candidateYears,
  };

  console.log('Intake Rules:');
  console.log(`  Country: ${rules.country || 'Not set'}`);
  console.log(`  Open to India: ${rules.openToIndia}`);
  console.log(`  Role Titles: ${rules.roleTitles?.join(', ') || 'None'}`);
  console.log(`  Target Skills: ${rules.targetSkills?.join(', ') || 'None'}`);
  console.log(`  Candidate Years: ${rules.candidateYears}\n`);

  // Sample catalog postings
  const postings = await prisma.catalogPosting.findMany({
    take: 20,
    include: { company: true },
    orderBy: { lastSeenAt: 'desc' },
  });

  console.log(`\n=== Analyzing ${postings.length} Recent Catalog Postings ===\n`);

  let passed = 0;
  let failedByReason: Record<string, number> = {};

  for (const posting of postings) {
    const job = {
      catalogId: posting.id,
      url: posting.url,
      applyUrl: posting.applyUrl,
      ats: posting.company.source,
      companyName: posting.company.name,
      title: posting.title,
      location: posting.location || undefined,
      remote: posting.workMode as any,
      descriptionText: posting.descriptionText,
      postedAt: posting.postedAt,
    };

    const rejection = screen(job, rules);
    if (rejection) {
      failedByReason[rejection] = (failedByReason[rejection] || 0) + 1;
      console.log(`❌ ${job.title} at ${job.companyName}`);
      console.log(`   Rejection: ${rejection}`);
      console.log(`   Location: ${job.location || 'Not specified'}`);
      console.log(`   Remote: ${job.remote}`);
      console.log('');
    } else {
      passed++;
      const score = scoreLexically(job, scoring);
      console.log(`✓ ${job.title} at ${job.companyName}`);
      console.log(`   Score: ${score.score.toFixed(1)}`);
      console.log(`   Location: ${job.location || 'Not specified'}`);
      console.log(`   Remote: ${job.remote}`);
      console.log('');
    }
  }

  console.log('\n=== Summary ===\n');
  console.log(`Passed screening: ${passed}/${postings.length}`);
  console.log('Failed by reason:');
  for (const [reason, count] of Object.entries(failedByReason)) {
    console.log(`  ${reason}: ${count}`);
  }

  await prisma.$disconnect();
}

analyzeCatalogMatch().catch(console.error);
