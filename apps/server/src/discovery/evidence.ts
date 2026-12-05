export type ClaimState = 'yes' | 'no' | 'unknown';
export interface Claim {
  state: ClaimState;
  quote: string | null;
  sourceUrl: string;
  observedAt: string;
}
export interface PostingEvidence {
  sponsorship: Claim;
  relocation: Claim;
  requiresExistingAuthorization: Claim;
}

/** Conservative extraction: explicit negative evidence takes precedence. */
export function extractEvidence(text: string, sourceUrl: string, now = new Date()): PostingEvidence {
  const sentences = text.split(/(?<=[.!?])\s+|\n/).map(s => s.trim()).filter(Boolean);
  const claim = (yes: RegExp, no: RegExp): Claim => {
    const negative = sentences.find(s => no.test(s));
    const positive = sentences.find(s => yes.test(s) && !/\b(no|not|cannot|unable|unavailable|without)\b/i.test(s));
    return { state: negative ? 'no' : positive ? 'yes' : 'unknown', quote: negative ?? positive ?? null, sourceUrl, observedAt: now.toISOString() };
  };
  return {
    sponsorship: claim(
      /\b(visa sponsorship (?:is )?(?:available|offered|provided)|we (?:will |can |do )?sponsor (?:work |employment |visa|candidates)|will sponsor (?:a |your )?visa)\b/i,
      /\b(no (?:visa )?sponsorship|cannot sponsor|unable to sponsor|not (?:be )?able to sponsor|do(?:es)? not (?:offer|provide) (?:visa )?sponsorship|sponsorship (?:is )?not (?:available|offered|provided))\b/i,
    ),
    relocation: claim(
      /\b(relocation (?:assistance|support|package|costs|expenses) (?:is |are )?(?:available|provided|offered|paid|covered)|(?:provide|offer|pay for) relocation (?:assistance|support|costs|expenses))\b/i,
      /\b(no relocation|relocation (?:assistance |support |costs |expenses )?(?:is |are )?(?:not |un)(?:available|provided|offered|paid|covered)|do not (?:provide|offer) relocation)\b/i,
    ),
    requiresExistingAuthorization: claim(
      /\b(must (?:already )?(?:have|hold) (?:the )?(?:right|authorization|authorisation|permission) to work|must (?:already )?be (?:legally )?authori[sz]ed to work|existing (?:work authorization|right to work) (?:is )?required)\b/i,
      /\b(existing (?:work authorization|right to work) (?:is )?not required)\b/i,
    ),
  };
}
