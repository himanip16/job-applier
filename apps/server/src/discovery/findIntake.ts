import { prisma } from '../lib/db.js';
import { autoApply } from '../routes/leads/services/applicationService.js';
import { sameJobKey } from './alreadyDecided.js';
import { fromCatalog } from './catalog.js';
import { MAX_RECRAWL_MS } from './crawlTracker.js';
import { log } from './findLog.js';
import type { IntakeBatch, RunSession } from './findSession.js';
import { snapshot } from './findSession.js';
import type { BoardOutcome } from './findTypes.js';
import { admitRanked, type CompanyRejectionBreakdown } from './leadIntake.js';
import { postingUrlKey } from './postingIdentity.js';
import { noteExample, type Rejection } from './screening.js';
import type { DiscoveredJob } from './sources/index.js';
import type { TargetCompany } from './topCompanies.js';

// ---------------------------------------------------------------------------
// Intake batches
// ---------------------------------------------------------------------------
//
// Reads and intake are decoupled. The read phase fills the catalog and hands
// postings over; intake screens and saves them in batches while the reads
// continue. A crash loses at most the last batch, and the catalog sweep on
// the next run picks even that up, because every read posting is already in
// the catalog before it is admitted.

/**
 * Companies read between intake flushes. Intake used to run once after every
 * read finished, so a crash or timeout threw away the whole run's leads. Now
 * the worst a hard stop can lose is this many companies' postings - and even
 * those are in the catalog, so the next run's recovery sweep picks them up.
 */
const INTAKE_BATCH_COMPANIES = 5;

const rejectionLabels: Record<string, string> = {
  tooOld: 'too old', wrongDomain: 'wrong domain', tooSenior: 'too senior', tooJunior: 'too junior',
  otherCountry: 'location/country', offPlan: 'title mismatch', notAJob: 'not a job',
  alreadySeen: 'already seen', scoreBelow40: 'score < 40', queueFull: 'queue full',
};

/** Merge one admitRanked result into the run totals and its board outcomes. */
function mergeIntake(
  batch: IntakeBatch,
  fetchedBatch: { company: TargetCompany; registered: { id: string; name: string }; outcome: BoardOutcome }[],
  kept: Map<string, number>,
  companyRejections?: Map<string, CompanyRejectionBreakdown>,
): void {
  for (const [id, count] of kept) batch.keptByCompany.set(id, (batch.keptByCompany.get(id) ?? 0) + count);
  if (companyRejections) for (const [id, breakdown] of companyRejections) {
    const prev = batch.rejectionsByCompany.get(id);
    if (!prev) { batch.rejectionsByCompany.set(id, breakdown); continue; }
    for (const reason of Object.keys(breakdown.rejected) as Rejection[]) {
      prev.rejected[reason] += breakdown.rejected[reason];
      for (const title of breakdown.examples[reason]) noteExample(prev.examples[reason], title);
    }
  }
  for (const f of fetchedBatch) {
    f.outcome.kept = batch.keptByCompany.get(f.registered.id) ?? 0;
    const breakdown = batch.rejectionsByCompany.get(f.registered.id);
    if (!breakdown) continue;
    const rejections: Record<string, number> = {};
    for (const [reason, count] of Object.entries(breakdown.rejected)) {
      if (count > 0) rejections[rejectionLabels[reason] ?? reason] = count;
    }
    f.outcome.rejections = rejections;
    log(`  ${f.company.company}: ${JSON.stringify({ openings: f.outcome.openings, ...rejections, kept: f.outcome.kept })}`);
  }
}

/** Take everything read since the last flush through intake. */
async function admitPending(session: RunSession): Promise<void> {
  const { batch: state, fetched, intake, tally, progress, report, opts } = session;
  const batch = fetched.slice(state.admittedFetched);
  if (!batch.length) return;
  state.admittedFetched = fetched.length;
  for (const f of batch) for (const job of f.jobs) {
    state.offeredUrls.add(postingUrlKey(job.url));
    if (job.catalogId) state.offeredCatalogIds.add(job.catalogId);
  }
  const postings = batch.reduce((sum, f) => sum + f.jobs.length, 0);
  log(`intake batch: admitting ${postings} posting(s) from ${batch.length} company(ies) (${tally.saved} lead(s) saved so far)`);
  try {
    const { kept, companyRejections } = await admitRanked(
      intake, batch.map((f) => ({ company: f.registered, jobs: f.jobs })), tally, true, { fastMode: true },
    );
    mergeIntake(state, batch, kept, companyRejections);
  } catch (error) {
    // Never let an intake failure stop the reads: the postings are in the
    // catalog and the next run's recovery sweep can admit them.
    const message = (error as Error).message;
    report.errors.push({ where: 'intake', error: message });
    log(`intake batch failed: ${message}`);
  }
  progress.newLeads = tally.saved;
  opts.onProgress?.(snapshot(session));
  log(`intake batch done: ${tally.saved} lead(s) saved, ${tally.relevant} relevant posting(s)`);
}

/**
 * Flush in the background of the read loop. Serialized because several
 * workers finish companies at once, and intake mutates shared sets and the
 * tally. The threshold check runs inside the chain so concurrent callers
 * cannot all decide the same batch is ready.
 */
export function queueIntake(session: RunSession, force = false): Promise<void> {
  const state = session.batch;
  const run = state.chain.then(async () => {
    if (!force && session.progress.companiesDone - state.lastIntakeCompanies < INTAKE_BATCH_COMPANIES) return;
    state.lastIntakeCompanies = session.progress.companiesDone;
    await admitPending(session);
  });
  state.chain = run.catch(() => {});
  return run;
}

/**
 * Postings already in the catalog for companies this run is not reading
 * (skipped for cooldown) that have no decision yet: leftovers from a run
 * that died before its last intake batch. Only recently seen postings are
 * considered, so postings screened out on an earlier run are not re-screened
 * on every run.
 */
export async function admitUndecidedCatalog(session: RunSession, targets: TargetCompany[]): Promise<void> {
  if (!targets.length) return;
  const { batch: state, intake, tally, progress, report, opts } = session;
  const rows = await prisma.company.findMany({
    where: { OR: targets.map((c) => ({ source: c.source, handle: c.handle })) },
    select: { id: true, name: true, source: true, handle: true },
  });
  if (!rows.length) return;
  const companyById = new Map(rows.map((r) => [r.id, r]));
  const postings = await prisma.catalogPosting.findMany({
    where: {
      companyId: { in: rows.map((r) => r.id) },
      availability: { not: 'closed' },
      lastSeenAt: { gte: new Date(Date.now() - MAX_RECRAWL_MS) },
    },
  });
  const byCompany = new Map<string, { company: { id: string; name: string }; jobs: DiscoveredJob[] }>();
  for (const row of postings) {
    if (state.offeredCatalogIds.has(row.id)) continue;
    // Already screened and rejected for this profile: admitting it again only
    // burns time and adds phantom rejections to the report.
    if (intake.screened.has(row.id)) continue;
    const company = companyById.get(row.companyId)!;
    const job = fromCatalog(row, company);
    const urlKey = postingUrlKey(job.url);
    if (state.offeredUrls.has(urlKey) || intake.known.has(urlKey) || intake.knownPostings.has(row.id) || intake.decidedJobs.has(urlKey)) continue;
    if (intake.decidedJobs.has(sameJobKey(company.name, job.title))) continue;
    state.offeredUrls.add(urlKey);
    state.offeredCatalogIds.add(row.id);
    const entry = byCompany.get(row.companyId) ?? { company: { id: company.id, name: company.name }, jobs: [] };
    entry.jobs.push(job);
    byCompany.set(row.companyId, entry);
  }
  if (!byCompany.size) return;
  const batches = [...byCompany.values()];
  log(`catalog recovery: admitting ${batches.reduce((sum, b) => sum + b.jobs.length, 0)} undecided posting(s) from ${batches.length} company(ies) not read this run`);
  try {
    const { kept, companyRejections } = await admitRanked(intake, batches, tally, true, { fastMode: true });
    // Same merge as a normal intake batch: a company can appear in both, so
    // overwriting its breakdown would lose the earlier counts.
    mergeIntake(state, [], kept, companyRejections);
  } catch (error) {
    const message = (error as Error).message;
    report.errors.push({ where: 'catalog recovery', error: message });
    log(`catalog recovery failed: ${message}`);
  }
  progress.newLeads = tally.saved;
  opts.onProgress?.(snapshot(session));
  log(`catalog recovery done: ${tally.saved} lead(s) saved in total`);
}

/**
 * Queue the leads admitted so far for auto-apply (once per run).
 *
 * Best effort: a failure here must never take the search report with it. The
 * leads are already saved, so the worst case is that they wait for a manual
 * apply.
 */
export async function queueFreshApplications(session: RunSession): Promise<void> {
  const { batch, tally, intake, report } = session;
  if (batch.freshQueued || !tally.fresh.length) return;
  batch.freshQueued = true;
  log(`  Auto-queuing ${tally.fresh.length} new leads for application...`);
  try {
    const result = await autoApply(intake.profileId, tally.fresh.map((l) => l.id));
    log(`  Queued ${result.queued} applications, ${result.failed} failed`);
  } catch (error) {
    const message = (error as Error).message;
    report.errors.push({ where: 'auto-apply', error: message });
    log(`  Auto-queue failed (leads are saved; apply manually): ${message}`);
  }
}
