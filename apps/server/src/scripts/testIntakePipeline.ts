import { prisma } from '../lib/db.js';
import { fromCatalog } from '../discovery/catalog.js';
import { screen, type IntakeRules } from '../discovery/screening.js';

async function testIntake() {
  console.log('=== Testing Intake Pipeline ===\n');

  // Get the profile
  const profiles = await prisma.profile.findMany({ take: 1 });
  if (profiles.length === 0) {
    console.log('No profiles found!');
    await prisma.$disconnect();
    return;
  }

  const profile = profiles[0]!;
  console.log(`Profile: ${profile.email}`);
  console.log(`Discovery country: ${profile.discoveryCountry || 'any'}`);
  console.log(`Open to India: ${profile.discoveryOpenToIndia}\n`);

  // Build intake rules
  const target = profile.discoveryCountry ? await import('@ja/shared').then(m => m.countryByCode(profile.discoveryCountry!)) : undefined;
  const rules: IntakeRules = {
    country: target,
    openToIndia: !target && profile.discoveryOpenToIndia,
    roleTitles: ['Backend Engineer', 'Frontend Engineer', 'Full Stack Engineer', 'Software Engineer', 'Software Development Engineer', 'Member of Technical Staff'],
    targetSkills: [],
    candidateYears: null,
  };

  console.log('Intake rules:');
  console.log(`  Country: ${target?.name || 'any'}`);
  console.log(`  Open to India: ${rules.openToIndia}`);
  console.log(`  Role titles: ${rules.roleTitles?.join(', ') || 'none'}\n`);

  // Get some sample catalog postings
  const samplePostings = await prisma.catalogPosting.findMany({
    where: { availability: 'open' },
    include: { company: { select: { id: true, name: true, source: true, handle: true } } },
    take: 50,
  });

  console.log(`Testing ${samplePostings.length} sample catalog postings...\n`);

  const rejectionCounts: Record<string, number> = {};
  let passedScreening = 0;
  const now = new Date();

  console.log('Sample rejections (first 5 of each type):\n');

  for (const posting of samplePostings) {
    const company = posting.company;
    if (!company) continue; // Skip if company relation is missing

    const job = fromCatalog(posting, company);
    const companyName = company.name;

    // Check postedAt for tooOld analysis
    const daysSincePosted = job.postedAt ? Math.floor((now.getTime() - job.postedAt.getTime()) / (24 * 60 * 60 * 1000)) : null;

    // Test screening
    const rejection = screen(job, rules);
    if (rejection) {
      rejectionCounts[rejection] = (rejectionCounts[rejection] || 0) + 1;
      const tooOldCount = rejectionCounts['tooOld'] ?? 0;
      const offPlanCount = rejectionCounts['offPlan'] ?? 0;
      const tooJuniorCount = rejectionCounts['tooJunior'] ?? 0;

      if (rejection === 'tooOld' && daysSincePosted !== null && tooOldCount <= 5) {
        console.log(`  tooOld: ${job.title} at ${companyName} - posted ${daysSincePosted} days ago (${job.postedAt?.toISOString().split('T')[0]})`);
      }
      if (rejection === 'offPlan' && offPlanCount <= 5) {
        console.log(`  offPlan: ${job.title} at ${companyName}`);
      }
      if (rejection === 'tooJunior' && tooJuniorCount <= 5) {
        console.log(`  tooJunior: ${job.title} at ${companyName}`);
      }
      continue;
    }

    passedScreening++;
  }

  console.log('\n=== Results ===\n');
  console.log(`Total postings tested: ${samplePostings.length}`);
  console.log(`Passed screening: ${passedScreening} (${(passedScreening / samplePostings.length * 100).toFixed(1)}%)\n`);

  console.log('Rejection counts:');
  for (const [reason, count] of Object.entries(rejectionCounts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${reason}: ${count} (${(count / samplePostings.length * 100).toFixed(1)}%)`);
  }

  // Check existing leads
  const existingLeads = await prisma.jobLead.count({ where: { profileId: profile.id, status: 'NEW' } });
  console.log(`\nExisting NEW leads in queue: ${existingLeads}`);
  console.log(`Capacity for new leads: ${Math.max(0, 100 - existingLeads)}`);

  await prisma.$disconnect();
}

testIntake().catch(console.error);
