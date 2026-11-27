/**
 * Shared constants between client and server.
 *
 * These values must stay in sync to avoid UI/data mismatches.
 * Keep this file focused on things that both sides need to agree on.
 */

/**
 * Score thresholds for job matching bands.
 *
 * These are used both for:
 * - Server: computing strongMatches count
 * - Client: displaying score badges with color bands
 */
export const SCORE_THRESHOLDS = {
  /** Minimum score for a "strong" match (70 or higher) */
  STRONG: 70,
  /** Minimum score for "mid" band display */
  MID: 45,
} as const;

/**
 * Compute the display band for a score.
 *
 * Returns 'high' for scores >= 70, 'mid' for >= 45, 'low' otherwise.
 */
export function getScoreBand(score: number): 'high' | 'mid' | 'low' {
  if (score >= SCORE_THRESHOLDS.STRONG) return 'high';
  if (score >= SCORE_THRESHOLDS.MID) return 'mid';
  return 'low';
}
