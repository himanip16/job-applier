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
import { logger } from '../../../lib/logger.js';
import { autoApplyLeads } from '../../../automation/autoApply.js';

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
  logger.info(
    { profileId, leadId, requiresReview: actualRequiresReview, writeCoverLetter, manual, fastMode },
    '[apply] Preparing application',
  );

  // ========== READ-ONLY CHECKS (no side effects) ==========

  // 1. Validate profile before proceeding
  const validation = await validateProfile(profileId);
  if (!validation.valid) {
    logger.warn({ profileId, leadId, missing: validation.missing }, '[apply] Profile incomplete; refusing to prepare');
    return { code: 400, error: `Profile incomplete: ${validation.missing.join(', ')}`, reasonCode: 'PROFILE_INCOMPLETE' };
  }

  // 2. Fetch lead and verify ownership
  const lead = await prisma.jobLead.findUnique({
    where: { id: leadId },
  });
  if (!lead || lead.profileId !== profileId) {
    logger.warn({ profileId, leadId }, '[apply] Lead not found or not owned by this profile');
    return { code: 404, error: 'Not found', reasonCode: 'NOT_FOUND' };
  }
  logger.info(
    { profileId, leadId, title: lead.title, company: lead.companyName, score: lead.score, ats: lead.ats, url: lead.url },
    '[apply] Lead loaded',
  );

  // 3. Check for existing application (DB status guard against re-queueing)
  const existingApp = await prisma.application.findFirst({
    where: {
      profileId,
      job: { url: lead.url },
    },
    select: { id: true, status: true, submittedAt: true },
  });

  if (existingApp) {
    logger.info({ profileId, leadId, applicationId: existingApp.id, status: existingApp.status, submittedAt: existingApp.submittedAt }, '[apply] An application already exists for this job');
    // Only allow reset from FAILED or CANCELLED to prevent double-submission
    if (existingApp.status === 'SUBMITTED') {
      logger.warn({ profileId, applicationId: existingApp.id }, '[apply] Already applied; refusing');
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
        logger.info({ profileId, applicationId: existingApp.id }, '[apply] Application is already running; returning it');
        return { applicationId: existingApp.id, alreadyRunning: true };
      }
      // Otherwise block re-queueing
      logger.warn({ profileId, applicationId: existingApp.id, status: existingApp.status }, '[apply] Application is active but not running; refusing to re-queue');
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
    logger.info({ profileId, applicationId: existingApp.id, status: existingApp.status }, '[apply] Existing application is retryable; continuing');
  }

  // 4. Check for scheduled interviews at the same company
  const interviewCheck = await hasScheduledInterview(profileId, lead.companyName);
  if (interviewCheck.hasInterview) {
    logger.info({ profileId, leadId, company: lead.companyName, applicationId: interviewCheck.applicationId }, '[apply] Interview already scheduled at this company; refusing');
    return {
      code: 409,
      error: 'You already have a scheduled interview at this company.',
      reasonCode: 'INTERVIEW_SCHEDULED',
      existingApplicationId: interviewCheck.applicationId,
      scheduledAt: interviewCheck.scheduledAt,
    };
  }

  // 5. Run comprehensive validation checks (only enforced for bulk apply, manual can override)
  logger.debug({ profileId, leadId, manual }, '[apply] Running eligibility validation');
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
    logger.warn(
      { profileId, leadId, dryRun: eligibilityCheck.isDryRun, failures: failures.map((f) => ({ category: f.category, reason: f.reason })) },
      '[apply] Eligibility validation failed; refusing',
    );
    return {
      code: 400,
      error: `Application validation failed: ${failures.map((f) => f.reason).join('; ')}`,
      reasonCode: 'VALIDATION_FAILED',
    };
  }
  logger.info({ profileId, leadId, dryRun: eligibilityCheck.isDryRun, checks: eligibilityCheck.results.length }, '[apply] Eligibility validation passed');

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
      logger.warn({ profileId, leadId, code: claim.code, reason: claim.reason }, '[apply] Could not claim the lead');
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
    logger.info({ profileId, leadId }, '[apply] Lead claimed');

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
    logger.info({ profileId, leadId, jobId: job.id, ats: adapter.id }, '[apply] Job record ready');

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
    logger.info(
      { profileId, leadId, applicationId: application.id, jobId: job.id, requiresReview: actualRequiresReview, writeCoverLetter },
      '[apply] Application created/reset to QUEUED',
    );

    // 9. Update lead status
    await tx.jobLead.update({
      where: { id: lead.id },
      // Processing (Saved with a run attached), not Applied: the run has only
      // started. syncLead moves it on when the run ends.
      data: { status: 'SHORTLISTED', applicationId: application.id, decidedAt: new Date() },
    });
    logger.debug({ profileId, leadId, applicationId: application.id }, '[apply] Lead marked SHORTLISTED');

    // 10. Learn from decision (after commit, so it doesn't block the transaction)
    // Note: learnFromDecision is called outside the transaction to avoid blocking
    return { applicationId: application.id };
  });

  if ('code' in result) {
    logger.warn({ profileId, leadId, code: result.code, reasonCode: 'reasonCode' in result ? result.reasonCode : undefined }, '[apply] Preparation failed');
  } else {
    logger.info({ profileId, leadId, applicationId: result.applicationId }, '[apply] Application prepared successfully');
  }

  // Learn from decision after successful transaction (fire and forget to not block response)
  if (!('code' in result)) {
    logger.debug({ profileId, leadId }, '[apply] Recording decision feedback');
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
  logger.info({ profileId, leads: leadIds.length, batchSize: BATCH_SIZE }, '[apply] Auto-apply starting');

  // Process in batches of ~5 for parallelism
  for (let i = 0; i < leadIds.length; i += BATCH_SIZE) {
    const batch = leadIds.slice(i, i + BATCH_SIZE);
    const batchNumber = Math.floor(i / BATCH_SIZE) + 1;
    const batchCount = Math.ceil(leadIds.length / BATCH_SIZE);
    logger.info({ profileId, batch: batchNumber, batchCount, size: batch.length, queued, failed }, '[apply] Processing auto-apply batch');
    const results = await Promise.allSettled(
      batch.map(async (leadId) => {
        logger.debug({ profileId, leadId }, '[apply] Auto-apply preparing lead');
        const prepared = await prepareApplication(profileId, leadId, {
          requiresReview: false,
          writeCoverLetter: false,
          manual: false,
          fastMode: true,
        });

        // Skip if error or already running
        if ('code' in prepared || prepared.alreadyRunning) {
          logger.info(
            { profileId, leadId, code: 'code' in prepared ? prepared.code : undefined, reasonCode: 'code' in prepared ? prepared.reasonCode : undefined, alreadyRunning: 'code' in prepared ? undefined : prepared.alreadyRunning },
            '[apply] Auto-apply skipped lead',
          );
          return { success: false };
        }

        // Enqueue without tailoring for speed
        logger.info({ profileId, leadId, applicationId: prepared.applicationId }, '[apply] Auto-apply enqueuing application');
        await enqueue(prepared.applicationId, { tailor: false });
        return { success: true };
      }),
    );

    // Count results
    let batchQueued = 0;
    let batchFailed = 0;
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value.success) {
        queued++;
        batchQueued++;
      } else {
        failed++;
        batchFailed++;
        if (result.status === 'rejected') {
          logger.error({ profileId, error: result.reason }, '[apply] Auto-apply batch item rejected');
        }
      }
    }
    logger.info({ profileId, batch: batchNumber, batchQueued, batchFailed, queued, failed }, '[apply] Auto-apply batch finished');
  }

  logger.info({ profileId, queued, failed, total: leadIds.length }, '[apply] Auto-apply finished');
  return { queued, failed };
}
