import { prisma } from '../lib/db.js';
import { fromCatalog } from '../discovery/catalog.js';
import { screen, type IntakeRules } from '../discovery/screening.js';
import { isStale, MAX_POSTING_AGE_DAYS } from '../discovery/jobFilters.js';
import { jobMatchesPlan } from '../discovery/searchQueries.js';
import { entryLevelVerdict, isEntryLevelTitle } from '../discovery/hardRules.js';

async function diagnoseRejections() {
  console.log('=== Rejection Diagnosis ===\n');

  // Get the profile
  const profiles = await prisma.profile.findMany({ take: 1 });
  if (profiles.length === 0) {
    console.log('No profiles found!');
    await prisma.$disconnect();
    return;
  }

  const profile = profiles[0];

  // Build intake rules (same as findJobs would use)
  const target = profile?.discoveryCountry ? await import('@ja/shared').then(m => m.countryByCode(profile.discoveryCountry!)) : undefined;
  const rules: IntakeRules = {
    country: target,
    openToIndia: !target && (profile?.discoveryOpenToIndia ?? true),
    roleTitles: ['Backend Engineer', 'Frontend Engineer', 'Full Stack Engineer', 'Software Engineer', 'Software Development Engineer', 'Member of Technical Staff'],
    targetSkills: [],
    candidateYears: null,
  };

  console.log('Role plan:');
  console.log(`  Role titles: ${rules.roleTitles.join(', ')}\n`);

  // Get sample postings
  const samplePostings = await prisma.catalogPosting.findMany({
    where: { availability: 'open' },
    include: { company: { select: { id: true, name: true, source: true, handle: true } } },
    take: 200,
  });

  const now = new Date();
  const tooOldSamples: any[] = [];
  const offPlanSamples: any[] = [];
  const tooJuniorSamples: any[] = [];
  const otherRejections: any[] = [];

  console.log(`Analyzing ${samplePostings.length} catalog postings...\n`);

  for (const posting of samplePostings) {
    const company = posting.company;
    if (!company) continue;

    const job = fromCatalog(posting, company);
    const rejection = screen(job, rules);

    if (rejection === 'tooOld' && tooOldSamples.length < 30) {
      const daysSincePosted = job.postedAt ? Math.floor((now.getTime() - job.postedAt.getTime()) / (24 * 60 * 60 * 1000)) : null;
      tooOldSamples.push({
        title: job.title,
        company: company.name,
        source: company.source,
        sourcePostingId: posting.sourcePostingId,
        rawPostedAt: job.postedAt?.toISOString(),
        sourceUpdatedAt: job.sourceUpdatedAt?.toISOString(),
        lastPublishedAt: job.lastPublishedAt?.toISOString(),
        firstSeenAt: posting.firstSeenAt.toISOString(),
        lastSeenAt: posting.lastSeenAt.toISOString(),
        daysSincePosted,
        url: job.url,
        isStale: isStale(job.postedAt, now),
        maxAgeDays: MAX_POSTING_AGE_DAYS,
      });
    }

    if (rejection === 'offPlan' && offPlanSamples.length < 30) {
      offPlanSamples.push({
        title: job.title,
        company: company.name,
        source: company.source,
        url: job.url,
        location: job.location,
        remote: job.remote,
      });
    }

    if (rejection === 'tooJunior' && tooJuniorSamples.length < 20) {
      tooJuniorSamples.push({
        title: job.title,
        company: company.name,
        source: company.source,
        url: job.url,
        location: job.location,
        isEntryLevel: isEntryLevelTitle(job.title),
        entryLevelVerdict: entryLevelVerdict(job.title, job.descriptionText),
      });
    }

    if (rejection && rejection !== 'tooOld' && rejection !== 'offPlan' && rejection !== 'tooJunior' && otherRejections.length < 10) {
      otherRejections.push({
        title: job.title,
        company: company.name,
        rejection,
        url: job.url,
      });
    }

    if (tooOldSamples.length >= 30 && offPlanSamples.length >= 30 && tooJuniorSamples.length >= 20 && otherRejections.length >= 10) {
      break;
    }
  }

  // Report tooOld samples
  console.log('=== tooOld Samples (30) ===\n');
  console.log('Title | Company | Days Since Posted | Posted Date | Source Date Info');
  console.log('------|---------|------------------|-------------|------------------');
  for (const sample of tooOldSamples) {
    const dateInfo = [
      sample.sourceUpdatedAt ? `updated: ${sample.sourceUpdatedAt.split('T')[0]}` : null,
      sample.lastPublishedAt ? `published: ${sample.lastPublishedAt.split('T')[0]}` : null,
    ].filter(Boolean).join(', ') || 'none';

    console.log(`${sample.title.substring(0, 40)} | ${sample.company.substring(0, 15)} | ${sample.daysSincePosted ?? 'null'} | ${sample.rawPostedAt?.split('T')[0] ?? 'null'} | ${dateInfo}`);
  }

  // Check for missing dates
  const missingPostedAt = tooOldSamples.filter(s => !s.rawPostedAt);
  console.log(`\nMissing postedAt: ${missingPostedAt.length}/${tooOldSamples.length}`);
  if (missingPostedAt.length > 0) {
    console.log('Samples with missing postedAt:');
    for (const sample of missingPostedAt.slice(0, 5)) {
      console.log(`  ${sample.title} at ${sample.company}`);
    }
  }

  // Check for very old dates (possible parsing errors)
  const veryOld = tooOldSamples.filter(s => s.daysSincePosted && s.daysSincePosted > 365);
  console.log(`\nVery old (>1 year): ${veryOld.length}/${tooOldSamples.length}`);
  if (veryOld.length > 0) {
    console.log('Samples with very old dates:');
    for (const sample of veryOld.slice(0, 5)) {
      console.log(`  ${sample.title} at ${sample.company} - ${sample.daysSincePosted} days ago (${sample.rawPostedAt?.split('T')[0]})`);
    }
  }

  // Report offPlan samples
  console.log('\n=== offPlan Samples (30) ===\n');
  console.log('Title | Company | Location | Remote');
  console.log('------|---------|----------|--------');
  for (const sample of offPlanSamples) {
    console.log(`${sample.title.substring(0, 50)} | ${sample.company.substring(0, 15)} | ${sample.location?.substring(0, 20) ?? 'N/A'} | ${sample.remote}`);
  }

  // Check if any rejected titles actually match role plan
  console.log('\nChecking if offPlan titles contain role plan keywords...\n');
  const roleKeywords = rules.roleTitles.flatMap(t => t.toLowerCase().split(/[\s-]+/));
  const matchingOffPlan = offPlanSamples.filter(s =>
    roleKeywords.some(k => s.title.toLowerCase().includes(k))
  );
  console.log(`offPlan titles containing role keywords: ${matchingOffPlan.length}/${offPlanSamples.length}`);
  if (matchingOffPlan.length > 0) {
    console.log('Examples:');
    for (const sample of matchingOffPlan.slice(0, 5)) {
      console.log(`  ${sample.title} at ${sample.company}`);
    }
  }

  // Report tooJunior samples
  console.log('\n=== tooJunior Samples (20) ===\n');
  console.log('Title | Company | isEntryLevel | entryLevelVerdict');
  console.log('------|---------|--------------|------------------');
  for (const sample of tooJuniorSamples) {
    console.log(`${sample.title.substring(0, 50)} | ${sample.company.substring(0, 15)} | ${sample.isEntryLevel} | ${sample.entryLevelVerdict}`);
  }

  // Report other rejections
  if (otherRejections.length > 0) {
    console.log('\n=== Other Rejections ===\n');
    for (const sample of otherRejections) {
      console.log(`${sample.rejection}: ${sample.title} at ${sample.company}`);
    }
  }

  // Code location information
  console.log('\n=== Rejection Code Locations ===\n');
  console.log('tooOld: jobFilters.ts - isStale() function');
  console.log('  - Checks if postedAt > MAX_POSTING_AGE_DAYS (90 days)');
  console.log('  - Returns false for missing/null postedAt (keeps undated postings)');
  console.log('');
  console.log('offPlan: screening.ts - screen() function');
  console.log('  - Checks title against role plan using jobMatchesPlan()');
  console.log('  - searchQueries.ts - jobMatchesPlan() implementation');
  console.log('');
  console.log('tooJunior: hardRules.ts - entryLevelVerdict() function');
  console.log('  - Checks for intern, new grad, campus, etc.');
  console.log('  - isEntryLevelTitle() - title pattern matching');

  await prisma.$disconnect();
}

diagnoseRejections().catch(console.error);
