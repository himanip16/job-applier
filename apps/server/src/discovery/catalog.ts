import { createHash, randomUUID } from 'node:crypto';
import { prisma, Prisma, type CatalogPosting } from '../lib/db.js';
import { crawlCompany } from './crawlCompany.js';
import { recrawlAfter } from './crawlTracker.js';
import { wrongDomain } from './leadCleanup.js';
import { extractEvidence } from './evidence.js';
import { sourcePostingId } from './postingIdentity.js';
import { sourceById, type DiscoveredJob, type FetchHints } from './sources/index.js';
import type { WorkMode } from './sources/text.js';

export interface CatalogCompany { id: string; name: string; source: string; handle: string }
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const date = (value?: Date) => value && Number.isFinite(value.getTime()) ? value : null;
const json = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value));

export function collectionScope(complete: boolean, hints: FetchHints) {
  const scope = complete ? { queries: [] as string[], country: null } : {
    queries: [...new Set((hints.queries ?? []).map(q => q.trim().replace(/\s+/g, ' ').toLowerCase()))].sort(),
    country: hints.country?.code ?? null,
  };
  return { key: complete ? 'all' : hash(scope), scope };
}

export function fromCatalog(row: CatalogPosting, company: CatalogCompany): DiscoveredJob {
  return {
    catalogId: row.id, sourcePostingId: row.sourcePostingId, url: row.url, applyUrl: row.applyUrl,
    ats: company.source, companyName: company.name, title: row.title, location: row.location ?? undefined,
    remote: row.workMode as WorkMode, descriptionText: row.descriptionText,
    postedAt: row.postedAt ?? undefined, sourceUpdatedAt: row.sourceUpdatedAt ?? undefined,
    lastPublishedAt: row.lastPublishedAt ?? undefined, firstSeenAt: row.firstSeenAt,
    lastSeenAt: row.lastSeenAt,
    lastVerifiedOpenAt: row.lastVerifiedOpenAt ?? undefined,
  };
}

export async function readCatalog(company: CatalogCompany, ids?: string[], seenAt?: Date): Promise<DiscoveredJob[]> {
  const rows = await prisma.catalogPosting.findMany({ where: {
    companyId: company.id, availability: { not: 'closed' }, ...(ids ? { id: { in: ids } } : {}),
  } });
  // `seenAt` is when this snapshot was fetched: the posting is listed now even
  // when its content has not changed, which is what the staleness rule reads.
  return rows.map(row => (seenAt ? { ...fromCatalog(row, company), lastSeenAt: seenAt } : fromCatalog(row, company)));
}

const pending = new Map<string, Promise<DiscoveredJob[]>>();

/** Progress on stdout, matching the [find] lines findJobs.ts writes. */
const log = (message: string) => process.stdout.write(`[find:catalog] ${message}\n`);

/** A cache hit returns postings, never "skip this company" to the next person. */
export async function collectSource(
  company: CatalogCompany, hints: FetchHints = {},
  opts: { force?: boolean; fetchJobs?: () => Promise<DiscoveredJob[]> } = {},
): Promise<DiscoveredJob[]> {
  const complete = sourceById(company.source)?.completeCatalog === true;
  const scope = collectionScope(complete, hints);
  const key = `${company.id}:${scope.key}`;
  const running = pending.get(key);
  if (running) {
    log(`${company.name}: same read already in flight, joining it`);
    return running;
  }
  const task = collect(company, hints, opts, complete, scope);
  pending.set(key, task);
  try { return await task; } finally { pending.delete(key); }
}

async function collect(
  company: CatalogCompany, hints: FetchHints, opts: { force?: boolean; fetchJobs?: () => Promise<DiscoveredJob[]> },
  fullFeed: boolean, scope: ReturnType<typeof collectionScope>,
): Promise<DiscoveredJob[]> {
  const where = { companyId_scopeKey: { companyId: company.id, scopeKey: scope.key } };
  const started = new Date();
  await prisma.sourceSnapshot.upsert({ where, create: { companyId: company.id, scopeKey: scope.key, scope: json(scope.scope) }, update: {} });
  const token = randomUUID();
  // Database lease coalesces requests from separate server processes as well.
  // The recrawl window is the single freshness rule: selectCompanies already
  // skips a company read within it, so the snapshot must never outlive it.
  const ttl = recrawlAfter(company.source);
  for (;;) {
    const snapshot = await prisma.sourceSnapshot.findUniqueOrThrow({ where });
    if (snapshot.fetchedAt && ((!opts.force && Date.now() - snapshot.fetchedAt.getTime() < ttl) || snapshot.fetchedAt >= started)) {
      const ageSec = Math.round((Date.now() - snapshot.fetchedAt.getTime()) / 1000);
      log(`${company.name}: snapshot is fresh (${ageSec}s old, ttl ${Math.round(ttl / 1000)}s${opts.force ? ', force ignored' : ''}) - reusing ${snapshot.postingIds.length} catalog posting(s), no network read`);
      snapshot.warnings.forEach(w => hints.onWarning?.(w));
      return readCatalog(company, snapshot.postingIds, snapshot.fetchedAt ?? undefined);
    }
    const claim = await prisma.sourceSnapshot.updateMany({
      where: { id: snapshot.id, OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }] },
      data: { leaseToken: token, leaseUntil: new Date(Date.now() + 10 * 60_000), attemptedAt: new Date() },
    });
    if (claim.count) break;
    const waited = Math.round((Date.now() - started.getTime()) / 1000);
    if (Date.now() - started.getTime() > 60_000) throw new Error('Source is still being refreshed; try again shortly.');
    log(`${company.name}: another process holds the refresh lease (waited ${waited}s) - retrying in 500ms`);
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  log(`${company.name}: refresh lease acquired (${company.source}${opts.force ? ', forced' : ''}), fetching from the source`);
  try {
    const warnings: string[] = [];
    let rateLimited: string | null = null;
    const fetchHints = {
      ...hints,
      onWarning: (w: string) => { warnings.push(w); hints.onWarning?.(w); },
      onRateLimit: (m: string) => { rateLimited = m; hints.onRateLimit?.(m); },
    };
    let jobs: DiscoveredJob[];
    if (opts.fetchJobs) jobs = await opts.fetchJobs();
    else {
      const source = sourceById(company.source);
      if (source) jobs = await source.fetchJobs(company.handle, fetchHints);
      else {
        const result = await crawlCompany(company, null);
        try {
          if (result.error) throw new Error(result.error);
          jobs = result.jobs;
        } finally { await result.page?.close().catch(() => {}); }
      }
    }
    log(`${company.name}: source returned ${jobs.length} posting(s)`);
    // Validate before any write: malformed responses must never delete jobs.
    for (const job of jobs) {
      if (!job.url || !job.title || typeof job.descriptionText !== 'string') throw new Error('Incomplete source response');
      if (!/^https?:$/.test(new URL(job.url).protocol)) throw new Error('Invalid posting URL');
    }
    const fetchedCount = jobs.length;
    const allSourceIds = [...new Set(jobs.map(sourcePostingId))];

    // Silent failure detection: check if job count dropped significantly from historical baseline
    const recentSnapshots = await prisma.sourceSnapshot.findMany({
      where: { companyId: company.id, scopeKey: scope.key, lastError: null, fetchedAt: { not: null } },
      orderBy: { fetchedAt: 'desc' },
      take: 5,
      select: { fetchedCount: true, fetchedAt: true },
    });
    // Need at least 2 previous successful crawls to establish a baseline
    if (recentSnapshots.length >= 2) {
      const previousCounts = recentSnapshots.slice(1).map(s => s.fetchedCount);
      const avgPrevious = previousCounts.reduce((a, b) => a + b, 0) / previousCounts.length;
      // Alert if current count is less than 50% of historical average and absolute drop is >= 5 jobs
      if (avgPrevious >= 5 && fetchedCount < avgPrevious * 0.5) {
        const dropMsg = `Job count dropped from ${Math.round(avgPrevious)} (avg of last ${previousCounts.length} crawls) to ${fetchedCount}. Source may have changed or is returning incomplete results.`;
        warnings.push(dropMsg);
        hints.onWarning?.(dropMsg);
      }
    }

    // One shared, conservative product-domain filter. No personal constraints here.
    jobs = [...new Map(jobs.filter(job => !wrongDomain(job.title)).map(job => [sourcePostingId(job), job])).values()];
    const now = new Date();
    const ids = await prisma.$transaction(async tx => {
      // Lock and fence this snapshot before changing postings; an expired owner cannot commit.
      const fenced = await tx.sourceSnapshot.updateMany({ where: { ...where.companyId_scopeKey, leaseToken: token }, data: { leaseUntil: new Date(Date.now() + 120_000) } });
      if (!fenced.count) throw new Error('Source refresh lease was replaced');
      const previous = await tx.sourceSnapshot.findUniqueOrThrow({ where });
      const ids: string[] = [];
      const existing = new Map((await tx.catalogPosting.findMany({ where: { companyId: company.id } })).map(row => [row.sourcePostingId, row]));
      for (const job of jobs) {
        const id = sourcePostingId(job);
        const content = {
          url: job.url, applyUrl: job.applyUrl ?? job.url, title: job.title, location: job.location ?? null,
          workMode: job.remote, descriptionText: job.descriptionText,
          postedAt: date(job.postedAt), sourceUpdatedAt: date(job.sourceUpdatedAt), lastPublishedAt: date(job.lastPublishedAt),
          compensation: job.compensation ? json(job.compensation) : Prisma.DbNull,
        };
        const { postedAt: _posted, sourceUpdatedAt: _updated, lastPublishedAt: _published, ...meaningful } = content;
        const contentHash = hash(meaningful);
        const old = existing.get(id);
        if (old && old.contentHash === contentHash && old.availability === 'open' && !old.needsVerification) {
          ids.push(old.id);
          continue;
        }

        const row = await tx.catalogPosting.upsert({
          where: { companyId_sourcePostingId: { companyId: company.id, sourcePostingId: id } },
          create: { companyId: company.id, sourcePostingId: id, ...content, contentHash, evidence: json(extractEvidence(job.descriptionText, job.url, now)), lastSeenAt: now, availability: 'open', closedAt: null, needsVerification: false },
          update: { ...content, contentHash, evidence: json(extractEvidence(job.descriptionText, job.url, now)), lastSeenAt: now, availability: 'open', closedAt: null, needsVerification: false },
        });
        ids.push(row.id);
        // Backfill legacy matches once; new matches only reference this row.
        await tx.jobLead.updateMany({ where: { postingId: null, url: job.url }, data: {
          postingId: row.id, title: '', companyName: '', ats: '', location: null,
          descriptionText: null, postedAt: null, remote: false,
        } });
        if (old && old.contentHash !== contentHash) {
          await tx.jobLead.updateMany({ where: { postingId: row.id, status: 'NEW' }, data: { deepScored: false, scoreReasons: Prisma.DbNull } });
        }
      }
      const complete = fullFeed && warnings.length === 0 && !rateLimited;
      if (complete) {
        // A complete board listing every opening is authoritative: anything
        // missing from it is gone, so delete it (and its active cards) rather
        // than keeping a closed marker.
        const missing = await tx.catalogPosting.findMany({
          where: { companyId: company.id, sourcePostingId: { notIn: allSourceIds } },
          select: { id: true },
        });
        const missingIds = missing.map(row => row.id);
        if (missingIds.length) {
          await tx.jobLead.deleteMany({
            where: {
              postingId: { in: missingIds },
              OR: [{ status: { in: ['NEW', 'EXPIRED'] } }, { status: 'SHORTLISTED', applicationId: null }],
            },
          });
          await tx.catalogPosting.deleteMany({ where: { id: { in: missingIds } } });
        }
      } else {
        await tx.catalogPosting.updateMany({
          where: { id: { in: previous.postingIds.filter(id => !ids.includes(id)) }, needsVerification: false },
          data: { needsVerification: true },
        });
      }
      const snapshotIds = ids;
      await tx.sourceSnapshot.update({ where, data: { postingIds: snapshotIds, fetchedCount, keptCount: ids.length, fetchedAt: now, complete, warnings, lastError: null, leaseToken: null, leaseUntil: null } });
      await tx.company.update({
        where: { id: company.id },
        data: {
          lastCrawledAt: now,
          // "rate limited" keeps crawlTracker from counting this as a finished
          // read: the partial results are saved, but the next run retries.
          lastCrawlNote: rateLimited
            ? `rate limited: ${rateLimited}`
            : `${jobs.length} postings; ${complete ? 'complete feed' : 'scoped/partial coverage'}`,
          lastSuccessAt: now,
          failureCount: 0,
        },
      });
      return snapshotIds;
    }, { timeout: 120_000 });
    log(`${company.name}: catalog updated - ${ids.length} of ${fetchedCount} posting(s) kept, ${fullFeed && warnings.length === 0 ? 'complete feed' : 'scoped/partial coverage'}`);
    return readCatalog(company, ids, now);
  } catch (error) {
    log(`${company.name}: read failed - ${String(error)}`);
    await prisma.sourceSnapshot.updateMany({ where: { ...where.companyId_scopeKey, leaseToken: token }, data: { lastError: String(error), leaseToken: null, leaseUntil: null } });
    // A rate limit is the site asking for a slower pace, not a broken board:
    // note it differently so the watchlist does not read it as a failure, and
    // leave the failure backoff alone so the next run tries again soon.
    const rateLimited = /429|rate.?limit|too many requests/i.test(String(error));
    await prisma.company.update({
      where: { id: company.id },
      data: {
        lastCrawledAt: new Date(),
        lastCrawlNote: rateLimited ? `rate limited: ${String(error)}` : `failed: ${String(error)}`,
        ...(rateLimited ? {} : { lastFailureAt: new Date(), failureCount: { increment: 1 } }),
      },
    });
    throw error; // Last successful snapshot and posting availability remain intact.
  }
}
