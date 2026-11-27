import { prisma } from '../lib/db.js';
import type { ValidationResult } from './validation/types.js';

/**
 * Record validation results in the database.
 */
export async function recordValidationResults(
  profileId: string,
  jobId: string | undefined,
  leadId: string | undefined,
  applicationId: string | undefined,
  results: ValidationResult[],
): Promise<void> {
  await prisma.validationResult.createMany({
    data: results.map((r) => ({
      profileId,
      jobId,
      leadId,
      applicationId,
      category: r.category,
      passed: r.passed,
      reason: r.reason,
      context: r.context as any,
    })),
  });
}
