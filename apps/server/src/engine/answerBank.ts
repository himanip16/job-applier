import { prisma, type Answer, type Prisma } from '../lib/db.js';
import {
  normalizeLabel,
  vectorize,
  cosine,
  optionsCompatible,
  type SparseVector,
  type FieldOption,
} from '@ja/shared';
import { matchOption } from './optionMatch.js';

export interface BankMatch {
  answer: Answer;
  similarity: number;
  how: 'CANONICAL' | 'EXACT' | 'FUZZY';
}

/**
 * Check if a stored answer value can be mapped onto the current field's options.
 * This is stricter than optionsCompatible - it validates the actual stored value,
 * not just that the option sets overlap.
 */
function valueMappableToOptions(
  storedValue: unknown,
  storedOptions: FieldOption[] | null,
  incomingOptions: FieldOption[] | undefined,
  fieldLabel?: string,
): boolean {
  // Free text fields or fields without options can accept anything
  if (!incomingOptions || incomingOptions.length === 0) return true;
  if (!storedOptions || storedOptions.length === 0) return true;

  // For boolean or simple text values, try to map them
  const values = Array.isArray(storedValue) ? storedValue : [storedValue];
  for (const v of values) {
    if (typeof v !== 'string') continue;
    // Try to match this value against the incoming options
    const match = matchOption(v, incomingOptions, fieldLabel);
    // If we can't find a match with score >= 0.7, the value isn't mappable
    if (!match || match.score < 0.7) return false;
  }
  return true;
}

/**
 * Look up a previously-given answer.
 *
 * Three tiers, strongest first:
 *  1. canonical key - the rule layer already identified this as a known
 *     question, so any stored answer under that key applies regardless of
 *     wording.
 *  2. exact normalised label - the same question, verbatim.
 *  3. fuzzy - lexically similar label above `threshold`.
 *
 * Every tier additionally requires option-set compatibility, so a "Yes" given
 * to a yes/no question is never silently reused on a five-way dropdown.
 */
export async function findAnswer(args: {
  profileId: string;
  canonicalKey?: string;
  label: string;
  options?: FieldOption[];
  companyKey?: string;
  threshold: number;
  reuseKey?: string;
}): Promise<BankMatch | null> {
  const normalized = normalizeLabel(args.label);

  // Per-company answers only match within the same company.
  const scopeFilter: Prisma.AnswerWhereInput = {
    OR: [{ scope: 'GLOBAL' }, { scope: 'PER_COMPANY', companyKey: args.companyKey ?? ' ' }],
  };

  if (args.reuseKey) {
    const answer = await prisma.answer.findFirst({
      where: { profileId: args.profileId, canonicalKey: args.reuseKey, source: 'USER' },
      orderBy: { updatedAt: 'desc' },
    });
    if (answer) return { answer, similarity: 1, how: 'EXACT' };
    // Context-bound answers (including essays) cannot fall back to an older
    // global/company-only entry and escape the job boundary.
    if (JSON.parse(args.reuseKey.slice('shared:'.length))[4]?.length) return null;
  }
  // Shared answers carry a complete question identity. Never bypass its
  // company, help text, country or option boundaries through fuzzy fallback.
  const legacy = (a: Answer) => !a.canonicalKey?.startsWith('shared:');

  const exactOnly = args.canonicalKey?.startsWith('work_auth.') || /authori[sz]|right to work|sponsor|visa/i.test(args.label);
  if (args.canonicalKey && !exactOnly) {
    const hits = await prisma.answer.findMany({
      where: { profileId: args.profileId, canonicalKey: args.canonicalKey, ...scopeFilter },
      orderBy: [{ source: 'asc' }, { updatedAt: 'desc' }],
    });
    const usable = hits.find((a) =>
      legacy(a) &&
      optionsCompatible(a.options as FieldOption[] | null, args.options) &&
      valueMappableToOptions(a.value, a.options as FieldOption[] | null, args.options, args.label)
    );
    if (usable) return { answer: usable, similarity: 1, how: 'CANONICAL' };
  }

  const exact = await prisma.answer.findMany({
    where: { profileId: args.profileId, normalizedLabel: normalized, ...scopeFilter },
    orderBy: [{ updatedAt: 'desc' }],
  });
  const sameWording = exact.filter((a) => legacy(a));
  const usableExact = sameWording.find((a) => optionsCompatible(a.options as FieldOption[] | null, args.options));
  if (usableExact) return { answer: usableExact, similarity: 1, how: 'EXACT' };
  if (exactOnly) return null;
  // The same question with a different option set (a new employer's dropdown
  // has other entries). Only return it if the stored value can be mapped onto
  // the new options. This prevents returning "Samsara Careers Site" for PayPal
  // where that option doesn't exist.
  if (sameWording.length) {
    const best = sameWording[0]!;
    if (valueMappableToOptions(best.value, best.options as FieldOption[] | null, args.options, args.label)) {
      return { answer: best, similarity: 0.9, how: 'EXACT' };
    }
  }

  // Fuzzy: brute-force cosine over the profile's bank. An individual's bank is
  // a few hundred rows at most, so this needs no vector index or second
  // datastore to stay well under a millisecond.
  const all = await prisma.answer.findMany({
    where: { profileId: args.profileId, ...scopeFilter },
  });
  const target = vectorize(args.label);
  let best: BankMatch | null = null;
  for (const a of all) {
    if (!legacy(a)) continue;
    if (!optionsCompatible(a.options as FieldOption[] | null, args.options)) continue;
    // Additionally validate that the stored value can be mapped onto the new options
    if (!valueMappableToOptions(a.value, a.options as FieldOption[] | null, args.options, args.label)) continue;
    const sim = cosine(target, a.vector as SparseVector);
    if (sim >= args.threshold && (!best || sim > best.similarity)) {
      best = { answer: a, similarity: sim, how: 'FUZZY' };
    }
  }
  return best;
}

/**
 * Write an answer into the bank. USER-sourced answers overwrite anything the
 * machine previously guessed for the same key; machine answers never overwrite
 * a human one.
 */
export async function rememberAnswer(args: {
  profileId: string;
  canonicalKey?: string;
  rawLabel: string;
  value: unknown;
  displayValue: string;
  fieldKind: Answer['fieldKind'];
  options?: FieldOption[];
  source: Answer['source'];
  confidence: number;
  scope?: Answer['scope'];
  companyKey?: string;
}): Promise<Answer> {
  const normalizedLabel = normalizeLabel(args.rawLabel);
  const vector = vectorize(args.rawLabel) as unknown as Prisma.InputJsonValue;

  const scope = args.scope ?? 'GLOBAL';
  // companyKey scopes identity only for PER_COMPANY answers. Including it for
  // GLOBAL ones splits a single answer into one row per employer.
  const companyKey = scope === 'PER_COMPANY' ? (args.companyKey ?? null) : null;

  const existing = await prisma.answer.findFirst({
    where: {
      profileId: args.profileId,
      ...(args.canonicalKey ? { canonicalKey: args.canonicalKey } : { normalizedLabel }),
      scope,
      companyKey,
    },
  });

  if (existing) {
    // A human's answer is the ground truth; never let a later guess clobber it.
    if (existing.source === 'USER' && args.source !== 'USER') return existing;
    return prisma.answer.update({
      where: { id: existing.id },
      data: {
        rawLabel: args.rawLabel,
        normalizedLabel,
        vector,
        value: args.value as Prisma.InputJsonValue,
        displayValue: args.displayValue,
        fieldKind: args.fieldKind,
        options: (args.options ?? undefined) as Prisma.InputJsonValue | undefined,
        source: args.source,
        confidence: args.confidence,
      },
    });
  }

  return prisma.answer.create({
    data: {
      profileId: args.profileId,
      canonicalKey: args.canonicalKey ?? null,
      rawLabel: args.rawLabel,
      normalizedLabel,
      vector,
      value: args.value as Prisma.InputJsonValue,
      displayValue: args.displayValue,
      fieldKind: args.fieldKind,
      options: (args.options ?? undefined) as Prisma.InputJsonValue | undefined,
      source: args.source,
      confidence: args.confidence,
      scope,
      companyKey,
    },
  });
}

export async function noteAnswerUsed(id: string): Promise<void> {
  await prisma.answer.update({
    where: { id },
    data: { timesUsed: { increment: 1 }, lastUsedAt: new Date() },
  });
}
