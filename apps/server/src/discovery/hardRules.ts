import { extractEvidence } from './evidence.js';
import { requiredExperience } from './jobFilters.js';
import { normalizeLabel } from '@ja/shared';
import type { FitAssessment, ScorableJob } from './scoring.js';

/**
 * The two answers that are "no" regardless of how well the job reads.
 *
 * A model asked to judge fit will talk itself round on both of these. It will
 * call seven years "a stretch but the domain overlap is strong" for a
 * four-and-a-half-year candidate, and it will read a US posting that says
 * nothing at all about visas as though silence were an open door. Neither is
 * a judgement call, so neither is left to judgement: they are rules, they run
 * on every scoring path, and they say plainly which rule fired.
 */

/** Half a year either way is noise, not a gap. */
const TOLERANCE_YEARS = 0.5;

/** Past this, the posting is asking for someone else. */
const HARD_SHORTFALL_YEARS = 1;

export interface HardRuleVerdict {
  /** Set when the rule is fatal; blendScores caps a dealbreaker at 15. */
  dealbreaker?: string;
  /** Added to the model's reasons, whether fatal or not. */
  against?: string;
  for?: string;
}

// ------------------------------------------------------------------ salary ---

/**
 * Parse salary/compensation from text.
 * Returns the annual salary in USD if found, null otherwise.
 */
export function parseSalary(text: string): number | null {
  // Legacy comparisons are USD-only. Never invent a currency from an arbitrary k-value.
  if (/£|€|₹|\b(?:GBP|EUR|INR|CAD|AUD)\b/i.test(text)) return null;
  if (!/\bUSD\b|US\$/i.test(text)) return null;
  const match = text.match(/(?:USD\s*|US\$\s*)([\d,]+)(k)?(?:\s*[-–]\s*(?:USD|US\$|\$)?\s*([\d,]+)(k)?)?/i);
  if (!match) return null;
  const raw = match[3] ?? match[1];
  const scale = (match[4] ?? match[2]) ? 1000 : 1;
  const amount = Number(raw?.replace(/,/g, '')) * scale;
  return amount >= 20000 && amount <= 1000000 ? amount : null;

}

/**
 * Parse salary expectation from profile.
 * Checks both the expectedCTC field and facts.
 */
export function parseSalaryExpectation(profile: {
  expectedCTC?: string | null;
  facts?: { key: string; value: string }[];
}): { min: number | null; max: number | null } {
  // Check facts first for min/max
  const minFact = profile.facts?.find((f) => 
    /compensation.*expectation.*min|salary.*expectation.*min|min.*salary|min.*compensation/i.test(f.key)
  );
  const maxFact = profile.facts?.find((f) => 
    /compensation.*expectation.*max|salary.*expectation.*max|max.*salary|max.*compensation/i.test(f.key)
  );
  const generalFact = profile.facts?.find((f) => 
    /compensation.*expectation|salary.*expectation|expected.*salary|expected.*ctc/i.test(f.key)
  );

  const minSalary = minFact ? parseSalary(minFact.value) : null;
  const maxSalary = maxFact ? parseSalary(maxFact.value) : null;
  const generalSalary = generalFact ? parseSalary(generalFact.value) : null;
  const expectedCTC = profile.expectedCTC ? parseSalary(profile.expectedCTC) : null;

  // Use the most specific information available
  const min = minSalary ?? generalSalary ?? expectedCTC;
  const max = maxSalary ?? generalSalary ?? expectedCTC;

  return { min, max };
}

/**
 * Parse current CTC from profile.
 * Checks both the currentCTC field and facts.
 */
export function parseCurrentCTC(profile: {
  currentCTC?: string | null;
  facts?: { key: string; value: string }[];
}): number | null {
  // Check facts first
  const currentFact = profile.facts?.find((f) => 
    /current.*salary|current.*ctc|current.*compensation|existing.*salary|existing.*ctc/i.test(f.key)
  );
  const currentSalary = currentFact ? parseSalary(currentFact.value) : null;
  const currentCTC = profile.currentCTC ? parseSalary(profile.currentCTC) : null;

  return currentSalary ?? currentCTC;
}

/**
 * Check if job salary matches candidate's expectations and current CTC.
 */
export function salaryVerdict(
  expectations: { min: number | null; max: number | null },
  currentCTC: number | null,
  job: ScorableJob,
): HardRuleVerdict | null {
  // A legacy scalar cannot establish currency, period or base versus total equivalence.
  // Advertised components now live in CatalogPosting.compensation; unknown is not a blocker.
  return null;

}

/**
 * Years, with the decimal kept.
 *
 * The old pattern captured only the digits before the point, so a candidate
 * with 4.5 years was read as 4 and every posting asking for 5 became a
 * shortfall it did not have.
 */
export function parseYears(text: string): number | null {
  const patterns = [
    /(\d{1,2}(?:\.\d+)?)\s*\+?\s*years?\s*(?:of\s+)?(?:professional|relevant|total|industry|hands[- ]on)?\s*experience\b/i,
    /\bexperience\b[^0-9]{0,60}(\d{1,2}(?:\.\d+)?)\s*\+?\s*years?\b/i,
    /(\d{1,2}(?:\.\d+)?)\s*\+?\s*years?\b/i,
  ];
  for (const pattern of patterns) {
    const n = Number(text.match(pattern)?.[1]);
    if (Number.isFinite(n) && n > 0 && n < 60) return n;
  }
  return null;
}

/**
 * The largest number of years the posting asks for.
 *
 * Largest, not first: a posting that says "3+ years of Python, 7+ years of
 * distributed systems" is asking for seven, and reading the first number
 * would let the hardest requirement in the list go unnoticed.
 */
export function parseRequiredYears(jobText: string): number | null {
  return requiredExperience(jobText)?.min ?? null;

}

/** Does this posting want more experience than the candidate has? */
export function experienceVerdict(candidateYears: number | null, jobText: string): HardRuleVerdict | null {
  if (candidateYears === null) return null;
  const required = parseRequiredYears(jobText);
  if (required === null) return null;

  const shortfall = required - candidateYears;
  if (shortfall <= TOLERANCE_YEARS) {
    return shortfall <= -2
      ? { for: `Comfortably past the ${required}-year bar with ${candidateYears} years.` }
      : null;
  }

  const gap = `the posting asks for ${required}+ years and you have ${candidateYears}`;
  if (shortfall > HARD_SHORTFALL_YEARS) {
    return {
      dealbreaker: `Wants ${required}+ years of experience; you have ${candidateYears}.`,
      against: `Too senior by ${round1(shortfall)} years — ${gap}.`,
    };
  }
  return { against: `Slightly under the experience bar — ${gap}.` };
}

/**
 * A title written for people who have not started work yet.
 *
 * Read from the title alone: "graduate" turns up in the qualifications of
 * nearly every posting ("a graduate degree is a plus"), and nothing about the
 * description makes a role a campus hire if its title does not say so.
 */
const ENTRY_LEVEL_TITLE =
  /\b(?:new|recent|university|college|campus|fresh)[- ]grad(?:uate)?s?\b|\bgrad(?:uate)?s?\b.*\b20\d\d\b|\b20\d\d\b.*\bgrad(?:uate)?s?\b|^\s*graduate\b|\bgraduate\s+(?:engineer|developer|trainee|program(?:me)?|hire|scheme)\b|\bclass of 20\d\d\b|\bintern(?:ship)?s?\b|\bfreshers?\b|\bentry[- ]level\b|\bearly[- ]career\b|\bcampus\b|\btrainee\b|\bapprentice(?:ship)?\b/i;

/** At this much experience a new-grad or intern role is a step back, not a fit. */
const ENTRY_LEVEL_MAX_YEARS = 1.5;

/** Does the title say it is a campus, intern or new-grad role? */
export const isEntryLevelTitle = (title: string) => ENTRY_LEVEL_TITLE.test(title);

/** Is this a campus, intern or new-grad role for someone who already works? */
export function entryLevelVerdict(candidateYears: number | null, title: string): HardRuleVerdict | null {
  if (candidateYears === null || candidateYears <= ENTRY_LEVEL_MAX_YEARS) return null;
  if (!ENTRY_LEVEL_TITLE.test(title)) return null;
  return {
    dealbreaker: `An entry-level role (new grad, intern or campus hire); you have ${candidateYears} years.`,
    against: `Written for graduates or interns, not someone with ${candidateYears} years of experience.`,
  };
}

// ------------------------------------------------------------------ visas ---

/**
 * US places by name. Case-insensitive, so it must never contain a bare "us":
 * that is the pronoun in "join us" and "about us", and it made every posting
 * with a friendly first paragraph - a Grab role in Bangalore, say - a US role.
 */
const US_LOCATION =
  /\b(united states|new york|san francisco|bay area|seattle|austin|boston|chicago|denver|atlanta|los angeles|washington,? d\.?c)\b/i;

/** The abbreviation, matched case-sensitively so "us" the pronoun never counts. */
const US_ABBREVIATION = /(?:^|[^A-Za-z])(?:U\.S\.A?\.?|USA|US)(?![A-Za-z])/;

/** Where the posting names India, the candidate can take it without a visa. */
const INDIA_LOCATION =
  /\b(india|bengaluru|bangalore|mumbai|pune|hyderabad|chennai|gurgaon|gurugram|noida|delhi|ncr|kolkata|ahmedabad|kochi|jaipur|indore|chandigarh|coimbatore|thiruvananthapuram|trivandrum|mysore|mysuru|vadodara|nagpur)\b/i;

const mentionsUS = (text: string) => US_LOCATION.test(text) || US_ABBREVIATION.test(text);

/** Two-letter state codes, only where a city or comma makes them a location. */
const US_STATE = /,\s*(al|ak|az|ar|ca|co|ct|de|fl|ga|hi|id|il|in|ia|ks|ky|la|me|md|ma|mi|mn|ms|mo|mt|ne|nv|nh|nj|nm|ny|nc|nd|oh|ok|or|pa|ri|sc|sd|tn|tx|ut|vt|va|wa|wv|wi|wy|dc)\b/i;

const WILL_SPONSOR =
  /\b(visa sponsorship (?:is )?(?:available|offered|provided)|we (?:will |can |do )?sponsor|sponsorship (?:is )?(?:available|offered|provided)|will sponsor|able to sponsor|h-?1b (?:sponsorship|visa|transfer)s? (?:available|offered|considered|supported)|open to sponsoring|we sponsor visas)\b/i;

const WELCOMES_INDIA = /\b(hiring in india|based in india|candidates? (?:from|in|based in) india|india[- ]based|open to (?:candidates in )?india)\b/i;

const WILL_NOT_SPONSOR =
  /\b(no visa sponsorship|not (?:be )?(?:able|willing) to sponsor|unable to sponsor|cannot sponsor|do(?:es)? not (?:offer|provide) sponsorship|without (?:the need for )?sponsorship|sponsorship is not (?:available|offered|provided)|must (?:be|already be) (?:legally )?authori[sz]ed to work in the (?:us|united states)(?! .{0,40}sponsor))\b/i;

/**
 * Silence is a no.
 *
 * This is the candidate's own rule, and it is the right way round: a US
 * posting that does not mention sponsorship overwhelmingly does not offer it,
 * and the cost of the two mistakes is not symmetric. Wrongly skipping one
 * costs an opening; wrongly applying to fifty costs weeks, and every one of
 * them ends the same way.
 */
export function sponsorshipVerdict(
  needsSponsorship: boolean,
  job: ScorableJob,
): HardRuleVerdict | null {
  if (!needsSponsorship) return null;

  const location = (job.location ?? '').trim();
  const where = `${location} ${job.title}`;
  const body = (job.descriptionText ?? '').slice(0, 12000);

  // A role listed in India is not a US role, whatever the description says
  // about head offices or US teams.
  if (INDIA_LOCATION.test(where)) return null;

  // The stated location decides. The description is read only when the
  // location names no country ("Remote", or blank), and then only its
  // opening, where a location line usually sits.
  const placeless = !location || /^(remote|anywhere|hybrid|flexible|multiple locations?|various locations?)$/i.test(location);
  const inUS = !placeless
    ? mentionsUS(where) || US_STATE.test(where)
    : mentionsUS(job.title) || mentionsUS(body.slice(0, 600));
  if (!inUS) return null;

  if (WELCOMES_INDIA.test(body) || WELCOMES_INDIA.test(where)) return null;

  if (WILL_NOT_SPONSOR.test(body)) {
    return {
      dealbreaker: 'US role that says outright it will not sponsor a visa.',
      against: 'The posting rules out sponsorship in so many words.',
    };
  }
  if (WILL_SPONSOR.test(body)) {
    return { for: 'US role that says it sponsors visas.' };
  }
  return { against: 'Visa sponsorship is unconfirmed: the posting does not say.' };

}

// ---------------------------------------------------------------- domain ---

/**
 * Titles that are simply somebody else's job.
 *
 * A backend engineer's queue should never contain a recruiter, a marketer or
 * an account executive, and it kept containing them: a keyword scorer sees
 * "Talent Acquisition Partner - Engineering" sharing the word "engineering"
 * with the resume, and a model asked whether it fits will hedge rather than
 * say no.
 *
 * Matched on the title only. A description mentions sales, marketing and
 * recruiting in passing on almost every posting - "you will partner with
 * sales" is on half the engineering jobs ever written - so reading the body
 * for these words would throw away the good ones.
 */
const OFF_DOMAIN = [
  ['recruiting', /\b(recruit(er|ing|ment)?|talent acquisition|sourcer|people (ops|operations|partner)|hr\b|human resources|hris)\b/i],
  ['sales', /\b(sales|account (executive|manager|director)|business development|bdr\b|sdr\b|revenue (operations|ops)|quota|pre[- ]?sales)\b/i],
  ['marketing', /\b(marketer|marketing|brand|content strateg|seo\b|demand gen|growth marketing|communications|social media|copywriter|public relations)\b/i],
  ['customer support', /\b(customer (support|success|service|experience)|support (agent|specialist|advocate)|help ?desk|technical support)\b/i],
  ['finance and legal', /\b(accountant|accounting|bookkeep|controller|auditor|counsel|paralegal|attorney|paraleg|compliance (officer|manager)|underwrit|actuar|tax\b)\b/i],
  ['design', /\b(product|graphic|visual|brand|ux|ui) designer\b|\b(ux|ui) (researcher|writer)\b|\billustrator\b|\bcopy ?editor\b/i],
  ['product management', /\bproduct (manager|owner|lead|management)\b|\bhead of product\b/i],
  ['partnerships', /\bpartnerships?\b|\bbiz ?dev\b|\balliances\b/i],
  ['program management', /\b(program|project|delivery) manager\b|\bprogram management\b|\bscrum master\b|\bchief of staff\b/i],
  ['risk and operations', /\b(underwrit|actuar|risk (manager|strategist|analyst)|fraud (analyst|investigator)|operations (lead|manager|specialist|analyst))\b/i],
  ['operations', /\b(office manager|executive assistant|administrative assistant|facilities|procurement|logistics coordinator|warehouse|events? (and|&) experiences?|events specialist)\b/i],
] as const;

/**
 * Words that put a title back in scope even though an off-domain word matched.
 *
 * "Sales Engineering Manager" is still sales; "Software Engineer, Marketing
 * Platform" is not marketing. The difference is whether the engineering word
 * is the noun or the qualifier, which in practice means: does the title lead
 * with a job this person does.
 */
const DISCIPLINE =
  '(?:software|backend|back[- ]end|frontend|front[- ]end|full[- ]?stack|platform|infrastructure|systems?|data|machine learning|ml|ai|devops|site reliability|security|mobile|android|ios|cloud|embedded|qa|test)';
const RANK = '(?:senior|staff|principal|lead|junior|associate|sr\\.?|jr\\.?|mid|ii+|[0-9])';
const IN_DOMAIN_HEAD = new RegExp(
  // "Senior Backend Engineer, Growth" - the discipline leads, the team follows.
  `^(?:${RANK}\\s+)?${DISCIPLINE}\\b` +
    // "Head of Data Engineering", "Director of Infrastructure" - the same job,
    // one rung up, and still this person's profession.
    `|^(?:head of|director of|vp of|vice president,? of)\\s+${DISCIPLINE}\\b` +
    // A bare engineering title with no qualifier at all.
    `|^(?:${RANK}\\s+)?(?:engineer|developer|architect|programmer)\\b`,
  'i',
);

/** Is this title a job in another profession entirely? */
export function offDomainVerdict(title: string): HardRuleVerdict | null {
  const clean = title.trim();
  // A title that starts by naming an engineering discipline is in scope, even
  // when the team it serves is a sales or marketing one.
  if (IN_DOMAIN_HEAD.test(clean)) return null;

  for (const [domain, pattern] of OFF_DOMAIN) {
    if (!pattern.test(clean)) continue;
    return {
      dealbreaker: `Not your profession - this is a ${domain} role.`,
      against: `"${clean}" is a ${domain} job, not an engineering one.`,
    };
  }
  return null;
}

// ----------------------------------------------------------------- apply ---

/**
 * Fold both rules into the model's assessment.
 *
 * Returned as a dealbreaker rather than as a subtracted score, because a
 * subtraction is a negotiation: it turned a model's 90 into a 33, which still
 * outranks plenty of jobs that are genuinely open to you. A dealbreaker is
 * capped at 15 by blendScores, which is what "no" looks like in a ranking.
 */
export function applyHardRules(
  fit: FitAssessment,
  args: { candidateYears: number | null; needsSponsorship: boolean; salaryExpectations: { min: number | null; max: number | null }; currentCTC: number | null; job: ScorableJob },
): FitAssessment {
  const text = `${args.job.title}\n${args.job.descriptionText ?? ''}`;
  const verdicts = [
    offDomainVerdict(args.job.title),
    experienceVerdict(args.candidateYears, text),
    entryLevelVerdict(args.candidateYears, args.job.title),
    sponsorshipVerdict(args.needsSponsorship, args.job),
    salaryVerdict(args.salaryExpectations, args.currentCTC, args.job),
  ].filter(Boolean) as HardRuleVerdict[];
  if (!verdicts.length) return fit;

  const blocking = verdicts.filter((v) => v.dealbreaker);
  return {
    ...fit,
    // The model's own blocker wins if it found one; it read the whole posting.
    dealbreaker: fit.dealbreaker || blocking.map((v) => v.dealbreaker).join(' '),
    againstIt: [
      ...new Set([...(fit.againstIt ?? []), ...verdicts.map((v) => v.against).filter(Boolean)]),
    ] as string[],
    forIt: [...new Set([...(fit.forIt ?? []), ...verdicts.map((v) => v.for).filter(Boolean)])] as string[],
    verdict: blocking.length ? 'MISMATCH' : fit.verdict,
  };
}

/**
 * What the candidate has and where they are, read once per batch.
 *
 * Years come from a stated fact when there is one, because a resume regex
 * reads the first "3 years" it finds in a bullet about a project.
 */
export function candidateConstraints(profile: {
  country?: string | null;
  countryCode?: string | null;
  citizenship?: string | null;
  currentCTC?: string | null;
  expectedCTC?: string | null;
  summary?: string | null;
  resumeText?: string | null;
  yearsOfExperience?: number | null;
  extractedExperience?: unknown;
  facts?: { key: string; value: string }[];
}): { candidateYears: number | null; needsSponsorship: boolean; salaryExpectations: { min: number | null; max: number | null }; currentCTC: number | null } {
  const stated = profile.facts?.find((f) => /experience.*years|years.*experience|yoe/i.test(f.key));
  // A stated fact is usually just the number - "4.5", not "4.5 years" - so it
  // is read as one before falling back to the prose patterns.
  const statedYears = stated ? (bareNumber(stated.value) ?? parseYears(stated.value)) : null;
  const candidateYears =
    (typeof profile.yearsOfExperience === 'number' && profile.yearsOfExperience > 0
      ? profile.yearsOfExperience
      : null) ??
    statedYears ??
    // The resume upload already extracted dated roles. Reading them beats a
    // regex over the prose, which finds nothing in a resume that never writes
    // "N years" - and the years-based rules then silently never fire.
    yearsFromExperience(profile.extractedExperience) ??
    parseYears(normalizeLabel(profile.summary ?? '')) ??
    parseYears(normalizeLabel((profile.resumeText ?? '').slice(0, 1500)));

  // Anyone not a US citizen needs sponsoring for a US role. Citizenship is the
  // primary factor - location matters less. Stated as "not US citizen" rather
  // than "is India" so it stays true if they move.
  const citizenship = normalizeLabel(profile.citizenship ?? '');
  const countryCode = (profile.countryCode ?? '').toUpperCase();
  const country = normalizeLabel(profile.country ?? '');
  
  // Check if citizenship is US
  const isUSCitizen = /^(united states|usa|us|american)$/i.test(citizenship) || 
                      citizenship.toUpperCase() === 'US' ||
                      citizenship === 'United States';
  
  // If citizenship is not set, fall back to location check
  const inUS = countryCode === 'US' || /^(united states|usa|us)$/.test(country);
  
  const salaryExpectations = parseSalaryExpectation(profile);
  const currentCTC = parseCurrentCTC(profile);
  
  const need = profile.facts?.find(f => /visa.*sponsorship.*required|needs.*sponsorship|require.*sponsorship/i.test(f.key));
  const needsSponsorship = need ? /^(yes|true|1)$/i.test(need.value.trim()) : !isUSCitizen && !inUS;
  return { candidateYears, needsSponsorship, salaryExpectations, currentCTC };
}

const round1 = (n: number) => Math.round(n * 10) / 10;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "Oct 2025", "2025-10", "10/2025" or "2025" as a timestamp, else null. */
function monthYear(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  let m = /^([a-z]{3,9})\.?\s+(\d{4})$/.exec(s);
  if (m) {
    const month = MONTHS.indexOf(m[1]!.slice(0, 3));
    if (month >= 0) return Date.UTC(Number(m[2]), month, 1);
  }
  m = /^(\d{4})-(\d{1,2})/.exec(s);
  if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, 1);
  m = /^(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return Date.UTC(Number(m[2]), Number(m[1]) - 1, 1);
  m = /^(\d{4})$/.exec(s);
  if (m) return Date.UTC(Number(m[1]), 0, 1);
  return null;
}

/**
 * Years in the workforce, from the earliest dated role to today.
 *
 * Deliberately measured from the first role rather than summing durations:
 * a career break should not make someone look junior, and erring high only
 * makes the seniority rules more forgiving, which is the side to err on.
 */
function yearsFromExperience(experience: unknown): number | null {
  if (!Array.isArray(experience)) return null;
  const starts: number[] = [];
  for (const entry of experience) {
    if (!entry || typeof entry !== 'object') continue;
    const start = monthYear((entry as Record<string, unknown>).startDate);
    if (start !== null) starts.push(start);
  }
  if (!starts.length) return null;
  const years = (Date.now() - Math.min(...starts)) / (365.25 * 24 * 60 * 60 * 1000);
  return years > 0 && years < 60 ? round1(years) : null;
}

function bareNumber(value: string): number | null {
  const n = Number(value.trim());
  return Number.isFinite(n) && n > 0 && n < 60 ? n : null;
}
