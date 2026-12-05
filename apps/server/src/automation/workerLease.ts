import { randomUUID } from 'node:crypto';
import { prisma } from '../lib/db.js';

const KEY = 'application-worker';
export const workerId = randomUUID();
const TTL = 60_000;
let owned = false;

/** One browser-owning worker per shared server. Never use session locks on a pool. */
export async function acquireWorker(): Promise<boolean> {
  await prisma.schedulerLease.upsert({ where: { leaseKey: KEY }, create: {
    leaseKey: KEY, instanceId: workerId, status: 'RELEASED', expiresAt: new Date(0),
  }, update: {} });
  const result = await prisma.schedulerLease.updateMany({
    where: { leaseKey: KEY, OR: [{ status: 'RELEASED' }, { expiresAt: { lt: new Date() } }] },
    data: { instanceId: workerId, status: 'ACTIVE', expiresAt: new Date(Date.now() + TTL), acquiredAt: new Date() },
  });
  owned = result.count === 1;
  return owned;
}

export async function renewWorker(): Promise<boolean> {
  const result = await prisma.schedulerLease.updateMany({
    where: { leaseKey: KEY, instanceId: workerId, status: 'ACTIVE', expiresAt: { gt: new Date() } },
    data: { heartbeatAt: new Date(), expiresAt: new Date(Date.now() + TTL) },
  });
  owned = result.count === 1;
  return owned;
}

export async function assertWorker(): Promise<void> {
  if (!owned || !await prisma.schedulerLease.findFirst({
    where: { leaseKey: KEY, instanceId: workerId, status: 'ACTIVE', expiresAt: { gt: new Date() } },
  })) throw new Error('Application worker lease was lost; execution stopped.');
}

export async function releaseWorker(): Promise<void> {
  owned = false;
  await prisma.schedulerLease.updateMany({ where: { leaseKey: KEY, instanceId: workerId },
    data: { status: 'RELEASED', expiresAt: new Date() } });
}
