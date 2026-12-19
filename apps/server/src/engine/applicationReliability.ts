import { prisma, type AppStatus } from '../lib/db.js';
import { config } from '../lib/config.js';
import { bus } from '../lib/events.js';
import { validateApplicationEligibility } from './validation/index.js';
import { isEmergencyKillSwitchActive } from './killSwitch.js';
import { logger } from '../lib/logger.js';

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Application reliability layer.
 *
 * Provides:
 * - Atomic lead claiming (prevents race conditions)
 * - Duplicate application prevention
 * - Company exclusion checks
 * - Location and work-mode validation
 * - Salary and experience validation
 * - Application budget tracking
 * - Retry policy with exponential backoff
 * - Dead-letter queue for permanently failed applications
 * - Job expiry detection
 * - Emergency kill switch check
 * - Interview-based company exclusion
 */

/**
 * Check if a profile has any scheduled interviews for a given company.
 *
 * Returns true if there are any scheduled (not cancelled/failed/passed) interviews
 * for applications to the same company.
 */
export async function hasScheduledInterview(
  profileId: string,
  companyName: string,
  tx?: Tx,
): Promise<{ hasInterview: boolean; applicationId?: string; scheduledAt?: Date }> {
  const db = tx ?? prisma;
  const scheduledRound = await db.interviewRound.findFirst({
    where: {
      application: {
        profileId,
        job: {
          company: {
            contains: companyName,
            mode: 'insensitive',
          },
        },
      },
      status: 'SCHEDULED',
    },
    select: {
      applicationId: true,
      scheduledAt: true,
    },
  });

  if (scheduledRound) {
    return {
      hasInterview: true,
      applicationId: scheduledRound.applicationId,
      scheduledAt: scheduledRound.scheduledAt ?? undefined,
    };
  }

  return { hasInterview: false };
}

/**
 * Claim a lead atomically for application.
 *
 * Uses optimistic concurrency control to prevent multiple processes from
 * claiming the same lead simultaneously. Returns false if the lead was already
 * claimed or cannot be claimed.
 */

// Reason text for a lead that already has an application, by that application's status.
function reasonForExisting(status: string): string {
  switch (status) {
    case 'SUBMITTED':
      return 'Already applied to this job';
    case 'NEEDS_INPUT':
      return 'Waiting for your answers. Open it on Runs to continue.';
    case 'NEEDS_HUMAN':
      return 'Needs your attention. Submit may already have been pressed; check for a confirmation before retrying.';
    case 'REVIEW':
      return 'Waiting for your review on Runs.';
    case 'QUEUED':
    case 'RUNNING':
    case 'SUBMITTING':
      return 'Already in progress';
    case 'FAILED':
    case 'CANCELLED':
      return 'A previous attempt did not finish. Retry it from Runs.';
    default:
      return 'An application for this job already exists';
  }
}

/**
 * A stable code for why an existing application blocks a new one, so callers
 * can branch on it without matching the wording above.
 */
function codeForExisting(status: string): string {
  switch (status) {
    case 'SUBMITTED':
      return 'ALREADY_APPLIED';
    case 'NEEDS_INPUT':
      return 'NEEDS_INPUT';
    case 'NEEDS_HUMAN':
      return 'NEEDS_HUMAN';
    case 'REVIEW':
      return 'WAITING_REVIEW';
    case 'QUEUED':
    case 'RUNNING':
    case 'SUBMITTING':
      return 'IN_PROGRESS';
    case 'FAILED':
    case 'CANCELLED':
      return 'RETRY_FROM_RUNS';
    default:
      return 'EXISTS';
  }
}

export async function claimLeadForApplication(
  profileId: string,
  leadId: string,
): Promise<{ success: boolean; reason?: string; code?: string; applicationId?: string }> {
  return prisma.$transaction((tx) => claimLeadInTransaction(tx, profileId, leadId));
}

/**
 * The claim itself, on a caller's transaction.
 *
 * Auto-apply needs the claim to happen under the same row lock as the daily
 * and per-run limit checks; opening a second transaction inside that one would
 * both break the guarantee and risk a lock-order cycle.
 */
export async function claimLeadInTransaction(
  tx: Tx,
  profileId: string,
  leadId: string,
): Promise<{ success: boolean; reason?: string; code?: string; applicationId?: string }> {
    const lead = await tx.jobLead.findUnique({
      where: { id: leadId },
      select: {
        id: true,
        status: true,
        applicationId: true,
        version: true,
        url: true,
        expiresAt: true,
      },
    });

    if (!lead) {
      return { success: false, reason: 'Lead not found', code: 'NOT_FOUND' };
    }

    // Check if lead belongs to this profile
    const ownedLead = await tx.jobLead.findFirst({
      where: { id: leadId, profileId },
    });
    if (!ownedLead) {
      return { success: false, reason: 'Lead does not belong to this profile', code: 'NOT_FOUND' };
    }

    // Check if already applied
    if (lead.status === 'APPLIED') {
      return { success: false, reason: 'Already applied to this job', code: 'ALREADY_APPLIED' };
    }
    if (lead.applicationId) {
      const existing = await tx.application.findUnique({
        where: { id: lead.applicationId },
        select: { status: true },
      });
      const status = existing?.status ?? 'UNKNOWN';
      return {
        success: false,
        reason: reasonForExisting(status),
        code: codeForExisting(status),
        applicationId: lead.applicationId,
      };
    }

    // Check if expired
    if (lead.expiresAt && lead.expiresAt < new Date()) {
      await tx.jobLead.update({
        where: { id: leadId },
        data: { status: 'EXPIRED' },
      });
      return { success: false, reason: 'Job posting has expired', code: 'EXPIRED' };
    }

    // Check if already claimed by another process (optimistic concurrency)
    if (lead.status !== 'NEW' && lead.status !== 'SHORTLISTED') {
      return { success: false, reason: 'Lead is not available for application', code: 'NOT_AVAILABLE' };
    }

    // Check company exclusions
    const excluded = await tx.companyExclusion.findFirst({
      where: {
        profileId,
        companyKey: ownedLead.companyName.toLowerCase().replace(/[^a-z0-9]/g, ''),
      },
    });
    if (excluded) {
      return { success: false, reason: `Company excluded: ${excluded.reason || 'No reason provided'}`, code: 'COMPANY_EXCLUDED' };
    }

    // Check for scheduled interviews at the same company
    const interviewCheck = await hasScheduledInterview(profileId, ownedLead.companyName, tx);
    if (interviewCheck.hasInterview) {
      return {
        success: false,
        reason: `Already has scheduled interview at this company (application: ${interviewCheck.applicationId})`,
        code: 'INTERVIEW_SCHEDULED',
      };
    }

    // Check emergency kill switch
    const killSwitchActive = await isEmergencyKillSwitchActive(tx);
    if (killSwitchActive) {
      return { success: false, reason: 'Emergency kill switch is active - all applications are blocked', code: 'KILL_SWITCH' };
    }

    // Update lead status atomically with version check
    const updated = await tx.jobLead.updateMany({
      where: {
        id: leadId,
        version: lead.version,
      },
      data: {
        status: 'SHORTLISTED',
        version: { increment: 1 },
      },
    });

    if (updated.count === 0) {
      return { success: false, reason: 'Lead was claimed by another process', code: 'CLAIMED' };
    }

    return { success: true };
}

/**
 * Check if an application can be created (duplicate prevention).
 *
 * Returns the existing application if one exists, or null if creation is allowed.
 */
export async function checkDuplicateApplication(
  profileId: string,
  jobUrl: string,
): Promise<{ exists: boolean; applicationId?: string; status?: string }> {
  const existing = await prisma.application.findFirst({
    where: {
      profileId,
      job: { url: jobUrl },
    },
    select: { id: true, status: true },
  });

  if (existing) {
    return { exists: true, applicationId: existing.id, status: existing.status };
  }

  return { exists: false };
}

/**
 * Schedule a retry for a failed application with exponential backoff.
 */
export async function scheduleRetry(applicationId: string, error: string): Promise<void> {
  const app = await prisma.application.findUnique({
    where: { id: applicationId },
    select: { retryCount: true, status: true, reconciliationRequired: true },
  });

  // Never retry anything that may already have been sent.
  const MAY_HAVE_SUBMITTED = new Set(['SUBMITTED', 'SUBMITTING', 'NEEDS_HUMAN']);
  if (!app || app.reconciliationRequired || MAY_HAVE_SUBMITTED.has(app.status)) {
    return;
  }

  if (app.retryCount >= config.maxApplicationRetries) {
    // Move to dead-letter queue
    await prisma.application.update({
      where: { id: applicationId },
      data: {
        deadLettered: true,
        deadLetterReason: `Max retries (${config.maxApplicationRetries}) exceeded. Last error: ${error}`,
        status: 'FAILED',
      },
    });
    return;
  }

  // Calculate exponential backoff: 2^retryCount * base_delay (min 5min, max 24h)
  const baseDelayMs = 5 * 60 * 1000; // 5 minutes
  const backoffMs = Math.min(baseDelayMs * Math.pow(2, app.retryCount), 24 * 60 * 60 * 1000);
  const nextRetryAt = new Date(Date.now() + backoffMs);

  await prisma.application.update({
    where: { id: applicationId },
    data: {
      retryCount: { increment: 1 },
      lastRetryAt: new Date(),
      nextRetryAt,
      status: 'QUEUED',
      blockedReason: null,
    },
  });
}

/**
 * Get applications ready for retry (nextRetryAt has passed).
 */
export async function getApplicationsReadyForRetry(): Promise<string[]> {
  const apps = await prisma.application.findMany({
    where: {
      status: 'QUEUED',
      nextRetryAt: { lte: new Date() },
      deadLettered: false,
    },
    select: { id: true },
  });

  return apps.map((a) => a.id);
}

/**
 * Mark expired job leads.
 *
 * Marks leads as EXPIRED if their expiresAt has passed or if they're older
 * than the configured expiry days.
 */
export async function markExpiredLeads(): Promise<number> {
  const expiryDate = new Date();
  expiryDate.setDate(expiryDate.getDate() - config.jobExpiryDays);

  const result = await prisma.jobLead.updateMany({
    where: {
      status: 'NEW',
      OR: [
        { expiresAt: { lte: new Date() } },
        { discoveredAt: { lte: expiryDate } },
      ],
    },
    data: { status: 'EXPIRED' },
  });

  return result.count;
}

/**
 * Add a company to the exclusion list.
 */
export async function excludeCompany(
  profileId: string,
  companyName: string,
  reason?: string,
): Promise<void> {
  const companyKey = companyName.toLowerCase().replace(/[^a-z0-9]/g, '');

  await prisma.companyExclusion.upsert({
    where: { profileId_companyKey: { profileId, companyKey } },
    create: {
      profileId,
      companyKey,
      companyName,
      reason,
    },
    update: {
      companyName,
      reason,
    },
  });
}

/**
 * Remove a company from the exclusion list.
 */
export async function removeCompanyExclusion(profileId: string, companyName: string): Promise<void> {
  const companyKey = companyName.toLowerCase().replace(/[^a-z0-9]/g, '');

  await prisma.companyExclusion.deleteMany({
    where: { profileId, companyKey },
  });
}

/**
 * Get all excluded companies for a profile.
 */
export async function getExcludedCompanies(profileId: string): Promise<Array<{ companyName: string; reason?: string }>> {
  const exclusions = await prisma.companyExclusion.findMany({
    where: { profileId },
    select: { companyName: true, reason: true },
  });

  return exclusions.map((e) => ({ companyName: e.companyName, reason: e.reason ?? undefined }));
}

/**
 * Sweep expired applications based on per-state TTLs and worker leases.
 *
 * This replaces the old moveStaleApplicationsToForYou with a more sophisticated TTL system:
 * - Different TTL per state based on what the state means
 * - Uses worker lease (leaseExpiresAt) to detect dead workers, not updatedAt
 * - Makes every transition a conditional update to avoid race conditions
 * - Logs every expiry with state and reason for tuning
 * - Includes a total-age ceiling to prevent applications from bouncing forever
 *
 * State TTL policy:
 * - QUEUED: Hours (e.g., 6h). On expiry: back to NEW, free to re-queue
 * - PREPARING, FILLING: Minutes (e.g., 30). On expiry: FAILED with retry (nothing submitted)
 * - NEEDS_INPUT, REVIEW: Days (e.g., 3-7). On expiry: release back to NEW and notify
 * - SUBMITTING: Short (e.g., 10 min). On expiry: NEEDS_HUMAN with reconciliationRequired
 * - NEEDS_HUMAN: Long (e.g., 24h). On expiry: notify once, then park. Never auto-requeue
 *
 * Returns statistics about what was swept.
 */
export async function sweepExpiredApplications(): Promise<{
  applicationsProcessed: number;
  leadsReleased: number;
  leadsDismissed: number;
  byState: Record<string, number>;
}> {
  const now = new Date();
  const maxAgeDate = new Date(Date.now() - config.maxApplicationAgeMs);

  const byState: Record<string, number> = {};
  let applicationsProcessed = 0;
  let leadsReleased = 0;
  let leadsDismissed = 0;

  // Process each state with its specific TTL policy
  for (const [status, ttlMs] of Object.entries(config.ttlByState)) {
    const ttlDate = new Date(Date.now() - ttlMs);

    // Find applications in this state that are expired
    // For worker-active states (PREPARING, FILLING, SUBMITTING), check lease expiry
    // For human-waiting states (NEEDS_INPUT, REVIEW, NEEDS_HUMAN), check updatedAt
    // For QUEUED, check both lease and updatedAt
    const isWorkerActive = ['PREPARING', 'FILLING', 'SUBMITTING'].includes(status);
    const isHumanWaiting = ['NEEDS_INPUT', 'REVIEW', 'NEEDS_HUMAN'].includes(status);

    let whereClause: any = {
      status: status as AppStatus,
      deadLettered: false,
    };

    if (isWorkerActive) {
      // Worker is active - check if lease expired
      whereClause.leaseExpiresAt = { lt: now };
    } else if (isHumanWaiting) {
      // Waiting for human - check updatedAt against TTL
      whereClause.updatedAt = { lte: ttlDate };
    } else {
      // QUEUED - check both: either no lease held for too long, or lease expired
      whereClause.OR = [
        { leaseExpiresAt: { lt: now } },
        { leaseExpiresAt: null, updatedAt: { lte: ttlDate } },
      ];
    }

    const expiredApps = await prisma.application.findMany({
      where: whereClause,
      select: {
        id: true,
        profileId: true,
        status: true,
        blockedReason: true,
        job: { select: { url: true, company: true, title: true } },
      },
    });

    if (expiredApps.length === 0) continue;

    for (const app of expiredApps) {
      // Determine the action based on state
      let newStatus: AppStatus;
      let blockedReason: string;
      let reconciliationRequired = false;
      let releaseLead = false;

      // NEEDS_HUMAN is parked, not processed: the run stopped and only a
      // human can move it on. The row is left exactly as it is - updating it
      // every sweep used to overwrite the original reason and reset
      // reconciliationRequired. The user is told once; the PARKED event is
      // the record that it happened.
      if (status === 'NEEDS_HUMAN') {
        const alreadyParked = await prisma.applicationEvent.findFirst({
          where: { applicationId: app.id, type: 'PARKED' },
          select: { id: true },
        });
        if (alreadyParked) continue;
        const reason = app.blockedReason?.trim() || 'The run stopped and did not say why.';
        await bus.emitEvent(app.id, 'PARKED', reason, { status: 'NEEDS_HUMAN' });
        byState[status] = (byState[status] || 0) + 1;
        logger.warn(
          { applicationId: app.id, company: app.job.company, title: app.job.title, reason },
          '[sweep] Application parked; waiting for a human',
        );
        continue;
      }

      switch (status) {
        case 'QUEUED':
          // Back to NEW, free to re-queue
          newStatus = 'FAILED';
          blockedReason = 'Application was queued for too long without a worker claiming it. Released back to For you.';
          releaseLead = true;
          break;

        case 'PREPARING':
        case 'FILLING':
          // Worker died - nothing submitted, safe to retry
          newStatus = 'FAILED';
          blockedReason = `Worker lease expired during ${status.toLowerCase()}. No submission occurred, safe to retry.`;
          releaseLead = true;
          break;

        case 'NEEDS_INPUT':
        case 'REVIEW':
          // Waiting too long for human - release back to NEW
          newStatus = 'FAILED';
          blockedReason = `Application was waiting for your ${status === 'REVIEW' ? 'review' : 'input'} for too long. Released back to For you. The posting may be gone.`;
          releaseLead = true;
          break;

        case 'SUBMITTING':
          // Submit may have happened - require reconciliation
          newStatus = 'NEEDS_HUMAN';
          blockedReason = 'Worker lease expired during submission. The submit click may have reached the employer. Manual reconciliation required before retry.';
          reconciliationRequired = true;
          break;

        default:
          continue;
      }

      // Conditional update - only proceed if state hasn't changed
      const updated = await prisma.application.updateMany({
        where: {
          id: app.id,
          status: status as AppStatus,
          ...(isWorkerActive ? { leaseExpiresAt: { lt: now } } : {}),
        },
        data: {
          status: newStatus,
          blockedReason,
          reconciliationRequired,
          workerId: null, // Clear lease
          leaseExpiresAt: null,
        },
      });

      if (updated.count === 0) {
        // Application progressed meanwhile - skip
        continue;
      }

      applicationsProcessed++;
      byState[status] = (byState[status] || 0) + 1;

      // Log the expiry
      logger.info(
        {
          applicationId: app.id,
          company: app.job.company,
          title: app.job.title,
          fromStatus: status,
          toStatus: newStatus,
          reason: blockedReason,
        },
        '[sweep] Application expired',
      );

      // Release lead back to NEW if configured
      if (releaseLead) {
        const leadUpdate = await prisma.jobLead.updateMany({
          where: {
            profileId: app.profileId,
            url: app.job.url,
            applicationId: app.id,
          },
          data: {
            status: 'NEW',
            applicationId: null,
            decidedAt: new Date(),
          },
        });
        leadsReleased += leadUpdate.count;
      }
    }
  }

  // Total age ceiling - applications older than maxApplicationAgeMs regardless
  // of state. NEEDS_HUMAN is excluded: it may have reached the employer, and
  // releasing its lead would re-apply to the same job. It stays parked.
  const ancientApps = await prisma.application.findMany({
    where: {
      createdAt: { lte: maxAgeDate },
      status: { notIn: ['SUBMITTED', 'FAILED', 'CANCELLED', 'NEEDS_HUMAN'] },
      deadLettered: false,
    },
    select: {
      id: true,
      profileId: true,
      status: true,
      createdAt: true,
      job: { select: { url: true, company: true, title: true } },
    },
  });

  for (const app of ancientApps) {
    const updated = await prisma.application.updateMany({
      where: {
        id: app.id,
        status: app.status,
      },
      data: {
        status: 'FAILED',
        blockedReason: `Application exceeded maximum age (${config.maxApplicationAgeMs / (24 * 60 * 60 * 1000)} days).`,
        workerId: null,
        leaseExpiresAt: null,
      },
    });

    if (updated.count > 0) {
      applicationsProcessed++;
      byState['MAX_AGE'] = (byState['MAX_AGE'] || 0) + 1;

      logger.info(
        {
          applicationId: app.id,
          company: app.job.company,
          title: app.job.title,
          age: Math.floor((Date.now() - app.createdAt.getTime()) / (24 * 60 * 60 * 1000)),
        },
        '[sweep] Application exceeded maximum age',
      );

      // Dismiss, do not release: the run had its chance and aged out.
      // Releasing puts the lead back in For you, where auto-apply recreates
      // the same doomed application. The Auto-dismissed prefix keeps this out
      // of the scorer's training data.
      const leadUpdate = await prisma.jobLead.updateMany({
        where: {
          profileId: app.profileId,
          url: app.job.url,
          applicationId: app.id,
        },
        data: {
          status: 'REJECTED',
          applicationId: null,
          decidedAt: new Date(),
          rejectReason: 'Auto-dismissed: application exceeded maximum age.',
          rejectCategory: 'stale',
        },
      });
      leadsDismissed += leadUpdate.count;
    }
  }

  if (applicationsProcessed > 0) {
    logger.info(
      { applicationsProcessed, leadsReleased, leadsDismissed, byState },
      '[sweep] Completed application sweep',
    );
  }

  return { applicationsProcessed, leadsReleased, leadsDismissed, byState };
}

/**
 * States a worker may claim a lease on. Terminal states (SUBMITTED, FAILED,
 * CANCELLED) and human-waiting states (NEEDS_INPUT, REVIEW, NEEDS_HUMAN) are
 * excluded - they are not worker work.
 */
const CLAIMABLE_STATUSES: AppStatus[] = ['QUEUED', 'PREPARING', 'FILLING', 'SUBMITTING'];

/**
 * Claim a worker lease on an application.
 *
 * Uses optimistic concurrency control to ensure only one worker processes an application at a time.
 * The lease must be refreshed via heartbeat before it expires.
 *
 * Returns true if the lease was successfully claimed, false if the application is already leased
 * or cannot be claimed.
 */
export async function claimApplicationLease(
  applicationId: string,
  workerId: string,
): Promise<{ success: boolean; reason?: string; code?: 'NOT_FOUND' | 'NOT_CLAIMABLE' | 'LEASED' }> {
  const leaseExpiresAt = new Date(Date.now() + config.workerLeaseDurationMs);

  const result = await prisma.application.updateMany({
    where: {
      id: applicationId,
      // Only worker-active states can be claimed; terminal and human-waiting
      // states must not be picked up by a worker.
      status: { in: [...CLAIMABLE_STATUSES] },
      // Only claim if not already leased by someone else, or lease is expired
      OR: [
        { workerId: null },
        { workerId },
        { leaseExpiresAt: { lt: new Date() } },
      ],
    },
    data: {
      workerId,
      leaseExpiresAt,
    },
  });

  if (result.count === 0) {
    const app = await prisma.application.findUnique({
      where: { id: applicationId },
      select: { status: true },
    });
    if (!app) {
      return { success: false, reason: 'Application not found', code: 'NOT_FOUND' };
    }
    if (!CLAIMABLE_STATUSES.includes(app.status)) {
      return {
        success: false,
        reason: `Cannot claim application in ${app.status} state`,
        code: 'NOT_CLAIMABLE',
      };
    }
    return { success: false, reason: 'Application is already leased by another worker', code: 'LEASED' };
  }

  return { success: true };
}

/**
 * Refresh a worker lease on an application (heartbeat).
 *
 * Extends the lease expiry time to allow the worker to continue processing.
 * Returns true if the lease was successfully refreshed, false if the lease was lost
 * (e.g., expired and claimed by another worker).
 */
export async function refreshApplicationLease(
  applicationId: string,
  workerId: string,
): Promise<{ success: boolean; reason?: string; code?: 'LOST' }> {
  const leaseExpiresAt = new Date(Date.now() + config.workerLeaseDurationMs);

  const result = await prisma.application.updateMany({
    where: {
      id: applicationId,
      workerId, // Must still be owned by this worker
      leaseExpiresAt: { gt: new Date() }, // An expired lease must be re-claimed, not refreshed
    },
    data: {
      leaseExpiresAt,
    },
  });

  if (result.count === 0) {
    return { success: false, reason: 'Lease was lost - application may have been claimed by another worker', code: 'LOST' };
  }

  return { success: true };
}

/**
 * Release a worker lease on an application.
 *
 * Called when a worker finishes processing an application (successfully or with failure).
 * Clears the workerId and leaseExpiresAt to allow another worker to claim it.
 */
export async function releaseApplicationLease(
  applicationId: string,
  workerId: string,
): Promise<void> {
  await prisma.application.updateMany({
    where: {
      id: applicationId,
      workerId, // Only release if we still own it
    },
    data: {
      workerId: null,
      leaseExpiresAt: null,
    },
  });
}

/**
 * Validate that a profile has the minimum required information for applications.
 *
 * Returns { valid: true } if the profile is ready, or { valid: false, missing: [] }
 * with a list of missing required fields.
 */
export async function validateProfile(profileId: string): Promise<{ valid: boolean; missing: string[] }> {
  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: {
      email: true,
      fullName: true,
      firstName: true,
      lastName: true,
      phone: true,
      resumeText: true,
      resumes: { select: { id: true } },
    },
  });

  if (!profile) {
    return { valid: false, missing: ['Profile not found'] };
  }

  const missing: string[] = [];

  if (!profile.email) missing.push('Email');
  if (!profile.fullName) missing.push('Full name');
  if (!profile.firstName) missing.push('First name');
  if (!profile.lastName) missing.push('Last name');
  if (!profile.phone) missing.push('Phone number');
  if (!profile.resumeText && profile.resumes.length === 0) missing.push('Resume');

  return { valid: missing.length === 0, missing };
}
