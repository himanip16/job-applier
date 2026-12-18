import { randomUUID } from 'node:crypto';
import { prisma } from '../lib/db.js';
import { logger } from '../lib/logger.js';

const KEY = 'application-worker';
export const workerId = randomUUID();
const TTL = 60_000;
let owned = false;

/** One browser-owning worker per shared server. Never use session locks on a pool. */
export async function acquireWorker(): Promise<boolean> {
  try {
    await prisma.schedulerLease.upsert({ where: { leaseKey: KEY }, create: {
      leaseKey: KEY, instanceId: workerId, status: 'RELEASED', expiresAt: new Date(0),
    }, update: {} });
    const result = await prisma.schedulerLease.updateMany({
      where: { leaseKey: KEY, OR: [{ status: 'RELEASED' }, { expiresAt: { lt: new Date() } }] },
      data: { instanceId: workerId, status: 'ACTIVE', expiresAt: new Date(Date.now() + TTL), acquiredAt: new Date() },
    });
    owned = result.count === 1;
    if (owned) logger.info({ workerId, ttlMs: TTL }, '[worker] Application worker lease acquired');
    else logger.debug({ workerId }, '[worker] Application worker lease is held by another worker');
    return owned;
  } catch (error) {
    // Log but don't crash - the retry loop will try again
    logger.error({ error, workerId }, '[worker] Lease acquisition failed');
    return false;
  }
}

export async function renewWorker(): Promise<boolean> {
  try {
    const result = await prisma.schedulerLease.updateMany({
      where: { leaseKey: KEY, instanceId: workerId, status: 'ACTIVE', expiresAt: { gt: new Date() } },
      data: { heartbeatAt: new Date(), expiresAt: new Date(Date.now() + TTL) },
    });
    owned = result.count === 1;
    if (!owned) logger.warn({ workerId }, '[worker] Lease renewal found the lease lost or taken over');
    else logger.debug({ workerId, ttlMs: TTL }, '[worker] Lease renewed');
    return owned;
  } catch (error) {
    // Log but don't crash - the retry loop will try again
    logger.error({ error, workerId }, '[worker] Lease renewal failed');
    owned = false;
    return false;
  }
}

export async function assertWorker(): Promise<void> {
  try {
    if (!owned || !await prisma.schedulerLease.findFirst({
      where: { leaseKey: KEY, instanceId: workerId, status: 'ACTIVE', expiresAt: { gt: new Date() } },
    })) throw new Error('Application worker lease was lost; execution stopped.');
  } catch (error) {
    // Re-throw lease loss errors
    if (error instanceof Error && error.message.includes('lease was lost')) {
      logger.error({ workerId }, '[worker] Lease assertion failed: lease was lost');
      throw error;
    }
    // For Prisma connection errors (P1017, P2024), log but don't throw
    // These are transient and the renewal loop will handle them
    if (error && typeof error === 'object' && 'code' in error && (error.code === 'P1017' || error.code === 'P2024')) {
      logger.warn({ error, workerId }, '[worker] Lease assertion hit a transient connection error; continuing');
      return;
    }
    // Re-throw other errors
    logger.error({ error, workerId }, '[worker] Lease assertion failed');
    throw error;
  }
}

export async function releaseWorker(): Promise<void> {
  owned = false;
  logger.info({ workerId }, '[worker] Releasing application worker lease');
  await prisma.schedulerLease.updateMany({ where: { leaseKey: KEY, instanceId: workerId },
    data: { status: 'RELEASED', expiresAt: new Date() } });
}

export interface WorkerLeaseStatus {
  /** Whether some worker currently holds the lease - not whether this process does. */
  active: boolean;
  expiresAt: string | null;
  heartbeatAt: string | null;
}

/**
 * Worker health for the UI.
 *
 * The browser's SSE connection only proves the API is reachable, not that the
 * worker is running - they are separate processes in production. The lease row
 * is the one source of truth for "is a worker alive", so the run page reads it
 * from here rather than inferring it from event traffic.
 */
export async function workerLeaseStatus(): Promise<WorkerLeaseStatus> {
  const lease = await prisma.schedulerLease.findUnique({ where: { leaseKey: KEY } });
  const active = Boolean(lease && lease.status === 'ACTIVE' && lease.expiresAt > new Date());
  return {
    active,
    expiresAt: lease?.expiresAt.toISOString() ?? null,
    heartbeatAt: lease?.heartbeatAt.toISOString() ?? null,
  };
}
