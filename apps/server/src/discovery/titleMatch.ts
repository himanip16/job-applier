import { normalizeLabel, tokenize } from '@ja/shared';

/**
 * Matching posting titles against the role titles a search planned for.
 * Pure: no database or model calls, so screening can use it anywhere.
 */

/**
 * Lenient title filter: only blocks obvious mismatches, lets unfamiliar titles through.
 * Core engineering terms always win over the blocklist.
 */
const CORE = /\b(software|back[- ]?end|full[- ]?stack|sde|sse|swe)\b/i;
const NOT_FOR_ME = /\b(sales|marketing|recruiter|accountant|finance|legal|human resources|designer|civil|mechanical)\b/i;

export function keepTitle(title: string): boolean {
  if (/\bintern(ship)?\b/i.test(title)) return false;
  return CORE.test(title) || !NOT_FOR_ME.test(title);
}

/**
 * Does a posting we found incidentally look like something this candidate
 * asked for?
 *
 * Hydrating one board returns every opening at that company, which is a gift
 * for coverage and a disaster for a triage queue: search for a backend role at
 * a 2,000-person company and you get their recruiters, their warehouse staff
 * and their VP of Sales. The postings that matched the search are always kept;
 * their siblings have to look like one of the planned role titles.
 */
export function titleMatchesPlan(title: string, roleTitles: string[]): boolean {
  // Lenient pre-filter: let through anything that's not obviously wrong
  if (!keepTitle(title)) return false;

  if (!roleTitles.length) return false;
  const normalisedTitle = normalizeTitle(title);
  const titleTokens = new Set(tokenize(normalisedTitle));

  return roleTitles.some((role) => {
    const normalisedRole = normalizeTitle(role);
    const roleTokens = tokenize(normalisedRole);
    const distinctive = roleTokens.filter((t) => !GENERIC_TITLE_TOKENS.has(t));
    const kind = roleTokens.filter((t) => GENERIC_TITLE_TOKENS.has(t));

    // Every token was generic ("Software Engineer"), so token matching would
    // wave through the entire company. Fall back to the phrase itself.
    if (!distinctive.length) {
      const roleKind = withoutLevel(normalisedRole);
      return !!roleKind && withoutLevel(normalisedTitle).includes(roleKind);
    }

    // The distinctive words all have to be there...
    if (!distinctive.every((t) => titleTokens.has(t))) return false;

    // ...and so does the kind of job, when the role title said what kind.
    //
    // Without this, planning for "Staff Software Engineer, Payments" matches
    // Mercury's "Counsel, Product & Regulatory - Payments & AML" on the single
    // word "payments" - a lawyer's job, offered to an engineer. Checked
    // against that company's real board: the domain word is shared by roles
    // across the whole org, and the role word is what separates them.
    if (!kind.length) return true;
    return kind.some((t) => titleTokens.has(t));
  });
}

/**
 * Companies name the same job differently: Amazon posts "SDE-2", Salesforce
 * "SMTS", everyone else "Senior Software Engineer". Plan titles and posting
 * titles are both rewritten into one vocabulary before they are compared, or
 * a plan for "Backend Engineer" never sees a "Backend Developer". Applied in
 * order, to text already through normalizeLabel.
 */
const TITLE_VOCABULARY: [RegExp, string][] = [
  [/\b(back[ -]end|server[ -]side)\b/g, 'backend'],
  [/\bfront[ -]end\b/g, 'frontend'],
  [/\bfull[ -]stack\b/g, 'fullstack'],
  [/\b(smts|senior member of technical staff)\b/g, 'senior software engineer'],
  [/\b(mts|member of technical staff)\b/g, 'software engineer'],
  [/\b(software development engineer|sde)(?:[- ]?(?:iii|ii|i|[1-3]))?\b/g, 'software engineer'],
  [/\bdevelopers?\b/g, 'engineer'],
  // Normalize technology variations
  [/\b(software ?)?development ?engineer\b/g, 'software engineer'],
  [/\b(cloud ?)?platform ?engineer\b/g, 'platform engineer'],
  // "Application Engineer" is the same job; a bare "Engineer" is not.
  // Making the word optional here turned "QA Engineer", "iOS Engineer" and
  // "Machine Learning Engineer" into software engineers.
  [/\bapplication engineer\b/g, 'software engineer'],
];

export function normalizeTitle(title: string): string {
  let s = normalizeLabel(title);
  for (const [pattern, replacement] of TITLE_VOCABULARY) s = s.replace(pattern, replacement);
  return s.replace(/\s+/g, ' ').trim();
}

export const withoutLevel = (title: string) =>
  title
    .replace(/\b(senior|junior|staff|principal|lead|associate|mid|level|i|ii|iii|iv|[1-5]|vp|vice president|manager|head of|director|chief|cto|cio|ciso|cpo|coo|ceo|president|partner|founding)\b/g, ' ')
    // A removed level can leave its separator behind ("Software Engineer-1"
    // becomes "software engineer-"), which is a different kind to dedupe on.
    .replace(/[-–—]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** Additional board searches, while the original roles remain the intake gate. */
export function boardSearchTitles(roles: string[]): string[] {
  const extra: string[] = [];
  if (roles.some((role) => /\b(?:backend|back[ -]end|frontend|front[ -]end|full[ -]?stack|platform)\b/i.test(role))) {
    extra.push('Software Engineer', 'Software Development Engineer', 'Member of Technical Staff');
  }
  const seen = new Set<string>();
  return [...roles, ...extra].filter((role) => {
    const key = role.trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Generic software titles can describe a speciality in the actual job text. */
export function jobMatchesPlan(job: { title: string; descriptionText?: string | null }, roles: string[], targetSkills: string[] = []): boolean {
  // Lenient pre-filter: let through anything that's not obviously wrong
  if (!keepTitle(job.title)) return false;

  // Exact match first (original behavior)
  if (titleMatchesPlan(job.title, roles)) return true;

  const normalizedTitle = normalizeTitle(job.title);
  const titleWithoutLevel = withoutLevel(normalizedTitle);

  // Extract role keywords from the plan (backend, frontend, platform, software, cloud, java, go, etc.)
  const roleKeywords = new Set<string>();
  for (const role of roles) {
    const normalized = normalizeTitle(role);
    // Add specific role family keywords
    if (/\bbackend\b/.test(normalized)) roleKeywords.add('backend');
    if (/\bfrontend\b/.test(normalized)) roleKeywords.add('frontend');
    if (/\bfullstack\b/.test(normalized)) roleKeywords.add('fullstack');
    if (/\bplatform\b/.test(normalized)) roleKeywords.add('platform');
    if (/\bsoftware\b/.test(normalized)) roleKeywords.add('software');
    if (/\bcloud\b/.test(normalized)) roleKeywords.add('cloud');
    // Add technology keywords from role titles
    if (/\bjava\b/.test(normalized)) roleKeywords.add('java');
    if (/\bgo\b/.test(normalized)) roleKeywords.add('go');
    if (/\bgolang\b/.test(normalized)) roleKeywords.add('go');
    if (/\brust\b/.test(normalized)) roleKeywords.add('rust');
    if (/\bpython\b/.test(normalized)) roleKeywords.add('python');
    if (/\btypescript\b/.test(normalized)) roleKeywords.add('typescript');
    if (/\bjavascript\b/.test(normalized)) roleKeywords.add('javascript');
    if (/\breact\b/.test(normalized)) roleKeywords.add('react');
    if (/\bnode\b/.test(normalized)) roleKeywords.add('node');
    if (/\bkafka\b/.test(normalized)) roleKeywords.add('kafka');
    if (/\baws\b/.test(normalized)) roleKeywords.add('aws');
    if (/\bgcp\b/.test(normalized)) roleKeywords.add('gcp');
    if (/\bazure\b/.test(normalized)) roleKeywords.add('azure');
  }

  // Check if the title contains any role keyword from the plan
  // This allows "Senior Cloud Platform Engineer" to match a plan for "Platform Engineer"
  const hasRoleKeyword = [...roleKeywords].some(keyword =>
    titleWithoutLevel.includes(keyword)
  );

  if (hasRoleKeyword) {
    // If we found a role keyword match, also check for domain mismatches
    // e.g., if plan is for backend but title is explicitly frontend-only
    if (roleKeywords.has('backend') && /\b(front[- ]?end|ui|ux|web ?dev(eler)?|client[- ]?side)\b/.test(normalizedTitle) && !/\bback[- ]?end\b/.test(normalizedTitle)) {
      return false; // Explicitly frontend, not backend
    }
    if (roleKeywords.has('frontend') && /\b(back[- ]?end|server[- ]?side|api)\b/.test(normalizedTitle) && !/\bfront[- ]?end\b/.test(normalizedTitle)) {
      return false; // Explicitly backend, not frontend
    }
    return true;
  }

  // Check description for skill matches (relaxed from requiring exactly "software engineer")
  const description = normalizeTitle((job.descriptionText ?? '').slice(0, 12000));
  // Require at least 2 target skills to avoid false positives
  const skillMatches = new Set(targetSkills.map(normalizeLabel).filter((skill) => {
    if (skill.length < 2) return false;
    const escaped = skill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, 'i').test(description);
  }));

  // If we have 2+ skill matches and the role is a software role, accept it
  if (skillMatches.size >= 2 && roles.some((role) => /\b(?:software|backend|frontend|fullstack|platform|cloud) engineer\b/.test(normalizeTitle(role)))) {
    // Additional check: ensure it's not clearly the wrong domain
    if (roleKeywords.has('backend') && /\b(front[- ]?end|ui|ux|web ?dev(eler)?|client[- ]?side)\b/.test(normalizedTitle) && !/\bback[- ]?end\b/.test(normalizedTitle)) {
      return false;
    }
    return true;
  }

  // Fallback: if the plan includes generic software engineering roles and the title is a generic software role
  const isGenericSoftwareRole = /\b(?:software|backend|frontend|fullstack|platform|cloud) engineer\b/.test(titleWithoutLevel);
  const planHasGenericRole = roles.some((role) => /\b(?:software|backend|frontend|fullstack|platform|cloud) engineer\b/.test(normalizeTitle(role)));

  if (isGenericSoftwareRole && planHasGenericRole) {
    return true;
  }

  return false;
}

/**
 * Words that appear in most titles of a given kind, and so separate nothing
 * on their own - but do say what kind of job it is.
 */
const GENERIC_TITLE_TOKENS = new Set([
  'engineer', 'engineering', 'software', 'developer', 'senior', 'staff', 'lead',
  'principal', 'junior', 'mid', 'level', 'ii', 'iii', 'iv', 'vp', 'manager',
  'director', 'chief', 'cto', 'cio', 'head', 'founding', 'application',
]);
