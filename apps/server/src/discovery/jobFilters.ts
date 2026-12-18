/**
 * Senior-level job title words to filter out, matched as whole words.
 *
 * "LMTS" and "PMTS" are the lead and principal rungs of Member of Technical
 * Staff; "SMTS" is senior, which this search keeps.
 */
export const SENIORITY_PATTERNS = [
  'staff',
  'principal',
  'director',
  'vp',
  'head of',
  'chief',
  'cto',
  'lmts',
  'pmts',
  // The same rungs in the languages some boards post in. Matched with accents
  // stripped, so "vicepresidente" also covers the accented spelling.
  'directora', 'directeur', 'directrice', 'diretor', 'diretora', 'direktor', 'direktorin',
  'direttore', 'vicepresidente', 'jefe', 'jefa', 'ingeniero principal', 'ingenieur principal',
];

const SENIOR_WORDS = new RegExp(`\\b(${SENIORITY_PATTERNS.join('|')})\\b`);

/**
 * Level codes some companies put in the title: Meta's E6 and up, and L7 and
 * up, which is past senior at both Google and Amazon. L6 is left alone: it is
 * staff at Google but senior at Amazon, and senior is kept. "L7" in a
 * networking title is the protocol layer, not a level.
 */
const LEVEL_CODE = /\b(?:e(?:[6-9]|1\d)|l(?:[7-9]|1\d))\b(?!\s*(?:load|proxy|proxies|network|networking|routing|firewall|traffic|lb|gateway|switch))/;

/**
 * "Manager" in other languages. Like manager, counted only in the role part:
 * "Teamleiter" and "Gerente de Ingeniería" lead a team, "Software Engineer -
 * Gerente project" does not say so.
 */
const MANAGER_WORDS = /\bmanager\b|\bgerente\b|(?:\b|team|abteilungs|bereichs|gruppen)leiter(?:in)?\b|\bresponsable d/;

/**
 * Where the role ends and the team begins: "Engineering Manager - Payments",
 * "Software Engineer, Package Manager", "Engineer (Build Manager)". A bare
 * hyphen is not a break - "Full-Stack Engineering Manager" is one role.
 */
const ROLE_PART_END = /\s-\s|[,(–—]/;

/**
 * Check if a job title indicates a senior-level position.
 *
 * Whole words only: a substring test dropped "Staffing Engineer" for "staff"
 * and "Connectors Engineer" for "cto". "Member of Technical Staff"
 * is a title, not the staff level, so it is taken out first - except its lead
 * rung, spelled out. "Manager" only counts in the role itself, so "Software
 * Engineer - Package Manager" is kept and "Engineering Manager - Payments" is
 * not.
 */
export function isSeniorLevel(title: string): boolean {
  const titleLower = title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\blead member of technical staff\b/g, 'lmts')
    .replace(/\btechnical staff\b/g, ' ');
  if (SENIOR_WORDS.test(titleLower) || LEVEL_CODE.test(titleLower)) return true;
  const role = titleLower.split(ROLE_PART_END)[0] ?? titleLower;
  return MANAGER_WORDS.test(role);
}

/** What a posting says about the experience it wants. */
export interface ExperienceAsk {
  /** The fewest years it will accept, e.g. 3 for "3-5 years" or "3+ years". */
  min: number;
  /** The top of a stated range, when there is one. */
  max?: number;
  /** The words it came from, verbatim, so the number can be checked. */
  quote: string;
}

// "5+ years", "3-5 years", "3 to 5 yrs.", with the experience word nearby.
// (?<![\d.-]) prevents matching in the middle of longer numbers ("125 years"
// -> "25 years") and after a minus sign ("-5 years" is not 5 years).
const YEARS = String.raw`(?<![\d.-])(\d{1,2}(?:\.\d)?)\s*(?:\+|plus)?\s*(?:(?:-|–|—|to)\s*(\d{1,2}(?:\.\d)?)\s*\+?\s*)?(?:years?|yrs?\.?)`;
// Same as YEARS but with negative lookahead to exclude age requirements like "18 years old".
// The word boundary matters: without it "years old" matched as "year" + "s old".
const YEARS_NOT_AGE = String.raw`(?<![\d.-])(\d{1,2}(?:\.\d)?)\s*(?:\+|plus)?\s*(?:(?:-|–|—|to)\s*(\d{1,2}(?:\.\d)?)\s*\+?\s*)?(?:years?|yrs?\.?)\b(?!\s+(?:old|of age|ago))`;
const EXPERIENCE_ASKS = [
  // "minimum (of) 4 years", "at least 6 years (of experience)"
  // Uses YEARS_NOT_AGE to prevent matching "at least 18 years old" or "at least 21 years of age".
  // First, so its fuller quote wins a tie with the shorter match below.
  new RegExp(`\\b(?:minimum|min\\.?|at least)\\s+(?:of\\s+)?${YEARS_NOT_AGE}(?:\\s+(?:of\\s+)?experience)?`, 'gi'),
  // "5+ years of (professional / hands-on / relevant ...) experience", "3-5 yrs exp"
  // No other number in between: in "3+ years of Python and 7+ years of experience" the 7 is the ask.
  // Excluding commas and semicolons to prevent crossing clauses.
  new RegExp(`${YEARS}(?:\\s+of)?[^.,;\\n\\d]{0,40}?\\b(?:experience|exp)\\b`, 'gi'),
  // "experience: 5+ years", "minimum experience of 4 years", "experience required - 3 to 5 years",
  // and a heading over its bullet: "Experience:\n- 7+ years". One line break only, so it can't reach into the next section.
  new RegExp(`\\b(?:experience|exp)\\b[^.,;\\n\\d]{0,30}(?:\\n\\s*[-•*]?\\s*)?${YEARS}`, 'gi'),
  // A bare "3+ years of Go" after a preferred clause was removed: a capitalised
  // technology name is an experience ask even without the word "experience".
  // Capitalisation keeps "5 years of company history" out.
  new RegExp(`${YEARS_NOT_AGE}\\s+of\\s+[A-Z][A-Za-z0-9+#.]*`, 'gi'),
];

/**
 * The experience a posting asks for, read only from what it says.
 *
 * A number counts only when it is tied to "experience" (or a "minimum"/"at
 * least"): "founded 20 years ago" and "3 years of runway" are not
 * requirements. When a posting names several - "3+ years of Python, 7+ years
 * of distributed systems" - the strictest is the one that decides, so that is
 * the one returned. Nothing stated, nothing returned.
 *
 * Lines in "preferred" sections (e.g., "Nice to have:", "Preferred:") are skipped.
 * Inline "preferred" clauses within a line are removed while keeping the rest.
 */
export function requiredExperience(description: string | null | undefined): ExperienceAsk | null {
  const text = (description ?? '').slice(0, 12000);
  const lines = text.split(/\n/);
  const processedLines: string[] = [];
  let inPreferredSection = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // Check if this line starts a preferred section (headings like "Nice to have:", "Preferred:", etc.)
    if (/^(?:preferred|nice to have|ideally|a plus|desirable|bonus)\s*[:\-\–]/i.test(trimmed)) {
      inPreferredSection = true;
      continue; // Skip the heading line
    }

    // Check if this line ends a preferred section (new heading detected)
    // A new heading typically starts with a capital letter and ends with a colon/dash within 30 chars
    if (inPreferredSection && /^[A-Z][^:\n]{0,30}[:\-\–]/.test(trimmed)) {
      inPreferredSection = false;
    }

    // Skip lines that are entirely in a preferred section
    if (inPreferredSection) continue;

    // For lines not in a preferred section, drop only the preferred part:
    // "7+ years of experience required. Nice to have: Kubernetes." keeps the
    // requirement, while "Python preferred, 5+ years of experience" keeps the
    // clause after the marker too.
    const marker = /\b(preferred|nice to have|ideally|a plus|desirable|bonus)\b/i;
    if (marker.test(trimmed)) {
      const kept: string[] = [];
      for (const clause of trimmed.split(/(?<=[.;])\s+|[,;]\s*/)) {
        const at = clause.search(marker);
        if (at < 0) {
          kept.push(clause);
          continue;
        }
        const before = clause.slice(0, at).trim();
        // Keep a real requirement that sat before the marker.
        if (/\d/.test(before)) kept.push(before);
      }
      if (kept.length > 0) processedLines.push(kept.join(' '));
    } else {
      processedLines.push(line);
    }
  }

  const filteredText = processedLines.join('\n');
  let strictest: ExperienceAsk | null = null;
  for (const pattern of EXPERIENCE_ASKS) {
    for (const m of filteredText.matchAll(pattern)) {
      const min = Number(m[1]);
      const max = m[2] !== undefined ? Number(m[2]) : undefined;
      if (!Number.isFinite(min) || min <= 0 || min > 25 || (max !== undefined && (max < min || max > 30))) continue;
      // Only carry `max` when there is one, so a range and a single number have
      // the shapes their callers expect. Keep the line structure in the quote.
      const quote = m[0].replace(/[ \t]+/g, ' ').trim();
      if (!strictest || min > strictest.min) strictest = max !== undefined ? { min, max, quote } : { min, quote };
    }
  }
  return strictest;
}

/** Whether a posting asks for more than five years - the seniority line this search draws. */
export function requiresMoreThan5YearsExperience(description: string | null | undefined): boolean {
  return (requiredExperience(description)?.min ?? 0) > 5;
}

/** Postings older than this are almost always filled or forgotten. */
export const MAX_POSTING_AGE_DAYS = 90;

/**
 * A posting the board listed this recently is live, however old its posted
 * date is. Evergreen requisitions, reposts and "updated" dates all make the
 * posted date a worse signal than a recent sighting.
 */
export const STILL_LISTED_DAYS = 30;

/**
 * Whether a posting is too old to be worth applying to.
 *
 * An undated posting is kept: most careers-page crawls have no date, and
 * dropping a live opening costs more than showing a stale one. Some boards
 * send an "updated" date rather than a posted one, which only ever makes a
 * posting look younger, so this errs the same way.
 *
 * `lastSeenAt` is the stronger signal when it is known: a posting still on its
 * board within STILL_LISTED_DAYS is not stale, whatever date it carries.
 */
export function isStale(
  postedAt: Date | null | undefined,
  opts: { now?: Date; lastSeenAt?: Date | null } = {},
): boolean {
  if (!postedAt || Number.isNaN(postedAt.getTime())) return false;
  const now = opts.now ?? new Date();
  const day = 24 * 60 * 60 * 1000;
  if (opts.lastSeenAt && now.getTime() - opts.lastSeenAt.getTime() <= STILL_LISTED_DAYS * day) return false;
  return now.getTime() - postedAt.getTime() > MAX_POSTING_AGE_DAYS * day;
}
