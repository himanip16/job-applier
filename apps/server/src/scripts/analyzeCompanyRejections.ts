import { prisma } from '../lib/db.js';
import { collectSource } from '../discovery/catalog.js';
import { screen, type IntakeRules, type Rejection } from '../discovery/screening.js';
import { scoreLexically, type LexicalScore } from '../discovery/scoring.js';
import { loadScoringContext } from '../discovery/scoring.js';
import { openIntake, emptyTally, admitRanked, type IntakeTally } from '../discovery/leadIntake.js';
import { candidateConstraints } from '../discovery/hardRules.js';
import { isStale, requiredExperience } from '../discovery/jobFilters.js';
import { wrongDomain, isJuniorRole, openToIndia } from '../discovery/leadCleanup.js';
import { jobMatchesPlan } from '../discovery/titleMatch.js';
import { countryByCode, locatedIn } from '@ja/shared';

const TARGET_COMPANIES = [
  { name: 'Coinbase', source: 'greenhouse', handle: 'coinbase' },
  { name: 'Anthropic', source: 'greenhouse', handle: 'anthropic' },
  { name: 'Agoda', source: 'greenhouse', handle: 'agoda' },
  { name: 'AlphaGrep Securities', source: 'greenhouse', handle: 'alphagrep' },
  { name: 'CRED', source: 'lever', handle: 'cred' },
  { name: 'Meesho', source: 'lever', handle: 'meesho' },
  { name: 'OpenAI', source: 'ashby', handle: 'openai' },
  { name: 'Sarvam AI', source: 'ashby', handle: 'sarvam' },
  { name: 'Canva', source: 'smartrecruiters', handle: 'canva' },
  { name: 'Freshworks', source: 'smartrecruiters', handle: 'freshworks' },
  { name: 'Flipkart', source: 'careers-page', handle: 'https://www.flipkart.com/careers' },
  { name: 'Jupiter Money', source: 'careers-page', handle: 'https://jupiter.money/careers' },
];

const EXAMPLES_PER_REASON = 10;
const MAX_LOW_SCORE_DETAILS = 10;
const MAX_LOCATION_DETAILS = 10;

/**
 * Screening function that skips age rejection.
 * Age is handled as a score penalty instead of a hard rejection.
 */
function screenWithoutAge(job: any, rules: IntakeRules): Exclude<Rejection, 'tooOld' | 'alreadySeen'> | null {
  // Sales engineers, recruiters, Workday configurators: not this job, whatever the keywords say.
  if (wrongDomain(job.title)) return 'wrongDomain';
  if (rules.candidateYears != null && (requiredExperience(job.descriptionText)?.min ?? 0) > rules.candidateYears + 1) return 'tooSenior';
  // Internships and graduate schemes: years past them.
  if (isJuniorRole(job.title)) return 'tooJunior';
  if (rules.roleTitles && !jobMatchesPlan(job, rules.roleTitles, rules.targetSkills)) return 'offPlan';
  // A board lists every office. You asked for one country.
  if (rules.country && !locatedIn(job.location, job.remote === 'remote', rules.country)) return 'otherCountry';
  if (!rules.country && rules.openToIndia && !openToIndia(job.location, job.remote, job.descriptionText)) return 'otherCountry';
  return null;
}

// Track jobs for detailed reporting
interface JobDetail {
  title: string;
  score: number;
  location: string | null;
  status: 'new' | 'saved' | 'already_seen' | 'queue_full' | 'dropped';
  dropReason?: Rejection;
  scoreBreakdown?: LexicalScore;
}

async function analyzeCompanyRejections() {
  console.log('=== Company Rejection Analysis ===\n');

  // Get the profile
  const profiles = await prisma.profile.findMany({ take: 1, include: { facts: true } });
  if (profiles.length === 0) {
    console.log('No profiles found!');
    await prisma.$disconnect();
    return;
  }

  const profile = profiles[0]!;

  // Use candidateConstraints to get years of experience from resume
  const constraints = candidateConstraints(profile);
  const candidateYears = constraints.candidateYears;

  // Build intake rules (same as findJobs would use)
  const target = profile.discoveryCountry ? countryByCode(profile.discoveryCountry) : undefined;
  const rules: IntakeRules = {
    country: target,
    openToIndia: !target && (profile.discoveryOpenToIndia ?? true),
    roleTitles: ['Backend Engineer', 'Frontend Engineer', 'Full Stack Engineer', 'Software Engineer', 'Software Development Engineer', 'Member of Technical Staff'],
    targetSkills: [],
    candidateYears: candidateYears,
  };

  console.log('Profile:');
  console.log(`  Country: ${target?.name ?? 'Any (open to India)'}`);
  console.log(`  Years of experience: ${candidateYears ?? 'Not specified (parsed from resume)'}`);
  console.log(`  Role titles: ${rules.roleTitles!.join(', ')}\n`);

  // Load scoring context
  const scoring = await loadScoringContext(profile.id);

  // Open intake to get known postings
  const intake = await openIntake(profile.id, rules, scoring);

  // Track all job details across companies
  const allJobDetails: Map<string, JobDetail[]> = new Map();
  const lowScoreJobs: JobDetail[] = [];
  const openaiLocationSamples: JobDetail[] = [];

  // Analyze each target company
  for (const targetCompany of TARGET_COMPANIES) {
    console.log(`=== ${targetCompany.name} ===\n`);

    // Get or register the company
    const company = await prisma.company.findUnique({
      where: { source_handle: { source: targetCompany.source, handle: targetCompany.handle } },
    });

    if (!company) {
      console.log(`Company not found in database. Skipping.\n`);
      continue;
    }

    // Collect postings from the source
    console.log(`Fetching postings from ${targetCompany.source}...`);
    let jobs;
    try {
      const timeoutMs = targetCompany.source === 'smartrecruiters' ? 60000 : 30000;
      jobs = await Promise.race([
        collectSource(
          { id: company.id, name: company.name, source: company.source, handle: company.handle },
          { queries: rules.roleTitles!, country: target, onWarning: (msg) => console.log(`  Warning: ${msg}`) },
          { force: true }
        ),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Request timed out after ${timeoutMs / 1000}s`)), timeoutMs)
        ),
      ]);
    } catch (err) {
      console.log(`Error fetching postings: ${(err as Error).message}`);
      console.log('Skipping this company.\n');
      continue;
    }

    console.log(`Found ${jobs.length} openings\n`);

    // Print date field information
    console.log(`Date field used:`);
    if (targetCompany.source === 'greenhouse') {
      console.log(`  Greenhouse: first_published (postedAt) - the date the posting first went live`);
      console.log(`  Note: updated_at is also available but not used for age filtering`);
    } else if (targetCompany.source === 'ashby') {
      console.log(`  Ashby: publishedAt (lastPublishedAt) - not used for age filtering in current script`);
      console.log(`  Note: Ashby jobs don't set postedAt, so they never get rejected for age`);
    } else if (targetCompany.source === 'lever') {
      console.log(`  Lever: createdAt (postedAt)`);
    } else if (targetCompany.source === 'smartrecruiters') {
      console.log(`  SmartRecruiters: postedAt`);
    } else if (targetCompany.source === 'careers-page') {
      console.log(`  Careers-page: postedAt (if available)`);
    }
    console.log();

    // Raw count before filtering
    console.log(`Raw count before filtering: ${jobs.length}`);

    // Use admitRanked to apply the same logic as the app
    const tally = emptyTally();
    const batches = [{ company: { id: company.id, name: company.name }, jobs }];
    const result = await admitRanked(intake, batches, tally, true);

    console.log(`After filtering: ${tally.relevant} passed screening`);
    console.log(`Total rejected: ${Object.values(tally.rejected).reduce((sum, count) => sum + count, 0)}/${jobs.length}\n`);

    // Get company rejections
    const companyRejections = result.companyRejections?.get(company.id);

    const labelMap: Record<Rejection, string> = {
      tooOld: 'Too old (>90 days)',
      wrongDomain: 'Wrong domain (not engineering)',
      tooSenior: 'Too senior',
      tooJunior: 'Too junior (internship/new-grad)',
      otherCountry: 'Wrong location/country',
      offPlan: 'Title mismatch (not in role plan)',
      notAJob: 'Not a job (page heading/portal)',
      alreadySeen: 'Already seen',
      scoreBelow40: 'Score below 40',
      queueFull: 'Queue full',
    };

    // Print rejection breakdown from admitRanked
    for (const [reason, count] of Object.entries(tally.rejected)) {
      if (count > 0) {
        console.log(`${labelMap[reason as Rejection]}: ${count}`);
        const examples = tally.examples[reason as Rejection];
        if (examples.length > 0) {
          console.log(`  Examples: ${examples.map(t => `"${t}"`).join(', ')}`);
        }
      }
    }

    // Track job details for this company
    const companyJobDetails: JobDetail[] = [];

    // Process each job to determine final status
    // NOTE: We're using a modified screening that skips age rejection and applies a penalty instead
    for (const job of jobs) {
      // Check screening rules (excluding age)
      const rejection = screenWithoutAge(job, rules);
      if (rejection) {
        companyJobDetails.push({
          title: job.title,
          score: 0,
          location: job.location ?? null,
          status: 'dropped',
          dropReason: rejection,
        });
        continue;
      }

      // Check if already seen
      const known = intake.known.has(job.url) || (job.catalogId && intake.knownPostings.has(job.catalogId));
      if (known) {
        companyJobDetails.push({
          title: job.title,
          score: 0,
          location: job.location ?? null,
          status: 'already_seen',
        });
        continue;
      }

      // Check score with age penalty
      const lexScore = scoreLexically(job, scoring);
      let adjustedScore = lexScore.unreadScore;

      // Apply age penalty if job is stale
      if (isStale(job.postedAt)) {
        const daysOld = Math.floor((Date.now() - (job.postedAt?.getTime() ?? 0)) / (24 * 60 * 60 * 1000));
        const penalty = Math.min(10, Math.floor((daysOld - 90) / 30) * 2); // 2 points penalty per 30 days over 90, max 10
        adjustedScore = Math.max(0, adjustedScore - penalty);
      }

      if (adjustedScore < 40) {
        companyJobDetails.push({
          title: job.title,
          score: adjustedScore,
          location: job.location ?? null,
          status: 'dropped',
          dropReason: 'scoreBelow40',
          scoreBreakdown: lexScore,
        });
        // Track low score jobs for detailed breakdown
        if (lowScoreJobs.length < MAX_LOW_SCORE_DETAILS) {
          lowScoreJobs.push({
            title: job.title,
            score: adjustedScore,
            location: job.location ?? null,
            status: 'dropped',
            dropReason: 'scoreBelow40',
            scoreBreakdown: lexScore,
          });
        }
        continue;
      }

      // Job passed all filters - would be kept
      // Check if it would be saved or queue full
      const waiting = await prisma.jobLead.count({ where: { profileId: profile.id, status: 'NEW' } });
      const capacity = Math.max(0, 100 - waiting);
      const keptCount = result.kept.get(company.id) ?? 0;

      if (keptCount > capacity) {
        companyJobDetails.push({
          title: job.title,
          score: adjustedScore,
          location: job.location ?? null,
          status: 'queue_full',
        });
      } else {
        companyJobDetails.push({
          title: job.title,
          score: adjustedScore,
          location: job.location ?? null,
          status: 'new',
        });

        // Track OpenAI location samples
        if (targetCompany.name === 'OpenAI' && openaiLocationSamples.length < MAX_LOCATION_DETAILS) {
          openaiLocationSamples.push({
            title: job.title,
            score: adjustedScore,
            location: job.location ?? null,
            status: 'new',
          });
        }
      }
    }

    allJobDetails.set(targetCompany.name, companyJobDetails);

    // Print summary of final statuses
    const statusCounts = companyJobDetails.reduce((acc, job) => {
      acc[job.status] = (acc[job.status] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    console.log(`\nFinal status breakdown:`);
    for (const [status, count] of Object.entries(statusCounts)) {
      if (count > 0) {
        console.log(`  ${status}: ${count}`);
      }
    }

    console.log('\n');
  }

  // Print OpenAI location samples
  if (openaiLocationSamples.length > 0) {
    console.log('=== OpenAI Location Samples (10 jobs that passed) ===\n');
    for (const job of openaiLocationSamples) {
      console.log(`- ${job.title}`);
      console.log(`  Location: ${job.location ?? 'Not specified'}`);
      console.log(`  Score: ${job.score}`);
      // Check if location would pass country filter
      const target = profile.discoveryCountry ? countryByCode(profile.discoveryCountry) : undefined;
      if (target) {
        const inCountry = locatedIn(job.location, false, target);
        console.log(`  Would pass country filter (${target.name}): ${inCountry ? 'Yes' : 'No'}`);
      } else if (profile.discoveryOpenToIndia ?? true) {
        console.log(`  Country filter: Open to India (location not checked)`);
      }
      console.log();
    }
  }

  // Print low score breakdowns
  if (lowScoreJobs.length > 0) {
    console.log('=== Score Below 40 - Detailed Breakdown (10 jobs) ===\n');
    for (const job of lowScoreJobs) {
      console.log(`Title: ${job.title}`);
      console.log(`  Score: ${job.score}`);
      console.log(`  Location: ${job.location ?? 'Not specified'}`);
      if (job.scoreBreakdown) {
        console.log(`  Affinity: ${(job.scoreBreakdown.affinity * 100).toFixed(1)}%`);
        console.log(`  Confidence: ${(job.scoreBreakdown.confidence * 100).toFixed(1)}%`);
        console.log(`  Shared terms: ${job.scoreBreakdown.shared.slice(0, 5).join(', ') || 'None'}`);
        console.log(`  Missing terms: ${job.scoreBreakdown.missing.slice(0, 5).join(', ') || 'None'}`);
        console.log(`  Positives: ${job.scoreBreakdown.positives.join(', ') || 'None'}`);
        console.log(`  Negatives: ${job.scoreBreakdown.negatives.join(', ') || 'None'}`);
        if (job.scoreBreakdown.capped) {
          console.log(`  Capped: ${job.scoreBreakdown.capped.reason}`);
        }
      }
      console.log();
    }
  }

  // Print summary of all companies
  console.log('=== Summary Across All Companies ===\n');
  let totalRaw = 0;
  let totalPassed = 0;
  let totalNew = 0;

  for (const [companyName, details] of allJobDetails) {
    const passed = details.filter(j => j.status !== 'dropped').length;
    const newJobs = details.filter(j => j.status === 'new').length;
    totalRaw += details.length;
    totalPassed += passed;
    totalNew += newJobs;
    console.log(`${companyName}:`);
    console.log(`  Raw: ${details.length}`);
    console.log(`  Passed screening: ${passed}`);
    console.log(`  Would be new: ${newJobs}`);
    console.log();
  }

  console.log(`TOTAL:`);
  console.log(`  Raw across all companies: ${totalRaw}`);
  console.log(`  Total passed screening: ${totalPassed}`);
  console.log(`  Total would be new: ${totalNew}`);
  console.log();

  // Debug Indian companies specifically
  console.log('=== Indian Companies Debug ===\n');
  for (const targetCompany of TARGET_COMPANIES.filter(c =>
    ['Flipkart', 'Jupiter Money', 'Freshworks'].includes(c.name)
  )) {
    console.log(`${targetCompany.name}:`);
    const details = allJobDetails.get(targetCompany.name);
    if (details) {
      console.log(`  Raw count: ${details.length}`);
      console.log(`  Passed screening: ${details.filter(j => j.status !== 'dropped').length}`);
      console.log(`  Would be new: ${details.filter(j => j.status === 'new').length}`);
      if (details.length === 0) {
        console.log(`  ISSUE: No jobs fetched - check company handle and source`);
      }
    } else {
      console.log(`  ISSUE: Company not processed - likely missing from database or fetch failed`);
    }
    console.log();
  }

  await prisma.$disconnect();
}

analyzeCompanyRejections().catch(console.error);
