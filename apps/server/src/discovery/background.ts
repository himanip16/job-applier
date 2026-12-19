import { randomUUID } from 'node:crypto';
import { countryByCode } from '@ja/shared';
import { prisma } from '../lib/db.js';
import { collectSource } from './catalog.js';
import { verifyPosting } from './digest.js';
import { purgeClosedPostings } from './removeClosed.js';
import { sourceById } from './sources/index.js';

/** Atomic Postgres lease; no session advisory locks on pooled connections. */
export async function runBackground<T>(name: string, run: () => Promise<T>): Promise<T | undefined> {
  const leaseKey = `catalog:${name}`;
  const instanceId = randomUUID();
  await prisma.schedulerLease.upsert({ where: { leaseKey }, create: {
    leaseKey, instanceId, expiresAt: new Date(0), status: 'RELEASED',
  }, update: {} });
  const claim = await prisma.schedulerLease.updateMany({
    where: { leaseKey, OR: [{ expiresAt: { lt: new Date() } }, { status: 'RELEASED' }] },
    data: { instanceId, status: 'ACTIVE', acquiredAt: new Date(), expiresAt: new Date(Date.now() + 10 * 60_000) },
  });
  if (!claim.count) return;
  const heartbeat = setInterval(() => {
    void prisma.schedulerLease.updateMany({ where: { leaseKey, instanceId, status: 'ACTIVE' }, data: { heartbeatAt: new Date(), expiresAt: new Date(Date.now() + 10 * 60_000) } }).catch(() => {});
  }, 30_000);
  heartbeat.unref();
  try { return await run(); }
  finally {
    clearInterval(heartbeat);
    await prisma.schedulerLease.updateMany({ where: { leaseKey, instanceId }, data: { status: 'RELEASED', expiresAt: new Date() } });
  }
}

export async function refreshPostings() {
  const companies = await prisma.company.findMany({ where: { enabled: true, verifiedAt: { not: null } }, include: { snapshots: true } });
  const report = { refreshed: 0, errors: [] as string[] };
  for (const company of companies) {
    const scopes = sourceById(company.source)?.completeCatalog || !company.snapshots.length
      ? [{ queries: ['software engineer'], country: null }]
      : company.snapshots.map(s => s.scope as { queries: string[]; country: string | null });
    for (const scope of scopes) {
      try {
        await collectSource(company, { queries: scope.queries, country: countryByCode(scope.country ?? undefined) });
        report.refreshed++;
      } catch (error) { report.errors.push(`${company.name}: ${String(error)}`); }
    }
  }
  // A disappearance from scoped results requests a check, never a global closure.
  const uncertain = await prisma.catalogPosting.findMany({ where: { needsVerification: true, availability: { not: 'closed' } }, take: 50, orderBy: { lastSeenAt: 'asc' } });
  for (const posting of uncertain) await verifyPosting(posting.id);
  // Closed postings are deleted everywhere else; clean up any legacy marked rows.
  await purgeClosedPostings();
  return report;
}
