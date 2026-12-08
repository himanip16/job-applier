/** Why a lead came back unscored. The caller maps these to status codes. */
export type RescoreFailure = 'not-found' | 'no-description' | 'declined' | 'failed';

export interface RescoreOutcome {
  id: string;
  ok: boolean;
  /** The new blended score, when it worked. */
  score?: number;
  reason?: RescoreFailure;
  /** A sentence written for a person, when it did not. */
  error?: string;
}

export interface CleanupOptions {
  /** Only clean up leads older than this many days */
  olderThanDays?: number;
  /** Only clean up leads with this status */
  status?: 'NEW' | 'SHORTLISTED' | 'REJECTED' | 'APPLIED' | 'EXPIRED' | 'ALL';
  /** Only clean up leads with score below this threshold */
  maxScore?: number;
  /** Only clean up leads that haven't been deep scored */
  quickScoreOnly?: boolean;
  /** Dry run - don't actually delete, just report what would be deleted */
  dryRun?: boolean;
  /** Confirmation token required when dryRun is false */
  confirmToken?: string;
}

export interface CleanupResult {
  /** Number of leads that would be/were deleted */
  deleted: number;
  /** Breakdown by status */
  byStatus: Record<string, number>;
  /** Sample of lead titles that would be/were deleted */
  samples: string[];
  /** Whether this was a dry run */
  dryRun?: boolean;
  /** Confirmation token (returned in dry run, required for actual deletion) */
  confirmToken?: string;
}
