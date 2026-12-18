import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/lib/db.js';
import type { AppStatus, LeadStatus } from '../src/lib/db.js';
import { requireTestDatabase, resetTestDb } from './testDb.js';
import {
  claimApplicationLease,
  refreshApplicationLease,
  releaseApplicationLease,
  sweepExpiredApplications,
} from '../src/engine/applicationReliability.js';
import { config } from '../src/lib/config.js';

let seq = 0;

const EXPIRED_LEASE = () => new Date(Date.now() - 60_000);
const ACTIVE_LEASE = () => new Date(Date.now() + config.workerLeaseDurationMs);

async function makeApp(
  options: {
    status?: AppStatus;
    workerId?: string | null;
    leaseExpiresAt?: Date | null;
    updatedAt?: Date;
    createdAt?: Date;
    withLead?: boolean;
    leadStatus?: LeadStatus;
  } = {},
) {
  seq += 1;

  const profile = await prisma.profile.create({
    data: {
      email: `test${seq}@example.com`,
      fullName: 'Test User',
      firstName: 'Test',
      lastName: 'User',
    },
  });

  const job = await prisma.job.create({
    data: {
      url: `https://example.com/job/${seq}`,
      ats: 'greenhouse',
      company: 'Test Company',
      title: 'Test Job',
    },
  });

  const application = await prisma.application.create({
    data: {
      profileId: profile.id,
      jobId: job.id,
      status: options.status ?? 'QUEUED',
      workerId: options.workerId ?? null,
      leaseExpiresAt: options.leaseExpiresAt ?? null,
      updatedAt: options.updatedAt,
      createdAt: options.createdAt,
    },
  });

  // Create the lead after the application so it can point at the real id.
  const lead = options.withLead
    ? await prisma.jobLead.create({
        data: {
          profileId: profile.id,
          url: job.url,
          ats: job.ats,
          title: job.title,
          companyName: job.company,
          status: options.leadStatus ?? 'SHORTLISTED',
          applicationId: application.id,
        },
      })
    : null;

  return { profile, job, application, lead };
}

describe('Application TTL and Lease System', () => {
  beforeEach(async () => {
    requireTestDatabase();
    await resetTestDb();
    vi.restoreAllMocks();
  });

  describe('Worker Lease', () => {
    it('claims a lease on an application', async () => {
      const { application } = await makeApp({ status: 'QUEUED' });

      const result = await claimApplicationLease(application.id, 'worker-1');

      expect(result.success).toBe(true);

      const updated = await prisma.application.findUnique({
        where: { id: application.id },
        select: { workerId: true, leaseExpiresAt: true },
      });

      expect(updated?.workerId).toBe('worker-1');
      expect(updated?.leaseExpiresAt).toBeInstanceOf(Date);
      expect(updated?.leaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    });

    it('fails to claim if already leased by another worker', async () => {
      const { application } = await makeApp({
        status: 'QUEUED',
        workerId: 'worker-1',
        leaseExpiresAt: ACTIVE_LEASE(),
      });

      const result = await claimApplicationLease(application.id, 'worker-2');

      expect(result.success).toBe(false);
      expect(result.code).toBe('LEASED');
    });

    it('allows claiming if lease has expired', async () => {
      const { application } = await makeApp({
        status: 'QUEUED',
        workerId: 'worker-1',
        leaseExpiresAt: EXPIRED_LEASE(),
      });

      const result = await claimApplicationLease(application.id, 'worker-2');

      expect(result.success).toBe(true);

      const updated = await prisma.application.findUnique({
        where: { id: application.id },
        select: { workerId: true },
      });

      expect(updated?.workerId).toBe('worker-2');
    });

    it('lets exactly one of two concurrent claims succeed', async () => {
      const { application } = await makeApp({ status: 'QUEUED' });

      const [first, second] = await Promise.all([
        claimApplicationLease(application.id, 'worker-1'),
        claimApplicationLease(application.id, 'worker-2'),
      ]);

      expect([first.success, second.success].filter(Boolean)).toHaveLength(1);

      const updated = await prisma.application.findUnique({
        where: { id: application.id },
        select: { workerId: true },
      });

      expect(['worker-1', 'worker-2']).toContain(updated?.workerId);
    });

    it('is idempotent when the same worker claims twice', async () => {
      const { application } = await makeApp({ status: 'QUEUED' });

      const first = await claimApplicationLease(application.id, 'worker-1');
      const second = await claimApplicationLease(application.id, 'worker-1');

      expect(first.success).toBe(true);
      expect(second.success).toBe(true);

      const updated = await prisma.application.findUnique({
        where: { id: application.id },
        select: { workerId: true },
      });

      expect(updated?.workerId).toBe('worker-1');
    });

    it.each(['SUBMITTED', 'FAILED', 'CANCELLED', 'NEEDS_HUMAN'] as const)(
      'fails to claim an application in %s state',
      async (status) => {
        const { application } = await makeApp({ status });

        const result = await claimApplicationLease(application.id, 'worker-1');

        expect(result.success).toBe(false);
        expect(result.code).toBe('NOT_CLAIMABLE');
      },
    );

    it('extends the lease expiry on refresh', async () => {
      // Half the lease duration: still active, but comfortably earlier than
      // the refreshed expiry (now + workerLeaseDurationMs).
      const nearFuture = new Date(Date.now() + config.workerLeaseDurationMs / 2);
      const { application } = await makeApp({
        status: 'FILLING',
        workerId: 'worker-1',
        leaseExpiresAt: nearFuture,
      });

      const result = await refreshApplicationLease(application.id, 'worker-1');

      expect(result.success).toBe(true);

      const updated = await prisma.application.findUnique({
        where: { id: application.id },
        select: { leaseExpiresAt: true },
      });

      expect(updated?.leaseExpiresAt).toBeInstanceOf(Date);
      expect(updated!.leaseExpiresAt!.getTime()).toBeGreaterThan(nearFuture.getTime());
    });

    it('fails to refresh if the lease was claimed by another worker', async () => {
      const { application } = await makeApp({
        status: 'FILLING',
        workerId: 'worker-1',
        leaseExpiresAt: EXPIRED_LEASE(),
      });

      // worker-1's lease expired, so worker-2 can claim it
      const claim = await claimApplicationLease(application.id, 'worker-2');
      expect(claim.success).toBe(true);

      const result = await refreshApplicationLease(application.id, 'worker-1');

      expect(result.success).toBe(false);
      expect(result.code).toBe('LOST');
    });

    it('fails to refresh if the lease was taken over without expiring', async () => {
      const { application } = await makeApp({
        status: 'FILLING',
        workerId: 'worker-1',
        leaseExpiresAt: ACTIVE_LEASE(),
      });

      // Simulate worker-2 taking over the row directly
      await prisma.application.update({
        where: { id: application.id },
        data: { workerId: 'worker-2' },
      });

      const result = await refreshApplicationLease(application.id, 'worker-1');

      expect(result.success).toBe(false);
      expect(result.code).toBe('LOST');
    });

    it('fails to refresh an already-expired lease even if still owned', async () => {
      const { application } = await makeApp({
        status: 'FILLING',
        workerId: 'worker-1',
        leaseExpiresAt: EXPIRED_LEASE(),
      });

      const result = await refreshApplicationLease(application.id, 'worker-1');

      expect(result.success).toBe(false);
      expect(result.code).toBe('LOST');
    });

    it('releases a lease', async () => {
      const { application } = await makeApp({
        status: 'FILLING',
        workerId: 'worker-1',
        leaseExpiresAt: ACTIVE_LEASE(),
      });

      await releaseApplicationLease(application.id, 'worker-1');

      const updated = await prisma.application.findUnique({
        where: { id: application.id },
        select: { workerId: true, leaseExpiresAt: true },
      });

      expect(updated?.workerId).toBeNull();
      expect(updated?.leaseExpiresAt).toBeNull();
    });

    it('does not release a lease held by a different worker', async () => {
      const { application } = await makeApp({
        status: 'FILLING',
        workerId: 'worker-1',
        leaseExpiresAt: ACTIVE_LEASE(),
      });

      await releaseApplicationLease(application.id, 'worker-2');

      const updated = await prisma.application.findUnique({
        where: { id: application.id },
        select: { workerId: true, leaseExpiresAt: true },
      });

      expect(updated?.workerId).toBe('worker-1');
      expect(updated?.leaseExpiresAt).not.toBeNull();
    });
  });

  describe('TTL Sweep - QUEUED state', () => {
    it('fails QUEUED applications with expired leases and releases the lead', async () => {
      const { application, lead } = await makeApp({
        status: 'QUEUED',
        workerId: 'worker-1',
        leaseExpiresAt: EXPIRED_LEASE(),
        withLead: true,
      });

      const result = await sweepExpiredApplications();

      expect(result.applicationsProcessed).toBe(1);
      expect(result.leadsReleased).toBe(1);
      expect(result.byState.QUEUED).toBe(1);

      const updatedApp = await prisma.application.findUnique({
        where: { id: application.id },
        select: { status: true, blockedReason: true, workerId: true, leaseExpiresAt: true },
      });

      expect(updatedApp?.status).toBe('FAILED');
      expect(updatedApp?.blockedReason).toContain('queued for too long');
      expect(updatedApp?.workerId).toBeNull();
      expect(updatedApp?.leaseExpiresAt).toBeNull();

      const updatedLead = await prisma.jobLead.findUnique({
        where: { id: lead!.id },
        select: { status: true, applicationId: true },
      });

      expect(updatedLead?.status).toBe('NEW');
      expect(updatedLead?.applicationId).toBeNull();
    });
  });

  describe('TTL Sweep - Worker-active states (PREPARING, FILLING)', () => {
    it('fails PREPARING applications with expired leases, safe to retry', async () => {
      const { application, lead } = await makeApp({
        status: 'PREPARING',
        workerId: 'worker-1',
        leaseExpiresAt: EXPIRED_LEASE(),
        withLead: true,
      });

      const result = await sweepExpiredApplications();

      expect(result.byState.PREPARING).toBe(1);

      const updatedApp = await prisma.application.findUnique({
        where: { id: application.id },
        select: { status: true, blockedReason: true, reconciliationRequired: true },
      });

      expect(updatedApp?.status).toBe('FAILED');
      expect(updatedApp?.blockedReason).toContain('Worker lease expired');
      expect(updatedApp?.reconciliationRequired).toBe(false);

      const updatedLead = await prisma.jobLead.findUnique({
        where: { id: lead!.id },
        select: { status: true, applicationId: true },
      });

      expect(updatedLead?.status).toBe('NEW');
      expect(updatedLead?.applicationId).toBeNull();
    });

    it('does not fail PREPARING applications with active leases', async () => {
      const { application } = await makeApp({
        status: 'PREPARING',
        workerId: 'worker-1',
        leaseExpiresAt: ACTIVE_LEASE(),
      });

      const result = await sweepExpiredApplications();

      expect(result.byState.PREPARING).toBeUndefined();

      const updatedApp = await prisma.application.findUnique({
        where: { id: application.id },
        select: { status: true },
      });

      expect(updatedApp?.status).toBe('PREPARING');
    });
  });

  describe('TTL Sweep - Human-waiting states (NEEDS_INPUT, REVIEW)', () => {
    it('fails NEEDS_INPUT applications after the TTL and releases the lead', async () => {
      const { application, lead } = await makeApp({
        status: 'NEEDS_INPUT',
        updatedAt: new Date(Date.now() - config.ttlByState.NEEDS_INPUT - 60_000),
        withLead: true,
      });

      const result = await sweepExpiredApplications();

      expect(result.byState.NEEDS_INPUT).toBe(1);

      const updatedApp = await prisma.application.findUnique({
        where: { id: application.id },
        select: { status: true, blockedReason: true },
      });

      expect(updatedApp?.status).toBe('FAILED');
      expect(updatedApp?.blockedReason).toContain('waiting for your input');

      const updatedLead = await prisma.jobLead.findUnique({
        where: { id: lead!.id },
        select: { status: true, applicationId: true },
      });

      expect(updatedLead?.status).toBe('NEW');
      expect(updatedLead?.applicationId).toBeNull();
    });

    it('keeps the lead linked for NEEDS_HUMAN so it is not offered again', async () => {
      const { application, lead } = await makeApp({
        status: 'NEEDS_HUMAN',
        updatedAt: new Date(Date.now() - config.ttlByState.NEEDS_HUMAN - 60_000),
        withLead: true,
      });
      // The reason a run parked, and the flag that says a submit may have
      // happened. The sweep must not lose either of them.
      await prisma.application.update({
        where: { id: application.id },
        data: {
          blockedReason: 'CAPTCHA: the form wants a human.',
          reconciliationRequired: true,
          // The update above bumps updatedAt; put it back past the TTL.
          updatedAt: new Date(Date.now() - config.ttlByState.NEEDS_HUMAN - 60_000),
        },
      });

      await sweepExpiredApplications();
      // A second sweep must not notify again.
      await sweepExpiredApplications();

      const updatedApp = await prisma.application.findUnique({
        where: { id: application.id },
        select: { status: true, blockedReason: true, reconciliationRequired: true },
      });

      expect(updatedApp?.status).toBe('NEEDS_HUMAN');
      expect(updatedApp?.blockedReason).toBe('CAPTCHA: the form wants a human.');
      expect(updatedApp?.reconciliationRequired).toBe(true);

      const parkedEvents = await prisma.applicationEvent.count({
        where: { applicationId: application.id, type: 'PARKED' },
      });
      expect(parkedEvents).toBe(1);

      const updatedLead = await prisma.jobLead.findUnique({
        where: { id: lead!.id },
        select: { status: true, applicationId: true },
      });

      // NEEDS_HUMAN parks the application - the lead must stay attached so the
      // job is not re-offered while a human still needs to reconcile it.
      expect(updatedLead?.applicationId).toBe(application.id);
      expect(updatedLead?.status).toBe('SHORTLISTED');
    });
  });

  describe('TTL Sweep - SUBMITTING state', () => {
    it('moves SUBMITTING to NEEDS_HUMAN with reconciliationRequired', async () => {
      const { application } = await makeApp({
        status: 'SUBMITTING',
        workerId: 'worker-1',
        leaseExpiresAt: EXPIRED_LEASE(),
      });

      const result = await sweepExpiredApplications();

      expect(result.byState.SUBMITTING).toBe(1);

      const updatedApp = await prisma.application.findUnique({
        where: { id: application.id },
        select: { status: true, blockedReason: true, reconciliationRequired: true },
      });

      expect(updatedApp?.status).toBe('NEEDS_HUMAN');
      expect(updatedApp?.blockedReason).toContain('submit click may have reached');
      expect(updatedApp?.reconciliationRequired).toBe(true);
    });

    it('does not touch SUBMITTING applications with an active lease', async () => {
      const { application } = await makeApp({
        status: 'SUBMITTING',
        workerId: 'worker-1',
        leaseExpiresAt: ACTIVE_LEASE(),
      });

      const result = await sweepExpiredApplications();

      expect(result.byState.SUBMITTING).toBeUndefined();

      const updatedApp = await prisma.application.findUnique({
        where: { id: application.id },
        select: { status: true },
      });

      expect(updatedApp?.status).toBe('SUBMITTING');
    });
  });

  describe('TTL Sweep - Maximum age ceiling', () => {
    it('fails applications exceeding maximum age regardless of state', async () => {
      const { application, lead } = await makeApp({
        status: 'QUEUED',
        createdAt: new Date(Date.now() - config.maxApplicationAgeMs - 60_000),
        withLead: true,
      });

      const result = await sweepExpiredApplications();

      expect(result.byState.MAX_AGE).toBe(1);

      const updatedApp = await prisma.application.findUnique({
        where: { id: application.id },
        select: { status: true, blockedReason: true },
      });

      expect(updatedApp?.status).toBe('FAILED');
      expect(updatedApp?.blockedReason).toContain('exceeded maximum age');

      const updatedLead = await prisma.jobLead.findUnique({
        where: { id: lead!.id },
        select: { status: true, applicationId: true, rejectReason: true },
      });

      // Dismissed, not released: the job must not come back around.
      expect(updatedLead?.status).toBe('REJECTED');
      expect(updatedLead?.applicationId).toBeNull();
      expect(updatedLead?.rejectReason).toContain('Auto-dismissed');
    });

    it('leaves NEEDS_HUMAN applications parked past the maximum age', async () => {
      const { application, lead } = await makeApp({
        status: 'NEEDS_HUMAN',
        createdAt: new Date(Date.now() - config.maxApplicationAgeMs - 60_000),
        withLead: true,
      });

      await sweepExpiredApplications();

      const updatedApp = await prisma.application.findUnique({
        where: { id: application.id },
        select: { status: true },
      });

      expect(updatedApp?.status).toBe('NEEDS_HUMAN');

      const updatedLead = await prisma.jobLead.findUnique({
        where: { id: lead!.id },
        select: { status: true, applicationId: true },
      });

      // The run may have reached the employer; re-offering the job would
      // duplicate the application.
      expect(updatedLead?.status).toBe('SHORTLISTED');
      expect(updatedLead?.applicationId).toBe(application.id);
    });
  });

  describe('Conditional updates - race condition safety', () => {
    it('does not modify an application that progresses between the sweep read and write', async () => {
      const { application } = await makeApp({
        status: 'PREPARING',
        workerId: 'worker-1',
        leaseExpiresAt: EXPIRED_LEASE(),
      });

      // Intercept the sweep's read of expired PREPARING rows and move the
      // application forward before the sweep gets to its conditional update.
      const originalFindMany = prisma.application.findMany;
      vi.spyOn(prisma.application, 'findMany').mockImplementation((async (args: any) => {
        const rows = await originalFindMany.call(prisma.application, args);
        if (args?.where?.status === 'PREPARING') {
          await prisma.application.update({
            where: { id: application.id },
            data: { status: 'SUBMITTED' },
          });
        }
        return rows;
      }) as any);

      const result = await sweepExpiredApplications();

      // The row was found, but the conditional update matched 0 rows.
      expect(result.applicationsProcessed).toBe(0);

      const updatedApp = await prisma.application.findUnique({
        where: { id: application.id },
        select: { status: true },
      });

      expect(updatedApp?.status).toBe('SUBMITTED');
    });
  });
});
