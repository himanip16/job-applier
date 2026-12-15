/**
 * Run guard to prevent concurrent operations per profile.
 *
 * IMPORTANT: Uses in-memory tracking for single-instance deployments.
 * This WILL NOT work across processes - the API server and standalone worker
 * can each take the lock independently. For multi-instance deployments, this
 * should be replaced with Postgres advisory locks or a database-backed status row.
 *
 * Example Postgres advisory lock replacement:
 * const lockId = `pg_try_advisory_xact_lock(hash(profileId))`;
 * or use a database row with a unique constraint on (profileId, operation).
 */

const active = new Map<string, string>(); // profileId -> operation

/**
 * Execute an operation exclusively for a profile.
 *
 * Throws an error if another operation is already running for the profile.
 *
 * @param profileId - The profile ID
 * @param operation - The operation name (for error messages)
 * @param fn - The function to execute
 * @returns The result of the function
 */
export async function exclusive<T>(
  profileId: string,
  operation: string,
  fn: () => Promise<T>,
): Promise<T> {
  if (active.has(profileId)) {
    const currentOperation = active.get(profileId);
    throw new Error(
      `A ${currentOperation} is already running for this profile. Please wait for it to complete before starting ${operation}.`,
    );
  }

  active.set(profileId, operation);
  try {
    return await fn();
  } finally {
    active.delete(profileId);
  }
}

/**
 * Check if an operation is currently running for a profile.
 */
export function isRunning(profileId: string): boolean {
  return active.has(profileId);
}

/**
 * Get the current operation for a profile.
 */
export function getCurrentOperation(profileId: string): string | undefined {
  return active.get(profileId);
}
