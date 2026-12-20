/**
 * Canonical question keys + the deterministic rules that map real-world form
 * labels onto them.
 *
 * This layer exists because ~70% of the questions on any application form are
 * the same twenty questions in different words. Recognising them with regex is
 * free, instant and 100% predictable — far better than paying an LLM to
 * re-derive "are you legally authorized to work in the US?" every single time.
 * The LLM only sees what these rules miss.
 */

export interface CanonicalQuestion {
  key: string;
  /** Human-readable prompt used when we have to ask the user. */
  prompt: string;
  kind: 'TEXT' | 'BOOLEAN' | 'NUMBER' | 'ENUM' | 'DATE' | 'LIST';
  /** Patterns that identify this question in the wild. */
  patterns: RegExp[];
  /** Negative patterns that disqualify a match even if positive patterns match. */
  negativePatterns?: RegExp[];
  /** Demographic/EEO — always optional, never inferred, never remembered
   *  without an explicit opt-in. */
  sensitive?: boolean;
  /** Answer is company-specific; never reuse across employers. */
  perCompany?: boolean;
}

export const CANONICAL_QUESTIONS: CanonicalQuestion[] = [
  {
    key: 'identity.first_name',
    prompt: 'First name',
    kind: 'TEXT',
    patterns: [/^first\s*name/i, /^given\s*name/i, /^legal\s*first/i],
  },
  {
    key: 'identity.last_name',
    prompt: 'Last name',
    kind: 'TEXT',
    patterns: [/^last\s*name/i, /^family\s*name/i, /^surname/i, /^legal\s*last/i, /^preferred\s*(last|family)\s*name/i],
  },
  {
    key: 'identity.preferred_name',
    prompt: 'Preferred first name',
    kind: 'TEXT',
    patterns: [/preferred\s*(first\s*)?name/i, /nickname/i, /what.*(should|do) we call you/i],
  },
  {
    key: 'identity.full_name',
    prompt: 'Full name',
    kind: 'TEXT',
    patterns: [/^full\s*name/i, /^name$/i, /^your name/i],
  },
  {
    key: 'identity.legal_name_matches_id',
    prompt: 'Does the legal name you give on applications match the name on your government ID?',
    kind: 'BOOLEAN',
    // Walmart (Workday): "Does the Legal Name you provided on the "My
    // Information" page match the name on your legal ID?"
    patterns: [/legal name.*match/i, /name.*(match|same as).*(legal|government|official|photo)\s*id/i],
  },
  {
    key: 'identity.pronouns',
    prompt: 'Pronouns',
    kind: 'TEXT',
    patterns: [/pronoun/i],
    sensitive: true,
  },
  {
    key: 'contact.email',
    prompt: 'Email address',
    kind: 'TEXT',
    patterns: [/e-?mail/i],
  },
  {
    key: 'contact.phone',
    prompt: 'Phone number',
    kind: 'TEXT',
    patterns: [/^phone(?!\s*(ext|extension|type|device))/i, /mobile\s*(number|phone)/i, /telephone(?!\s*ext)/i, /contact number/i],
    // "Phone Number" over a consent radio is an SMS opt-in, not the number.
    negativePatterns: [/consent/i, /text\s*message/i, /\bsms\b/i, /opt[- ]?in/i],
  },
  {
    // Workday's optional "Phone Extension". Left blank unless you saved one;
    // the model and answer bank put "NA" in it.
    key: 'contact.phone_extension',
    prompt: 'Phone extension',
    kind: 'TEXT',
    patterns: [/^(phone|telephone)\s*ext(ension|\.)?\b/i, /^ext(ension|\.)?$/i],
  },
  {
    key: 'contact.sms_opt_in',
    prompt: 'Do you want recruiting updates by text message (opt in or out)?',
    kind: 'BOOLEAN',
    patterns: [/text message (updates|notifications|alerts)/i, /\bsms (updates|notifications|alerts)/i, /receive (mobile )?text/i],
  },
  {
    key: 'contact.linkedin',
    prompt: 'LinkedIn profile URL',
    kind: 'TEXT',
    patterns: [/linked\s*-?\s*in/i],
  },
  {
    key: 'contact.github',
    prompt: 'GitHub profile URL',
    kind: 'TEXT',
    patterns: [/git\s*-?\s*hub/i],
  },
  {
    key: 'contact.website',
    prompt: 'Personal website / portfolio URL',
    kind: 'TEXT',
    patterns: [/personal\s*(web)?site/i, /portfolio/i, /other\s*website/i, /^website/i, /your\s*url/i],
  },
  {
    // Just the city. A bare "City" box - often a place autocomplete, as on
    // SmartRecruiters - searches badly on "Bangalore, Karnataka, India".
    key: 'location.city',
    prompt: 'City',
    kind: 'TEXT',
    patterns: [/^(city|town)$/i],
  },
  {
    key: 'location.current',
    prompt: 'Where are you currently located? (city, country)',
    kind: 'TEXT',
    patterns: [
      /current\s*(city|location|residence)/i,
      /^location/i,
      /where are you (currently )?(located|based)/i,
      /city\s*(of residence)?$/i,
    ],
    negativePatterns: [
      /visa/i,
      /sponsorship/i,
      /authorize/i,
      /authori[sz]ed/i,
      /immigration/i,
      /work permit/i,
      /eligibility/i,
    ],
  },
  {
    key: 'location.country',
    prompt: 'Country of residence',
    kind: 'TEXT',
    patterns: [/^country/i, /country of (residence|origin)/i],
    negativePatterns: [
      /visa/i,
      /sponsorship/i,
      /authorize/i,
      /authori[sz]ed/i,
      /immigration/i,
      /work permit/i,
      /eligibility/i,
    ],
  },
  {
    key: 'location.work_from',
    prompt: 'From where do you intend to work?',
    kind: 'TEXT',
    patterns: [/from where.*(intend|plan).*work/i, /where will you be working/i, /work location preference/i],
  },
  {
    key: 'work_auth.authorized',
    prompt: 'Are you legally authorized to work in the country this role is based in?',
    kind: 'BOOLEAN',
    // "Do you require right to work support?" asks about sponsorship, and a
    // No to "authorized?" reused there reads as "yes, sponsor me". Anything
    // asking whether you need support/sponsorship/a visa goes to the
    // sponsorship question instead - unless it asks about working *without*.
    patterns: [
      /legally\s*(authorized|authorised|entitled)\s*to\s*work/i,
      /^(?!.*\b(require|need)s?\b(?!.*\bwithout\b).*\b(support|sponsor(ship)?|assistance|visa)\b).*\b(authori[sz]ed|eligible)\s*to\s*work/i,
      /^(?!.*\b(require|need)s?\b(?!.*\bwithout\b).*\b(support|sponsor(ship)?|assistance|visa)\b).*\bright\s*to\s*work/i,
    ],
  },
  {
    key: 'work_auth.sponsorship_required',
    prompt: 'Do you now or will you in the future require visa sponsorship?',
    kind: 'BOOLEAN',
    patterns: [
      /\b(require|need)s?\b.*\bright\s*to\s*work\b.*\b(support|sponsor(ship)?|assistance|visa)\b/i,
      /require\s*(visa\s*)?sponsorship/i,
      /need\s*sponsorship/i,
      /sponsorship\s*(now|in the future|to work)/i,
      /will you (now or in the future )?require/i,
    ],
  },
  {
    key: 'work_auth.visa_status',
    prompt: 'What is your current visa / work authorization status?',
    kind: 'TEXT',
    // Word-bounded: unbounded, "tn" matched "partners" and "opt" matched
    // "option" and "opt in", so Okta's family-relationships question was
    // answered with a visa status.
    patterns: [/visa\s*(status|type)/i, /\b(h-?1b|tn|o-?1|cpt)\b/i, /\bopt\b(?![- ]?(in|out)\b)/i, /immigration status/i],
  },
  {
    key: 'experience.years_total',
    prompt: 'How many years of professional experience do you have?',
    kind: 'NUMBER',
    patterns: [
      /how many years.*(professional|relevant|total)?\s*experience/i,
      /years of experience/i,
      /^experience \(years\)/i,
    ],
  },
  {
    key: 'compensation.expectation',
    prompt: 'What are your salary expectations?',
    kind: 'TEXT',
    patterns: [
      /salary\s*(expectation|requirement|range)/i,
      /compensation\s*(expectation|requirement)/i,
      // "Expected CTC Currency" asks which currency, not how much.
      /expected\s*(salary|compensation|ctc)(?!\s*currency)/i,
      /desired\s*(salary|compensation)/i,
    ],
  },
  {
    key: 'compensation.current',
    prompt: 'What is your current salary?',
    kind: 'TEXT',
    // PayU's "Current Salary Currency" is a currency list; read as the salary
    // question it was offered the amount, which no currency matches.
    patterns: [/current\s*(salary|compensation|ctc)(?!\s*currency)/i],
  },
  {
    key: 'availability.start_date',
    prompt: 'When could you start?',
    kind: 'TEXT',
    patterns: [
      /start\s*date/i, /when (can|could) you start/i, /availability to start/i, /earliest.*start/i,
      // Walmart: "What is the approximate timeline for beginning a new position with us?"
      /timeline.*(begin|start)/i, /(begin|start)(ning)? (a |the |this )?new (position|role|job)/i,
    ],
  },
  {
    key: 'availability.notice_period',
    prompt: 'What is your notice period?',
    kind: 'TEXT',
    patterns: [/notice\s*period/i, /how much notice/i],
  },
  {
    key: 'logistics.relocate',
    prompt: 'Are you willing to relocate?',
    kind: 'BOOLEAN',
    patterns: [/willing to relocate/i, /open to relocat/i, /relocation/i],
  },
  {
    key: 'logistics.onsite_hybrid',
    prompt: 'Are you able to work from the office on the required schedule?',
    kind: 'BOOLEAN',
    patterns: [/(hybrid|on-?site|in-?office).*(schedule|days|policy|able|comfortable|willing)/i, /work from the office/i],
  },
  {
    key: 'history.worked_here_before',
    prompt: 'Have you previously worked for this company (employee or contractor)?',
    kind: 'BOOLEAN',
    patterns: [/(have you|were you).*(ever )?(worked|employed).*(for|at) (us|this company|\w+) (before|previously)/i,
               /previously (worked|been employed)/i,
               /former (employee|contractor)/i,
               // Okta: "Have you been employed by Okta, Inc. or any of its subsidiaries in the past?"
               /(worked|been employed|employed) (by|for|at) .{1,80}\b(in the past|before|previously)/i,
               // Walmart: "Please select your Walmart Associate Status/Affiliation"
               /associate status/i, /(current|former|previous) associate/i,
               // F5: "Have you ever worked for or provided services to F5, Inc. ..."
               /\bhave you ever (worked|been employed) (for|by|at)\b/i, /provided services to/i,
               // Northern Trust: "Have you ever been an employee of either Northern Trust or any affiliates ..."
               /\bhave you (ever )?been an? (employee|contractor|intern) (of|at|with|for)\b/i],
  },
  {
    key: 'history.family_employed',
    prompt: 'Does a direct family member or relative work at the company you are applying to?',
    kind: 'BOOLEAN',
    patterns: [/(family member|relative)s?\b.*(work|employ)/i, /related to (anyone|any|an?)\b.{0,20}employee/i,
               // Okta: "do you have any family members / relatives or personal relationships at Okta ..."
               /(family members?|relatives?)\b.{0,60}\bat [A-Z]/,
               // Northern Trust: "Do you currently have a personal relationship (...) with any current
               // Northern Trust employee, contractor, or vendor?"
               /\b(personal|familial|close|romantic) relationship\b.*\b(employee|contractor)s?\b/i],
  },
  {
    key: 'history.referral',
    prompt: 'Were you referred by anyone at this company?',
    kind: 'TEXT',
    perCompany: true,
    // Not "referred to as": F5's "Have you ever worked for F5 (... collectively
    // referred to as the "F5 Networks Group")?" was answered with your referral.
    patterns: [/referr?(ed|al)\b(?!\s+to\s+as\b)/i, /who referred you/i, /know anyone (who works|at)/i],
  },
  {
    key: 'history.source',
    prompt: 'How did you hear about this role?',
    kind: 'TEXT',
    perCompany: true,
    patterns: [/how did you (hear|find out|learn) about/i, /where did you (hear|find)/i, /source/i],
  },
  {
    key: 'legal.age_18',
    prompt: 'Are you at least 18 years old?',
    kind: 'BOOLEAN',
    patterns: [/at least 18/i, /18 years( of age)? or older/i, /legal working age/i, /\bage (category|group|range|bracket)/i],
  },
  {
    key: 'legal.meets_min_qualifications',
    prompt: 'When you apply, do you certify you meet the posting\'s minimum qualifications?',
    kind: 'BOOLEAN',
    patterns: [/minimum (job )?qualifications/i, /meet (all )?(the )?(basic|minimum) (requirements|qualifications)/i],
  },
  {
    key: 'legal.non_compete',
    prompt: 'Are you subject to a non-compete or any agreement restricting your work?',
    kind: 'BOOLEAN',
    patterns: [/non-?compete/i, /restrictive covenant/i, /agreement.*(restrict|prevent).*(work|employ)/i],
  },
  {
    key: 'legal.background_check',
    prompt: 'Do you consent to a background check?',
    kind: 'BOOLEAN',
    patterns: [/background check/i, /criminal record/i],
  },
  // ---- Sensitive / EEO. Never inferred. Default to "decline to answer". ----
  { key: 'demographic.gender', prompt: 'Gender', kind: 'ENUM', patterns: [/^gender/i, /gender identity/i], sensitive: true },
  { key: 'eeo.race', prompt: 'Race / ethnicity', kind: 'ENUM', patterns: [/race/i, /ethnicity/i, /hispanic/i], sensitive: true },
  { key: 'eeo.veteran', prompt: 'Veteran status', kind: 'ENUM', patterns: [/veteran/i, /military service/i], sensitive: true },
  { key: 'demographic.disability', prompt: 'Disability status', kind: 'ENUM', patterns: [/disability/i, /disabled/i], sensitive: true },
  { key: 'eeo.sexual_orientation', prompt: 'Sexual orientation', kind: 'ENUM', patterns: [/sexual orientation/i, /lgbt/i], sensitive: true },
  // ---- Indian demographic fields (sensitive) ----
  {
    key: 'demographic.category',
    prompt: 'Social category ( caste / reservation category )',
    kind: 'ENUM',
    patterns: [/category/i],
    negativePatterns: [/job\s*category/i, /experience\s*level/i, /employment\s*type/i, /fresher/i],
    sensitive: true,
  },
  {
    key: 'demographic.religion',
    prompt: 'Religion',
    kind: 'ENUM',
    patterns: [/religion/i, /faith/i],
    sensitive: true,
  },
  // ---- Personal facts (not sensitive, always answered the same way) ----
  {
    key: 'personal.dob',
    prompt: 'Date of birth',
    kind: 'DATE',
    patterns: [/date\s*of\s*birth/i, /dob/i, /birth\s*date/i],
  },
  {
    key: 'personal.nationality',
    prompt: 'Nationality',
    kind: 'TEXT',
    patterns: [/nationality/i],
  },
  {
    key: 'personal.marital_status',
    prompt: 'Marital status',
    kind: 'ENUM',
    patterns: [/marital\s*status/i],
  },
  // ---- Company-specific essays. Generated per application, never reused. ----
  {
    key: 'essay.why_company',
    prompt: 'Why do you want to work here?',
    kind: 'TEXT',
    patterns: [/why (do you want to|are you interested in) (join|work)/i, /why (this company|us|\w+)\?/i,
               /what (excites|interests) you about/i],
    perCompany: true,
  },
  {
    key: 'essay.why_role',
    prompt: 'Why are you a good fit for this role?',
    kind: 'TEXT',
    patterns: [/why (are you|do you think you).*(good |great |strong )?fit/i, /what makes you a (good|strong) candidate/i],
    perCompany: true,
  },
  {
    key: 'essay.cover_letter',
    prompt: 'Cover letter',
    kind: 'TEXT',
    patterns: [/cover\s*letter/i, /motivation letter/i],
    perCompany: true,
  },
  {
    key: 'essay.additional_info',
    prompt: 'Anything else you would like us to know?',
    kind: 'TEXT',
    patterns: [/additional information/i, /anything else/i, /other comments/i, /^comments/i],
    perCompany: true,
  },
  { key: 'file.resume', prompt: 'Resume / CV', kind: 'TEXT', patterns: [/^resume/i, /^cv$/i, /resume\s*\/\s*cv/i, /upload.*resume/i] },
];

const INDEX = new Map(CANONICAL_QUESTIONS.map((q) => [q.key, q]));
export const getCanonical = (key: string) => INDEX.get(key);

/**
 * Check if field options indicate this is a demographic category field.
 *
 * "Category" is ambiguous - it can mean job category (Fresher/Experienced) or
 * social category/caste (OBC/SC/ST/EWS). Only treat it as demographic when
 * the options include caste-related values.
 */
export function isDemographicCategoryByOptions(options?: { label: string }[]): boolean {
  if (!options || options.length === 0) return false;
  const lowerLabels = options.map((o) => o.label.toLowerCase());
  return lowerLabels.some((l) =>
    /\b(obc|sc|st|ews|general|unreserved|open|ur)\b/i.test(l) &&
    !/\b(fresher|experienced|entry|mid|senior|lead|manager|intern)\b/i.test(l)
  );
}

/**
 * Check if field options indicate this is a religion field.
 */
export function isReligionByOptions(options?: { label: string }[]): boolean {
  if (!options || options.length === 0) return false;
  const lowerLabels = options.map((o) => o.label.toLowerCase());
  return lowerLabels.some((l) =>
    /\b(hindu|muslim|christian|sikh|buddhist|jain|pars|other)\b/i.test(l)
  );
}

/**
 * Check if field options indicate this is a disability field.
 */
export function isDisabilityByOptions(options?: { label: string }[]): boolean {
  if (!options || options.length === 0) return false;
  const lowerLabels = options.map((o) => o.label.toLowerCase());
  return lowerLabels.some((l) =>
    /\b(disabled|disability|yes|no|pwd|person with disability)\b/i.test(l)
  );
}

/**
 * Match a raw form label to a canonical question.
 * Returns the highest-priority match; order in CANONICAL_QUESTIONS is
 * significant (more specific questions come first within a topic).
 */
export function matchCanonical(label: string, options?: { label: string }[]): CanonicalQuestion | undefined {
  const text = label.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  for (const q of CANONICAL_QUESTIONS) {
    // Check if any positive pattern matches
    let positiveMatch = false;
    for (const p of q.patterns) {
      // Regexes are shared module state; reset lastIndex defensively.
      p.lastIndex = 0;
      if (p.test(text)) {
        positiveMatch = true;
        break;
      }
    }

    // If no positive pattern matches, skip this question
    if (!positiveMatch) continue;

    // Special handling for demographic.category: check options to disambiguate
    if (q.key === 'demographic.category' && !isDemographicCategoryByOptions(options)) {
      positiveMatch = false;
      continue;
    }

    // Check if any negative pattern matches (negative guardrails)
    if (q.negativePatterns) {
      for (const np of q.negativePatterns) {
        // Regexes are shared module state; reset lastIndex defensively.
        np.lastIndex = 0;
        if (np.test(text)) {
          // Negative pattern matched - disqualify this match
          positiveMatch = false;
          break;
        }
      }
    }

    // Return this question if positive match and no negative pattern disqualified it
    if (positiveMatch) return q;
  }
  return undefined;
}
