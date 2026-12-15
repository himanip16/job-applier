/**
 * Application preparation service.
 *
 * This module handles the business logic for preparing applications,
 * including validation, claiming leads, and database transactions.
 */

import { prisma } from '../../../lib/db.js';
import { claimLeadForApplication, hasScheduledInterview, validateProfile } from '../../../engine/applicationReliability.js';
import { validateApplicationEligibility } from '../../../engine/validation/index.js';
import { learnFromDecision } from '../../../discovery/scoring.js';
import { adapterFor } from '../../../ats/registry.js';
import { activeRuns } from '../../../engine/queue.js';
import { enqueue } from '../../../engine/queue.js';

export interface PrepareApplicationOptions {
  requiresReview?: boolean;
  writeCoverLetter: boolean;
  manual?: boolean;
  fastMode?: boolean;
}

export interface PrepareApplicationSuccess {
  applicationId: string;
  alreadyRunning?: boolean;
}

export interface PrepareApplicationError {
  code: number;
  error: string;
  /** Stable machine-readable reason, so callers never match on `error` text. */
  reasonCode?: string;
  applicationId?: string;
  submittedAt?: Date | null;
  existingApplicationId?: string;
  scheduledAt?: Date;
}

export type PrepareApplicationResult = PrepareApplicationSuccess | PrepareApplicationError;

/**
 * Turn a lead into a QUEUED application, without starting it.
 *
 * Ordering: read-only checks first, claim last, all writes in transaction.
 *
 * @param profileId - The profile ID
 * @param leadId - The lead ID
 * @param opts - Options for application preparation
 * @returns Either a success result with application ID, or an error with status code
 */
export async function prepareApplication(
  profileId: string,
  leadId: string,
  opts: PrepareApplicationOptions,
): Promise<PrepareApplicationResult> {
  const { requiresReview, writeCoverLetter, manual = true, fastMode = false } = opts;
  // In fast mode, default to no review for speed
  const actualRequiresReview = requiresReview ?? !fastMode;

  // ========== READ-ONLY CHECKS (no side effects) ==========

  // 1. Validate profile before proceeding
  const validation = await validateProfile(profileId);
  if (!validation.valid) {
    return { code: 400, error: `Profile incomplete: ${validation.missing.join(', ')}`, reasonCode: 'PROFILE_INCOMPLETE' };
  }

  // 2. Fetch lead and verify ownership
  const lead = await prisma.jobLead.findUnique({
    where: { id: leadId },
  });
  if (!lead || lead.profileId !== profileId) {
    return { code: 404, error: 'Not found', reasonCode: 'NOT_FOUND' };
  }

  // 3. Check for existing application (DB status guard against re-queueing)
  const existingApp = await prisma.application.findFirst({
    where: {
      profileId,
      job: { url: lead.url },
    },
    select: { id: true, status: true, submittedAt: true },
  });

  if (existingApp) {
    // Only allow reset from FAILED or CANCELLED to prevent double-submission
    if (existingApp.status === 'SUBMITTED') {
      return {
        code: 409,
        error: 'You already applied to this job.',
        reasonCode: 'ALREADY_APPLIED',
        applicationId: existingApp.id,
        submittedAt: existingApp.submittedAt,
      };
    }
    // Active or in-progress applications cannot be re-queued
    const ACTIVE_STATUSES = new Set(['QUEUED', 'PREPARING', 'FILLING', 'NEEDS_INPUT', 'REVIEW', 'SUBMITTING', 'NEEDS_HUMAN']);
    if (ACTIVE_STATUSES.has(existingApp.status)) {
      // If it's actively running, return the existing application
      if (activeRuns().includes(existingApp.id)) {
        return { applicationId: existingApp.id, alreadyRunning: true };
      }
      // Otherwise block re-queueing
      return {
        code: 409,
        error: `Application already exists with status: ${existingApp.status}. Only FAILED or CANCELLED applications can be retried.`,
        reasonCode:
          existingApp.status === 'NEEDS_HUMAN'
            ? 'NEEDS_HUMAN'
            : existingApp.status === 'NEEDS_INPUT'
              ? 'NEEDS_INPUT'
              : existingApp.status === 'REVIEW'
                ? 'WAITING_REVIEW'
                : 'IN_PROGRESS',
        applicationId: existingApp.id,
      };
    }
  }

  // 4. Check for scheduled interviews at the same company
  const interviewCheck = await hasScheduledInterview(profileId, lead.companyName);
  if (interviewCheck.hasInterview) {
    return {
      code: 409,
      error: 'You already have a scheduled interview at this company.',
      reasonCode: 'INTERVIEW_SCHEDULED',
      existingApplicationId: interviewCheck.applicationId,
      scheduledAt: interviewCheck.scheduledAt,
    };
  }

  // 5. Run comprehensive validation checks (only enforced for bulk apply, manual can override)
  const eligibilityCheck = await validateApplicationEligibility(
    profileId,
    {
      url: lead.url,
      company: lead.companyName,
      title: lead.title,
      location: lead.location,
      descriptionText: lead.descriptionText,
      workMode: lead.remote ? 'REMOTE' : undefined,
    },
    leadId,
    undefined,
    manual, // skipValidation only for manual applications
  );

  if (!eligibilityCheck.allPassed) {
    const failures = eligibilityCheck.results.filter((r) => !r.passed);
    return {
      code: 400,
      error: `Application validation failed: ${failures.map((f) => f.reason).join('; ')}`,
      reasonCode: 'VALIDATION_FAILED',
    };
  }

  // ========== TRANSACTIONAL WRITES (claim last, all atomic) ==========

  // Extract lead data before transaction for learnFromDecision after commit
  const leadData = {
    title: lead.title,
    descriptionText: lead.descriptionText ?? '',
    location: lead.location ?? undefined,
  };

  const result = await prisma.$transaction(async (tx) => {
    // 6. Atomically claim the lead to prevent race conditions
    const claim = await claimLeadForApplication(profileId, leadId);
    if (!claim.success) {
      if (claim.reason?.includes('Already applied')) {
        // Find the existing application (may have been created by another process)
        const existing = await tx.application.findFirst({
          where: {
            profileId,
            job: { url: lead.url },
          },
          select: { id: true, status: true, submittedAt: true },
        });
        if (existing?.status === 'SUBMITTED') {
          return {
            code: 409,
            error: 'You already applied to this job.',
            reasonCode: 'ALREADY_APPLIED',
            applicationId: existing.id,
            submittedAt: existing.submittedAt,
          };
        }
      }
      return { code: 409, error: claim.reason || 'Cannot apply to this job', reasonCode: claim.code };
    }

    // 7. Create or update job record
    const adapter = adapterFor(lead.url);
    const job = await tx.job.upsert({
      where: { url: lead.url },
      create: {
        url: lead.url,
        ats: adapter.id,
        company: lead.companyName,
        title: lead.title,
        location: lead.location,
        descriptionText: lead.descriptionText,
      },
      update: { descriptionText: lead.descriptionText ?? undefined },
    });

    // 8. Create or update application (only reset from FAILED/CANCELLED)
    const application = await tx.application.upsert({
      where: { profileId_jobId: { profileId, jobId: job.id } },
      create: { profileId, jobId: job.id, requiresReview: actualRequiresReview, writeCoverLetter },
      update: {
        // Only allow reset from FAILED or CANCELLED
        status: 'QUEUED',
        blockedReason: null,
        requiresReview: actualRequiresReview,
        writeCoverLetter,
      },
    });

    // 9. Update lead status
    await tx.jobLead.update({
      where: { id: lead.id },
      // Processing (Saved with a run attached), not Applied: the run has only
      // started. syncLead moves it on when the run ends.
      data: { status: 'SHORTLISTED', applicationId: application.id, decidedAt: new Date() },
    });

    // 10. Learn from decision (after commit, so it doesn't block the transaction)
    // Note: learnFromDecision is called outside the transaction to avoid blocking
    return { applicationId: application.id };
  });

  // Learn from decision after successful transaction (fire and forget to not block response)
  if (!('code' in result)) {
    void learnFromDecision({
      profileId,
      job: leadData,
      accepted: true,
    });
  }

  return result;
}

/**
 * Fast auto-apply for new leads from the poller.
 *
 * This bypasses HTTP routes and uses optimized settings for speed:
 * - requiresReview: false (no review step)
 * - writeCoverLetter: false (no cover letter generation)
 * - manual: false (enforce eligibility rules)
 * - fastMode: true (loose validation for optional fields)
 * - tailor: false (skip resume tailoring - use base resume)
 *
 * Runs ~5 applications in parallel for throughput.
 *
 * @param profileId - The profile ID
 * @param leadIds - Array of lead IDs to apply to
 * @returns Object with queued and failed counts
 */
export async function autoApply(
  profileId: string,
  leadIds: string[],
): Promise<{ queued: number; failed: number }> {
  const BATCH_SIZE = 5;
  let queued = 0;
  let failed = 0;

  // Process in batches of ~5 for parallelism
  for (let i = 0; i < leadIds.length; i += BATCH_SIZE) {
    const batch = leadIds.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(async (leadId) => {
        const prepared = await prepareApplication(profileId, leadId, {
          requiresReview: false,
          writeCoverLetter: false,
          manual: false,
          fastMode: true,
        });

        // Skip if error or already running
        if ('code' in prepared || prepared.alreadyRunning) {
          return { success: false };
        }

        // Enqueue without tailoring for speed
        await enqueue(prepared.applicationId, { tailor: false });
        return { success: true };
      }),
    );

    // Count results
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value.success) {
        queued++;
      } else {
        failed++;
      }
    }
  }

  return { queued, failed };
}
