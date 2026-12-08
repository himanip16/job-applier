import { SCORE_THRESHOLDS, getScoreBand } from '@ja/shared';

export { SCORE_THRESHOLDS, getScoreBand };

// For overview items (no scoreSource), use deepScored
export const isModelRead = (m: { scoreSource?: string | null; deepScored?: boolean }) =>
  m.scoreSource === 'MODEL' || !!m.deepScored;
