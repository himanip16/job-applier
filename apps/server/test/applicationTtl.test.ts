import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/lib/db.js';
import { requireTestDatabase, resetTestDb } from './testDb.js';
import {
  claimApplicationLease,
  refreshApplicationLease,
  releaseApplicationLease,
  sweepExpiredApplications,
} from '../src/engine/applicationReliability.js';
import { config } from '../src/lib/config.js';

describe('Application TTL and Lease System', () => {
  beforeEach(async () => {
    requireTestDatabase();
    await resetTestDb();
    vi.clearAllMocks();
  });

  describe('Worker Lease', () => {
    it('claims a lease on an application', async () => {
      const profile = await prisma.profile.create({
        data: {
          email: 'test@example.com',
          fullName: 'Test User',
          firstName: 'Test',
          lastName: 'User',
        },
      });

      const job = await prisma.job.create({
        data: {
          url: 'https://example.com/job/1',
          ats: 'greenhouse',
          company: 'Test Company',
          title: 'Test Job',
        },
      });

      const application = await prisma.application.create({
        data: {
          profileId: profile.id,
          jobId: job.id,
          status: 'QUEUED',
        },
      });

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
      const profile = await prisma.profile.create({
        data: {
          email: 'test@example.com',
          fullName: 'Test User',
          firstName: 'Test',
          lastName: 'User',
        },
      });

      const job = await prisma.job.create({
        data: {
          url: 'https://example.com/job/1',
          ats: 'greenhouse',
          company: 'Test Company',
          title: 'Test Job',
        },
      });

      const application = await prisma.application.create({
        data: {
          profileId: profile.id,
          jobId: job.id,
          status: 'QUEUED',
          workerId: 'worker-1',
          leaseExpiresAt: new Date(Date.now() + config.workerLeaseDurationMs),
        },
      });

      const result = await claimApplicationLease(application.id, 'worker-2');

      expect(result.success).toBe(false);
      expect(result.reason).toContain('already leased');
    });

    it('allows claiming if lease has expired', async () => {
      const profile = await prisma.profile.create({
        data: {
          email: 'test@example.com',
          fullName: 'Test User',
          firstName: 'Test',
          lastName: 'User',
        },
      });

      const job = await prisma.job.create({
        data: {
          url: 'https://example.com/job/1',
          ats: 'greenhouse',
          company: 'Test Company',
          title: 'Test Job',
        },
      });

      const application = await prisma.application.create({
        data: {
          profileId: profile.id,
          jobId: job.id,
          status: 'QUEUED',
          workerId: 'worker-1',
          leaseExpiresAt: new Date(Date.now() - 1000), // Expired
        },
      });

      const result = await claimApplicationLease(application.id, 'worker-2');

      expect(result.success).toBe(true);

      const updated = await prisma.application.findUnique({
        where: { id: application.id },
        select: { workerId: true },
      });

      expect(updated?.workerId).toBe('worker-2');
    });

    it('refreshes a lease', async () => {
      const profile = await prisma.profile.create({
        data: {
          email: 'test@example.com',
          fullName: 'Test User',
          firstName: 'Test',
          lastName: 'User',
        },
      });

      const job = await prisma.job.create({
        data: {
          url: 'https://example.com/job/1',
          ats: 'greenhouse',
          company: 'Test Company',
          title: 'Test Job',
        },
      });

      const application = await prisma.application.create({
        data: {
          profileId: profile.id,
          jobId: job.id,
          status: 'FILLING',
          workerId: 'worker-1',
          leaseExpiresAt: new Date(Date.now() + config.workerLeaseDurationMs),
        },
      });

      // Wait a bit to ensure the timestamp changes
      await new Promise(resolve => setTimeout(resolve, 10));

      const result = await refreshApplicationLease(application.id, 'worker-1');

      expect(result.success).toBe(true);

      const updated = await prisma.application.findUnique({
        where: { id: application.id },
        select: { leaseExpiresAt: true },
      });

      expect(updated?.leaseExpiresAt).toBeInstanceOf(Date);
    });

    it('fails to refresh if lease was lost', async () => {
      const profile = await prisma.profile.create({
        data: {
          email: 'test@example.com',
          fullName: 'Test User',
          firstName: 'Test',
          lastName: 'User',
        },
      });

      const job = await prisma.job.create({
        data: {
          url: 'https://example.com/job/1',
          ats: 'greenhouse',
          company: 'Test Company',
          title: 'Test Job',
        },
      });

      const application = await prisma.application.create({
        data: {
          profileId: profile.id,
          jobId: job.id,
          status: 'FILLING',
          workerId: 'worker-1',
          leaseExpiresAt: new Date(Date.now() + config.workerLeaseDurationMs),
        },
      });

      // Another worker claims it
      await prisma.application.update({
        where: { id: application.id },
        data: { workerId: 'worker-2' },
      });

      const result = await refreshApplicationLease(application.id, 'worker-1');

      expect(result.success).toBe(false);
      expect(result.reason).toContain('Lease was lost');
    });

    it('releases a lease', async () => {
      const profile = await prisma.profile.create({
        data: {
          email: 'test@example.com',
          fullName: 'Test User',
          firstName: 'Test',
          lastName: 'User',
        },
      });

      const job = await prisma.job.create({
        data: {
          url: 'https://example.com/job/1',
          ats: 'greenhouse',
          company: 'Test Company',
          title: 'Test Job',
        },
      });

      const application = await prisma.application.create({
        data: {
          profileId: profile.id,
          jobId: job.id,
          status: 'FILLING',
          workerId: 'worker-1',
          leaseExpiresAt: new Date(Date.now() + config.workerLeaseDurationMs),
        },
      });

      await releaseApplicationLease(application.id, 'worker-1');

      const updated = await prisma.application.findUnique({
        where: { id: application.id },
        select: { workerId: true, leaseExpiresAt: true },
      });

      expect(updated?.workerId).toBeNull();
      expect(updated?.leaseExpiresAt).toBeNull();
    });
  });

  describe('TTL Sweep - QUEUED state', () => {
    it('releases QUEUED applications with expired leases back to NEW', async () => {
      const profile = await prisma.profile.create({
        data: {
          email: 'test@example.com',
          fullName: 'Test User',
          firstName: 'Test',
          lastName: 'User',
        },
      });

      const job = await prisma.job.create({
        data: {
          url: 'https://example.com/job/1',
          ats: 'greenhouse',
          company: 'Test Company',
          title: 'Test Job',
        },
      });

      const lead = await prisma.jobLead.create({
        data: {
          profileId: profile.id,
          url: job.url,
          ats: job.ats,
          title: job.title,
          companyName: job.company,
          status: 'SHORTLISTED',
          applicationId: 'placeholder', // Will be updated
        },
      });

      const application = await prisma.application.create({
        data: {
          profileId: profile.id,
          jobId: job.id,
          status: 'QUEUED',
          workerId: 'worker-1',
          leaseExpiresAt: new Date(Date.now() - 1000), // Expired
        },
      });

      // Link lead to application
      await prisma.jobLead.update({
        where: { id: lead.id },
        data: { applicationId: application.id },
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
        where: { id: lead.id },
        select: { status: true, applicationId: true },
      });

      expect(updatedLead?.status).toBe('NEW');
      expect(updatedLead?.applicationId).toBeNull();
    });
  });

  describe('TTL Sweep - Worker-active states (PREPARING, FILLING)', () => {
    it('fails PREPARING applications with expired leases, safe to retry', async () => {
      const profile = await prisma.profile.create({
        data: {
          email: 'test@example.com',
          fullName: 'Test User',
          firstName: 'Test',
          lastName: 'User',
        },
      });

      const job = await prisma.job.create({
        data: {
          url: 'https://example.com/job/1',
          ats: 'greenhouse',
          company: 'Test Company',
          title: 'Test Job',
        },
      });

      const lead = await prisma.jobLead.create({
        data: {
          profileId: profile.id,
          url: job.url,
          ats: job.ats,
          title: job.title,
          companyName: job.company,
          status: 'SHORTLISTED',
        },
      });

      const application = await prisma.application.create({
        data: {
          profileId: profile.id,
          jobId: job.id,
          status: 'PREPARING',
          workerId: 'worker-1',
          leaseExpiresAt: new Date(Date.now() - 1000), // Expired
        },
      });

      await prisma.jobLead.update({
        where: { id: lead.id },
        data: { applicationId: application.id },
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
    });

    it('does not fail PREPARING applications with active leases', async () => {
      const profile = await prisma.profile.create({
        data: {
          email: 'test@example.com',
          fullName: 'Test User',
          firstName: 'Test',
          lastName: 'User',
        },
      });

      const job = await prisma.job.create({
        data: {
          url: 'https://example.com/job/1',
          ats: 'greenhouse',
          company: 'Test Company',
          title: 'Test Job',
        },
      });

      const application = await prisma.application.create({
        data: {
          profileId: profile.id,
          jobId: job.id,
          status: 'PREPARING',
          workerId: 'worker-1',
          leaseExpiresAt: new Date(Date.now() + config.workerLeaseDurationMs), // Active
        },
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
    it('releases NEEDS_INPUT applications back to NEW after TTL', async () => {
      const profile = await prisma.profile.create({
        data: {
          email: 'test@example.com',
          fullName: 'Test User',
          firstName: 'Test',
          lastName: 'User',
        },
      });

      const job = await prisma.job.create({
        data: {
          url: 'https://example.com/job/1',
          ats: 'greenhouse',
          company: 'Test Company',
          title: 'Test Job',
        },
      });

      const lead = await prisma.jobLead.create({
        data: {
          profileId: profile.id,
          url: job.url,
          ats: job.ats,
          title: job.title,
          companyName: job.company,
          status: 'SHORTLISTED',
        },
      });

      const ttlDate = new Date(Date.now() - config.ttlByState.NEEDS_INPUT - 1000);

      const application = await prisma.application.create({
        data: {
          profileId: profile.id,
          jobId: job.id,
          status: 'NEEDS_INPUT',
          updatedAt: ttlDate,
        },
      });

      await prisma.jobLead.update({
        where: { id: lead.id },
        data: { applicationId: application.id },
      });

      const result = await sweepExpiredApplications();

      expect(result.byState.NEEDS_INPUT).toBe(1);

      const updatedApp = await prisma.application.findUnique({
        where: { id: application.id },
        select: { status: true, blockedReason: true },
      });

      expect(updatedApp?.status).toBe('FAILED');
      expect(updatedApp?.blockedReason).toContain('waiting for your input');
    });
  });

  describe('TTL Sweep - SUBMITTING state', () => {
    it('moves SUBMITTING to NEEDS_HUMAN with reconciliationRequired', async () => {
      const profile = await prisma.profile.create({
        data: {
          email: 'test@example.com',
          fullName: 'Test User',
          firstName: 'Test',
          lastName: 'User',
        },
      });

      const job = await prisma.job.create({
        data: {
          url: 'https://example.com/job/1',
          ats: 'greenhouse',
          company: 'Test Company',
          title: 'Test Job',
        },
      });

      const application = await prisma.application.create({
        data: {
          profileId: profile.id,
          jobId: job.id,
          status: 'SUBMITTING',
          workerId: 'worker-1',
          leaseExpiresAt: new Date(Date.now() - 1000), // Expired
        },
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
  });

  describe('TTL Sweep - Maximum age ceiling', () => {
    it('fails applications exceeding maximum age regardless of state', async () => {
      const profile = await prisma.profile.create({
        data: {
          email: 'test@example.com',
          fullName: 'Test User',
          firstName: 'Test',
          lastName: 'User',
        },
      });

      const job = await prisma.job.create({
        data: {
          url: 'https://example.com/job/1',
          ats: 'greenhouse',
          company: 'Test Company',
          title: 'Test Job',
        },
      });

      const lead = await prisma.jobLead.create({
        data: {
          profileId: profile.id,
          url: job.url,
          ats: job.ats,
          title: job.title,
          companyName: job.company,
          status: 'SHORTLISTED',
        },
      });

      const maxAgeDate = new Date(Date.now() - config.maxApplicationAgeMs - 1000);

      const application = await prisma.application.create({
        data: {
          profileId: profile.id,
          jobId: job.id,
          status: 'QUEUED',
          createdAt: maxAgeDate,
        },
      });

      await prisma.jobLead.update({
        where: { id: lead.id },
        data: { applicationId: application.id },
      });

      const result = await sweepExpiredApplications();

      expect(result.byState.MAX_AGE).toBe(1);

      const updatedApp = await prisma.application.findUnique({
        where: { id: application.id },
        select: { status: true, blockedReason: true },
      });

      expect(updatedApp?.status).toBe('FAILED');
      expect(updatedApp?.blockedReason).toContain('exceeded maximum age');
    });
  });

  describe('Conditional updates - race condition safety', () => {
    it('does not modify applications that progressed during sweep', async () => {
      const profile = await prisma.profile.create({
        data: {
          email: 'test@example.com',
          fullName: 'Test User',
          firstName: 'Test',
          lastName: 'User',
        },
      });

      const job = await prisma.job.create({
        data: {
          url: 'https://example.com/job/1',
          ats: 'greenhouse',
          company: 'Test Company',
          title: 'Test Job',
        },
      });

      const application = await prisma.application.create({
        data: {
          profileId: profile.id,
          jobId: job.id,
          status: 'PREPARING',
          workerId: 'worker-1',
          leaseExpiresAt: new Date(Date.now() - 1000), // Expired
        },
      });

      // Simulate the application progressing to SUBMITTED during the sweep
      await prisma.application.update({
        where: { id: application.id },
        data: { status: 'SUBMITTED' },
      });

      const result = await sweepExpiredApplications();

      // Should not count this as processed since it progressed
      expect(result.byState.PREPARING).toBeUndefined();

      const updatedApp = await prisma.application.findUnique({
        where: { id: application.id },
        select: { status: true },
      });

      // Should remain SUBMITTED, not be changed to FAILED
      expect(updatedApp?.status).toBe('SUBMITTED');
    });
  });
});
