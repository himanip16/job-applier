import { randomUUID } from 'node:crypto';
import { prisma } from '../lib/db.js';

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
    return owned;
  } catch (error) {
    // Log but don't crash - the retry loop will try again
    console.error('[worker] Lease acquisition failed:', error);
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
    return owned;
  } catch (error) {
    // Log but don't crash - the retry loop will try again
    console.error('[worker] Lease renewal failed:', error);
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
    // Re-throw lease loss errors, but log transient DB errors
    if (error instanceof Error && error.message.includes('lease was lost')) {
      throw error;
    }
    console.error('[worker] Lease assertion failed (transient):', error);
    // Don't throw on transient errors - let the renewal loop handle it
  }
}

export async function releaseWorker(): Promise<void> {
  owned = false;
  await prisma.schedulerLease.updateMany({ where: { leaseKey: KEY, instanceId: workerId },
    data: { status: 'RELEASED', expiresAt: new Date() } });
}
