import { normalizeLabel, tokenize } from '@ja/shared';
import { randomUUID } from 'node:crypto';
import { prisma, Prisma } from '../lib/db.js';
import { jobTerms, countable, type ScorableJob } from './featureExtraction.js';

/**
 * Stop terms that should not be learned or counted.
 * Imported from featureExtraction to avoid duplication.
 */
const STOP_TERMS = new Set([
  'engineer', 'engineering', 'senior', 'staff', 'lead', 'principal', 'developer',
  'software', 'team', 'work', 'working', 'role', 'job', 'company', 'experience',
  'years', 'strong', 'looking', 'join', 'help', 'build', 'building', 'new',
  'not', 'no', 'nope', 'thanks', 'really', 'just', 'want', 'wanted', 'like',
  'need', 'much', 'too', 'very', 'quite', 'bit', 'sort', 'kind', 'thing',
  'day', 'days', 'week', 'weeks', 'month', 'months', 'time', 'times',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'location', 'wrong', 'already', 'applied', 'elsewhere', 'type',
  'span', 'div', 'nbsp', 'href', 'strong', 'em', 'ul', 'ol', 'li', 'br', 'img',
  'style', 'class', 'rsquo', 'lsquo', 'ldquo', 'rdquo', 'amp', 'quot', 'apos',
  'font', 'color', 'align', 'width', 'height', 'padding', 'margin', 'border',
  'props', 'data', 'html', 'body', 'src', 'alt', 'utm', 'gh', 'jid',
  'across', 'other', 'others', 'high', 'highly', 'through', 'within', 'including', 'include',
  'ensure', 'also', 'well', 'based', 'related', 'using', 'use', 'used', 'make', 'able',
  'ability', 'may', 'must', 'will', 'can', 'our', 'your', 'their', 'etc', 'via', 'per',
  'more', 'most', 'best', 'great', 'good', 'key', 'level', 'low', 'every', 'each', 'into',
  'application', 'applications', 'architecture', 'api', 'apis', 'service', 'services',
  'technology', 'technologies', 'technical', 'management', 'manage', 'business', 'solution',
  'solutions', 'customer', 'customers', 'teams', 'skills', 'skill', 'operations', 'while',
  'environment', 'requirements', 'responsibilities', 'knowledge', 'understanding', 'support',
  'development', 'develop', 'process', 'processes', 'product', 'products', 'quality', 'tools',
  'project', 'projects', 'global', 'world', 'people', 'opportunity', 'position', 'candidate',
  'qualifications', 'preferred', 'plus', 'excellent', 'communication', 'collaborate',
  'collaboration', 'stakeholders', 'deliver', 'delivery', 'drive', 'impact', 'problems',
  'solve', 'systems', 'system', 'design', 'implementation', 'implement', 'features', 'feature',
  'disability', 'disabilities', 'disabled', 'veteran', 'veterans', 'gender', 'race', 'ethnicity',
  'ethnic', 'religion', 'religious', 'orientation', 'sexual', 'sex', 'national', 'origin',
  'equal', 'employer', 'accommodation', 'accommodations', 'protected', 'status', 'marital',
  'pregnancy', 'age', 'identity', 'expression', 'live', 'lives', 'living',
  'dedicated', 'passionate', 'growth', 'grow', 'exciting', 'fast', 'paced', 'innovative',
  'driven', 'committed', 'mission', 'culture', 'opportunities', 'growing', 'dynamic',
]);

/**
 * Load learned preference signals for a profile.
 */
export async function loadSignals(profileId: string): Promise<Map<string, number>> {
  const rows = await prisma.preferenceSignal.findMany({ where: { profileId } });
  // Filter on the way out as well as on the way in. Terms banned after they
  // were already learned would otherwise keep scoring for ever, and a stored
  // weight on "span" is not something anyone can see to delete.
  return new Map(rows.filter((r) => countable(r.term)).map((r) => [r.term, r.weight]));
}

/**
 * Fold one decision into the lexical model.
 *
 * Weights move by a decaying step, so the fortieth rejection nudges rather than
 * lurches, and a single mis-click cannot poison a term. Terms are clamped so
 * nothing becomes an absolute veto - that is the model pass's job, not a bag of
 * words'.
 */
export async function learnFromDecision(args: {
  profileId: string;
  job: ScorableJob;
  accepted: boolean;
  /** The candidate's own words, when they gave a reason. */
  reason?: string;
}): Promise<{ moved: string[] }> {
  const terms = jobTerms(args.job).slice(0, 30);

  // A stated reason is far better evidence than the whole posting, because it
  // isolates *what* was wrong. Terms named in the reason move twice as far.
  const reasonTerms = new Set(
    args.reason ? tokenize(normalizeLabel(args.reason)).filter((t) => !STOP_TERMS.has(t)) : [],
  );

  const direction = args.accepted ? 1 : -1;
  const moved = [...reasonTerms];
  const steps = new Map(terms.map(term => [term, reasonTerms.has(term) ? 1.0 : 0.35]));
  for (const term of reasonTerms) if (!steps.has(term)) steps.set(term, 1.2);
  if (!steps.size) return { moved: [] };

  // One database round trip instead of a read and write for every term. The
  // conflict expression uses the locked row, so simultaneous decisions cannot
  // overwrite each other's evidence. Stable term order avoids lock inversions.
  const values = [...steps].sort(([a], [b]) => a.localeCompare(b)).map(([term, step]) =>
    Prisma.sql`(${randomUUID()}, ${args.profileId}, ${term}, ${direction * step}, 1, 'LEXICAL', NOW())`,
  );
  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO preference_signals (id, "profileId", term, weight, evidence, origin, "updatedAt")
    VALUES ${Prisma.join(values)}
    ON CONFLICT ("profileId", term) DO UPDATE SET
      weight = LEAST(4.0, GREATEST(-4.0,
        preference_signals.weight + EXCLUDED.weight / SQRT(preference_signals.evidence + 1.0))),
      evidence = preference_signals.evidence + 1,
      "updatedAt" = NOW()
  `);
  return { moved };
}
