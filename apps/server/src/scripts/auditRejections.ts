import { prisma } from '../lib/db.js';
import { fromCatalog } from '../discovery/catalog.js';
import { screen, type IntakeRules } from '../discovery/screening.js';
import { loadScoringContext, scoreLexically } from '../discovery/scoring.js';
import { buildSearchPlan } from '../discovery/searchQueries.js';
import { isSeniorLevel, isStale, requiredExperience } from '../discovery/jobFilters.js';
import { isJuniorRole, locationPenalty, locationVerdict, openToIndia, wrongDomain } from '../discovery/leadCleanup.js';
import { jobMatchesPlan } from '../discovery/titleMatch.js';
import { countryByCode, locatedIn } from '@ja/shared';

/**
 * Read-only audit of the intake filters over the stored catalog.
 *
 * There is no finished DiscoveryRun with a report in this database, so this
 * reproduces the same funnel against the 13k postings already crawled: which
 * rule fires first, which rule would still fire alone, and what the lexical
 * scores of the survivors look like. Writes nothing.
 */

const EX = 20;
type Rule = 'tooOld' | 'wrongDomain' | 'tooSenior' | 'tooJunior' | 'offPlan' | 'otherCountry';
const RULES: Rule[] = ['tooOld', 'wrongDomain', 'tooSenior', 'tooJunior', 'offPlan', 'otherCountry'];

/** Optional company names, e.g. `auditRejections.ts Okta SentinelOne`. */
const companyFilters = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));

async function main() {
  const profile = await prisma.profile.findFirstOrThrow({ include: { facts: true } });
  const target = countryByCode(profile.discoveryCountry);
  const openToIndiaRule = !target && (profile.discoveryOpenToIndia ?? true);

  const plan = await buildSearchPlan(profile.id, { maxQueries: 6, country: target, openToIndia: openToIndiaRule });
  const scoring = await loadScoringContext(profile.id);
  const years = scoring.candidateYears;

  const rules: IntakeRules = {
    country: target,
    openToIndia: openToIndiaRule,
    roleTitles: plan.roleTitles,
    targetSkills: plan.targetSkills ?? [],
    candidateYears: years,
  };

  console.log('=== Rules in force ===');
  console.log(`  country: ${target?.name ?? '(none)'}  openToIndia: ${rules.openToIndia}`);
  console.log(`  candidateYears: ${years ?? 'unknown'}`);
  console.log(`  roleTitles: ${plan.roleTitles.map((t) => `"${t}"`).join(', ')}`);
  console.log(`  planSource: ${plan.source}`);
  console.log(`  company filter: ${companyFilters.length ? companyFilters.join(', ') : '(all)'}\n`);

  const rows = await prisma.catalogPosting.findMany({
    where: {
      availability: { not: 'closed' },
      ...(companyFilters.length
        ? { company: { OR: companyFilters.map((name) => ({ name: { equals: name, mode: 'insensitive' as const } })) } }
        : {}),
    },
    include: { company: { select: { id: true, name: true, source: true, handle: true } } },
  });

  const first: Record<string, number> = {};
  const firstByCompany = new Map<string, Record<string, number>>();
  const marginal: Record<string, number> = {};
  const examples: Record<string, string[]> = {};
  const scored = { under15: 0, from15to24: 0, from25to39: 0, from40: 0 };
  const lowScore: string[] = [];
  const nearMiss: string[] = [];
  let pass = 0;
  let unknownLocation = 0;
  const combos = new Map<string, number>();
  const locationVerdicts = { yes: 0, unknown: 0, no: 0 };
  const noLocations = new Map<string, number>();
  let noRemote = 0;
  const ageBuckets = { '90-180d': 0, '180-365d': 0, '>365d': 0 };
  let undated = 0;
  const softwareOffPlan: string[] = [];
  const offPlanOnlyJobs: { job: ReturnType<typeof fromCatalog>; where: string }[] = [];
  let softwareOffPlanCount = 0;
  const tooSeniorCause = { title: 0, experience: 0, both: 0 };
  const tooSeniorExpExamples: string[] = [];

  const pushExample = (rule: string, line: string) => {
    const list = (examples[rule] ??= []);
    if (list.length < EX) list.push(line);
  };

  for (const row of rows) {
    const company = row.company;
    if (!company) continue;
    const job = fromCatalog(row, company);
    const where = `${job.title} :: ${company.name} :: ${job.location ?? 'no location'}${job.remote === 'remote' ? ' [remote]' : ''}`;

    // Each rule alone, so overlap is visible instead of hidden by first-match order.
    const fails: Rule[] = [];
    if (isStale(job.postedAt, { lastSeenAt: job.lastSeenAt })) fails.push('tooOld');
    if (wrongDomain(job.title)) fails.push('wrongDomain');
    const ask = requiredExperience(job.descriptionText);
    const seniorTitle = years != null && isSeniorLevel(job.title);
    const seniorAsk = years != null && (ask?.min ?? 0) > years + 2;
    if (seniorTitle || seniorAsk) fails.push('tooSenior');
    if (seniorTitle || seniorAsk) {
      if (seniorTitle && seniorAsk) tooSeniorCause.both++;
      else if (seniorTitle) tooSeniorCause.title++;
      else tooSeniorCause.experience++;
      if (seniorAsk && tooSeniorExpExamples.length < EX) {
        tooSeniorExpExamples.push(`${job.title} :: ${company.name} :: asks ${ask!.min}+ yrs ("${ask!.quote}")`);
      }
    }
    if (isJuniorRole(job.title)) fails.push('tooJunior');
    if (rules.roleTitles && !jobMatchesPlan(job, rules.roleTitles, rules.targetSkills)) fails.push('offPlan');
    if (target ? !locatedIn(job.location, job.remote === 'remote', target) : openToIndiaRule && !openToIndia(job.location, job.remote, job.descriptionText)) fails.push('otherCountry');

    for (const rule of fails) marginal[rule] = (marginal[rule] ?? 0) + 1;

    const verdict = locationVerdict(job.location, job.remote, job.descriptionText ?? '');
    locationVerdicts[verdict]++;
    if (verdict === 'no') {
      if (job.remote === 'remote') noRemote++;
      const key = (job.location ?? '(none)').slice(0, 45);
      noLocations.set(key, (noLocations.get(key) ?? 0) + 1);
    }
    if (job.postedAt) {
      const days = (Date.now() - job.postedAt.getTime()) / 86_400_000;
      if (days > 365) ageBuckets['>365d']++;
      else if (days > 180) ageBuckets['180-365d']++;
      else if (days > 90) ageBuckets['90-180d']++;
    } else {
      undated++;
    }
    if (fails.length === 1 && fails[0] === 'offPlan' && /\b(engineer|developer|sde|swe|programmer|architect)\b/i.test(job.title)) {
      softwareOffPlanCount++;
      offPlanOnlyJobs.push({ job, where });
      if (softwareOffPlan.length < EX) softwareOffPlan.push(where);
    }
    if (fails.length > 1) {
      const key = fails.join('+');
      combos.set(key, (combos.get(key) ?? 0) + 1);
    }
    for (const rule of fails) pushExample(rule, where);

    const rejection = screen(job, rules);
    if (rejection) {
      first[rejection] = (first[rejection] ?? 0) + 1;
      const counts = firstByCompany.get(company.name) ?? {};
      counts[rejection] = (counts[rejection] ?? 0) + 1;
      firstByCompany.set(company.name, counts);
      continue;
    }

    pass++;
    if (job.remote !== 'remote' && !job.location?.trim()) unknownLocation++;

    // Mirrors leadIntake: the lexical score minus the location penalty.
    const score = Math.max(0, scoreLexically(job, scoring).score - locationPenalty(job.location, job.remote, job.descriptionText ?? ''));
    scored[score < 15 ? 'under15' : score < 25 ? 'from15to24' : score < 40 ? 'from25to39' : 'from40']++;
    if (score < 25 && lowScore.length < EX) lowScore.push(`${where} :: score ${score}`);
    if (score >= 25 && score < 40 && nearMiss.length < EX) nearMiss.push(`${where} :: score ${score}`);
  }

  console.log(`=== ${rows.length} open postings: first rejection ===`);
  console.table(first);

  if (companyFilters.length) {
    console.log('\n=== First rejection per filtered company ===');
    console.table(
      [...firstByCompany.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([company, counts]) => ({ company, ...counts })),
    );
  }

  console.log('\n=== tooSenior: title vs stated experience ===');
  console.log(`  title only: ${tooSeniorCause.title}  experience ask only: ${tooSeniorCause.experience}  both: ${tooSeniorCause.both}`);
  for (const line of tooSeniorExpExamples) console.log(`    ${line}`);

  console.log('\n=== Would fail this rule alone (overlapping) ===');
  console.table(marginal);

  console.log('\n=== Most common multi-rule combinations ===');
  console.table([...combos.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10));

  console.log('\n=== Location verdicts across the catalog ===');
  console.log(`  ${JSON.stringify(locationVerdicts)}  (remote among "no": ${noRemote})`);
  console.log('  top locations judged "no":');
  for (const [loc, n] of [...noLocations.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
    console.log(`    ${n.toString().padStart(4)}  ${loc}`);
  }

  console.log('\n=== Posting age ===');
  console.log(`  ${JSON.stringify(ageBuckets)}  undated: ${undated}`);

  console.log(`\n=== offPlan-only, software-looking titles: ${softwareOffPlanCount} ===`);
  for (const line of softwareOffPlan) console.log(`  ${line}`);

  // Which single extra plan title would have recovered each of those postings?
  // This is the evidence for expanding the plan, instead of guessing.
  const extras = [
    'Platform Engineer', 'Site Reliability Engineer', 'Security Engineer',
    'Machine Learning Engineer', 'Data Engineer', 'Full Stack Engineer',
    'Frontend Engineer', 'Quantitative Developer', 'Systems Engineer',
    'Software Engineer',
  ];
  const recovered: Record<string, number> = {};
  let recoveredAny = 0;
  const india = countryByCode('IN')!;
  let indiaLocated = 0;
  for (const { job } of offPlanOnlyJobs) {
    if (locatedIn(job.location, job.remote === 'remote', india)) indiaLocated++;
    const hits = extras.filter((extra) => jobMatchesPlan(job, [extra], rules.targetSkills));
    for (const hit of hits) recovered[hit] = (recovered[hit] ?? 0) + 1;
    if (hits.length) recoveredAny++;
  }
  console.log(`  located in India: ${indiaLocated}/${offPlanOnlyJobs.length}`);
  console.log(`  recovered by at least one extra title: ${recoveredAny}/${offPlanOnlyJobs.length}`);
  console.log(`  ${JSON.stringify(Object.fromEntries(Object.entries(recovered).sort((a, b) => b[1] - a[1])))}`);

  console.log(`\n=== Survivors: ${pass} (unknown location: ${unknownLocation}) ===`);
  console.log(`  score bands (cutoff 25 in a real run): ${JSON.stringify(scored)}`);

  for (const rule of RULES) {
    console.log(`\n--- ${rule} examples (up to ${EX}) ---`);
    for (const line of examples[rule] ?? []) console.log(`  ${line}`);
  }

  console.log(`\n--- score < 25 examples (dropped in a real run) ---`);
  for (const line of lowScore) console.log(`  ${line}`);

  console.log(`\n--- score 25-39 (kept in a real run, would be dropped at 40) ---`);
  for (const line of nearMiss) console.log(`  ${line}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
