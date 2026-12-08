/**
 * Validation logic for lead operations.
 *
 * This module handles validation concerns for lead status transitions,
 * profile completeness, and application eligibility.
 */

/**
 * Valid status transitions for leads.
 *
 * Prevents invalid state changes like shortlisting an APPLIED lead (which
 * would move it back to Saved) or rejecting a lead with an active run.
 */
export const VALID_TRANSITIONS: Record<string, Set<string>> = {
  NEW: new Set(['SHORTLISTED', 'REJECTED', 'EXPIRED']),
  SHORTLISTED: new Set(['NEW', 'REJECTED', 'APPLIED', 'EXPIRED']),
  REJECTED: new Set(['NEW', 'SHORTLISTED']), // Allow unrejecting
  APPLIED: new Set(), // APPLIED is terminal - no transitions out
  EXPIRED: new Set(['NEW', 'SHORTLISTED', 'REJECTED']), // Can unexpire if reposted
};

/**
 * Check if a status transition is valid.
 */
export function canTransition(from: string, to: string): boolean {
  return VALID_TRANSITIONS[from]?.has(to) ?? false;
}
