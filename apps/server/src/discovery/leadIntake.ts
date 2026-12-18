import { prisma, type Prisma } from '../lib/db.js';
import { decidedPostings, sameJobKey } from './alreadyDecided.js';
import type { DeepScoreEntry } from './deepScore.js';
import { canonicalUrl } from './jobSearchUtils.js';
import { postingUrlKey } from './postingIdentity.js';
import { type IntakeRules, noteExample, type Rejection, screen } from './screening.js';
import { rememberScreenedPostings, screenedPostingIds } from './screenMemory.js';
import { locationPenalty } from './leadCleanup.js';
import { type ScoringContext, scoreLexically, serialiseReasons } from './scoring.js';
import type { DiscoveredJob } from './sources/index.js';

/**
 * The one door every discovered posting comes through on its way to the queue.
 *
 * "Find jobs" and "Re-check known boards" used to each have their own copy of
 * this loop, and they drifted: the re-check never learned about the country
 * you asked for, so it filled a Bangalore search with Toronto, Lagos and
 * "Remote - USA". Now both call this, and a rule added here applies to both.
 */

/** Lexical-score bands of postings that passed every screening rule. */
export interface ScoreBands {
  under15: number;
  from15to24: number;
  from25to39: number;
  from40: number;
}

export const emptyScoreBands = (): ScoreBands => ({ under15: 0, from15to24: 0, from25to39: 0, from40: 0 });

export interface IntakeTally {
  saved: number;
  /** Postings that passed every rule, whether new or already known. */
  relevant: number;
  /** Of those, how many said nothing about where the job is, and were kept unplaced. */
  unknownLocation: number;
  rejected: Record<Rejection, number>;
  /** A few distinct titles behind each rejection, so an over-strict rule shows itself. */
  examples: Record<Rejection, string[]>;
  /** Scored postings by band, so the cutoff can be judged against the distribution. */
  scoreBands: ScoreBands;
  /** Scored postings just under the run's cutoff that a lower one would have kept. */
  nearMiss: number;
  /** The score cutoff this run used (25 fast, 40 normal). */
  scoreCutoff: number;
  errors: { where: string; error: string }[];
  /** The new leads, for the model pass over the most promising. */
  fresh: DeepScoreEntry[];
}

export const emptyTally = (): IntakeTally => ({
  saved: 0,
  relevant: 0,
  unknownLocation: 0,
  rejected: { tooOld: 0, wrongDomain: 0, tooSenior: 0, tooJunior: 0, otherCountry: 0, offPlan: 0, notAJob: 0, alreadySeen: 0, scoreBelow40: 0, queueFull: 0 },
  examples: { tooOld: [], wrongDomain: [], tooSenior: [], tooJunior: [], otherCountry: [], offPlan: [], notAJob: [], alreadySeen: [], scoreBelow40: [], queueFull: [] },
  scoreBands: emptyScoreBands(),
  nearMiss: 0,
  scoreCutoff: 40,
  errors: [],
  fresh: [],
});

/** Rejection reasons tracked per company for reporting. */
export interface CompanyRejectionBreakdown {
  companyId: string;
  companyName: string;
  /** Count of rejections per reason. */
  rejected: Record<Rejection, number>;
  /** Example titles per rejection reason (up to 10). */
  examples: Record<Rejection, string[]>;
}

export const emptyCompanyRejectionBreakdown = (companyId: string, companyName: string): CompanyRejectionBreakdown => ({
  companyId,
  companyName,
  rejected: { tooOld: 0, wrongDomain: 0, tooSenior: 0, tooJunior: 0, otherCountry: 0, offPlan: 0, notAJob: 0, alreadySeen: 0, scoreBelow40: 0, queueFull: 0 },
  examples: { tooOld: [], wrongDomain: [], tooSenior: [], tooJunior: [], otherCountry: [], offPlan: [], notAJob: [], alreadySeen: [], scoreBelow40: [], queueFull: [] },
});

/**
 * Records one rejection everywhere it is reported: the run tally and, when
 * breakdowns are tracked, the posting's company. Every rejection path must go
 * through this or the per-company sums stop matching the tally.
 */
export type RejectFn = (reason: Rejection, company: { id: string; name: string }, title: string) => void;

export function makeReject(tally: IntakeTally, companyRejections?: Map<string, CompanyRejectionBreakdown>): RejectFn {
  return (reason, company, title) => {
    tally.rejected[reason]++;
    noteExample(tally.examples[reason], title);
    const breakdown = companyRejections?.get(company.id);
    if (breakdown) {
      breakdown.rejected[reason]++;
      noteExample(breakdown.examples[reason], title);
    }
  };
}

/**
 * Everything a run needs to save leads: who for, what is already known, and
 * how to score. Built once per run, not once per posting.
 */
export interface Intake {
  profileId: string;
  rules: IntakeRules;
  scoring: ScoringContext;
  /** Canonical URLs already in the queue, decided or not. Grows as leads are saved. */
  known: Set<string>;
  knownPostings: Set<string>;
  /** postingUrlKey and sameJobKey of postings dismissed, saved or applied to, under whatever URL. */
  decidedJobs: Set<string>;
  /**
   * Catalog posting ids this profile already screened and rejected. Skipped
   * silently: counting them as rejections again is exactly the inflated report
   * this exists to prevent. Grows as this run rejects postings.
   */
  screened: Set<string>;
}

export async function openIntake(profileId: string, rules: IntakeRules, scoring: ScoringContext): Promise<Intake> {
  const [rows, decided, screened] = await Promise.all([
    prisma.jobLead.findMany({ where: { profileId }, select: { url: true, postingId: true } }),
    decidedPostings(profileId),
    screenedPostingIds(profileId),
  ]);
  const known = new Set(rows.map((l) => postingUrlKey(l.url)));
  // Includes runs started from a pasted URL, which never had a lead.
  for (const url of decided.urls) known.add(postingUrlKey(url));
  return { profileId, rules: { ...rules, candidateYears: scoring.candidateYears }, scoring, known, knownPostings: new Set(rows.flatMap(r => r.postingId ? [r.postingId] : [])), decidedJobs: decided.jobs, screened };
}

/** Rows per insert: 14 columns a row keeps this far under Postgres's 65,535 bind parameters. */
const INSERT_BATCH = 500;

interface PendingLead {
  named: DiscoveredJob;
  lexScore: number;
  data: Prisma.JobLeadCreateManyInput;
}

/**
 * Screen one company's postings and save the survivors as leads.
 *
 * A lead already in the queue is never re-created: re-offering a job someone
 * rejected last week is how a triage queue stops being used.
 */
export async function admit(
  intake: Intake,
  company: { id: string; name: string },
  jobs: DiscoveredJob[],
  tally: IntakeTally,
  reject: RejectFn,
): Promise<number> {
  const pending: PendingLead[] = [];
  const screenedOut: Array<{ postingId: string; reason: string }> = [];
  for (const job of jobs) {
    // Already evaluated and turned away for this profile: skip before the
    // rules run, and without counting it as a rejection again.
    if (job.catalogId && intake.screened.has(job.catalogId)) continue;
    const rejection = screen(job, intake.rules);
    if (rejection) {
      reject(rejection, company, job.title);
      if (job.catalogId) screenedOut.push({ postingId: job.catalogId, reason: rejection });
      continue;
    }
    tally.relevant++;
    // No location passes the country rule because it cannot be ruled out, not
    // because it matched. Counted, so the report can say how many.
    if (job.remote !== 'remote' && !job.location?.trim()) tally.unknownLocation++;

    const canonical = postingUrlKey(job.url);
    if (intake.known.has(canonical) || (job.catalogId && intake.knownPostings.has(job.catalogId))) {
      // Attach legacy URL-only leads without changing their saved decisions.
      if (job.catalogId) await prisma.jobLead.updateMany({
        where: { profileId: intake.profileId, url: job.url, postingId: null },
        data: { postingId: job.catalogId, title: '', companyName: '', ats: '', location: null, descriptionText: null, postedAt: null, remote: false },
      });
      reject('alreadySeen', company, job.title);
      continue;
    }
    intake.known.add(canonical);
    if (job.catalogId) intake.knownPostings.add(job.catalogId);

    const named: DiscoveredJob = { ...job, companyName: company.name || job.companyName };
    // The same role re-listed under a new link, or found on another board.
    const urlKey = postingUrlKey(job.url);
    const jobKey = named.companyName && job.title ? sameJobKey(named.companyName, job.title) : null;
    if (intake.decidedJobs.has(urlKey) || (jobKey && intake.decidedJobs.has(jobKey))) {
      reject('alreadySeen', company, job.title);
      continue;
    }
    const lex = scoreLexically(named, intake.scoring);
    // A job abroad that says nothing about sponsorship is kept, but ranked
    // below one with a clear path here.
    const penalty = locationPenalty(named.location, named.remote, named.descriptionText);
    const score = Math.max(0, lex.score - penalty);
    pending.push({
      named,
      lexScore: score,
      data: {
        profileId: intake.profileId,
        companyId: company.id,
        postingId: job.catalogId,
        url: job.url,
        ats: job.catalogId ? '' : job.ats,
        title: job.catalogId ? '' : job.title,
        companyName: job.catalogId ? '' : named.companyName,
        location: job.catalogId ? null : job.location ?? null,
        remote: !job.catalogId && job.remote === 'remote',
        descriptionText: job.catalogId ? null : job.descriptionText,
        // Only the date the source gave; never a guess.
        postedAt: !job.catalogId && job.postedAt && !Number.isNaN(job.postedAt.getTime()) ? job.postedAt : null,
        score,
        scoreReasons: penalty
          ? { ...(serialiseReasons(lex, null) as Record<string, unknown>), locationPenalty: penalty }
          : serialiseReasons(lex, null),
        scoredAt: new Date(),
        deepScored: false,
      },
    });
  }

  if (screenedOut.length) {
    await rememberScreenedPostings(intake.profileId, screenedOut);
    for (const p of screenedOut) intake.screened.add(p.postingId);
  }

  let saved = 0;
  for (let i = 0; i < pending.length; i += INSERT_BATCH) {
    saved += await insertLeads(pending.slice(i, i + INSERT_BATCH), tally, company, reject);
  }
  return saved;
}

/** Create personal records only for the best new candidates that fit in the queue. */
export async function admitRanked(
  intake: Intake,
  batches: Array<{ company: { id: string; name: string }; jobs: DiscoveredJob[] }>,
  tally: IntakeTally,
  trackCompanyRejections?: boolean,
  opts?: { fastMode?: boolean },
): Promise<{ kept: Map<string, number>; companyRejections?: Map<string, CompanyRejectionBreakdown> }> {
  const fastMode = opts?.fastMode ?? false;
  tally.scoreCutoff = fastMode ? 25 : 40;
  // In fast mode, skip the queue count query since capacity is infinite
  const waiting = fastMode ? 0 : await prisma.jobLead.count({ where: { profileId: intake.profileId, status: 'NEW' } });
  // In fast mode, use a much higher capacity limit to queue more jobs quickly
  const capacity = fastMode ? Number.POSITIVE_INFINITY : Math.max(0, 100 - waiting);

  // Initialize company rejection tracking if requested
  const companyRejections = trackCompanyRejections ? new Map<string, CompanyRejectionBreakdown>() : undefined;
  if (trackCompanyRejections) {
    for (const { company } of batches) {
      companyRejections!.set(company.id, emptyCompanyRejectionBreakdown(company.id, company.name));
    }
  }

  const reject = makeReject(tally, companyRejections);
  const allItems = batches.flatMap(({ company, jobs }) => jobs.map(job => ({ company, job })));

  const candidates: Array<{ company: { id: string; name: string }; job: DiscoveredJob; score: number }> = [];
  const rejected: Array<{ company: { id: string; name: string }; job: DiscoveredJob; reason: Rejection }> = [];
  // This pass runs before any insert, so intake.known cannot see this run's
  // own survivors. Without these sets a repeated URL would hold a capacity
  // slot here and only be dropped as alreadySeen inside admit(), leaving the
  // queue short while other candidates waited.
  const seenUrls = new Set<string>();
  const seenPostings = new Set<string>();
  // Rejections worth remembering: a posting's merits, not the queue's state.
  // alreadySeen is covered by leads and decidedJobs; queueFull may get a slot next run.
  const screenedOut: Array<{ postingId: string; reason: string }> = [];

  for (const item of allItems) {
    // Screened and rejected for this profile already: do not evaluate or count it again.
    if (item.job.catalogId && intake.screened.has(item.job.catalogId)) continue;
    const rejection = screen(item.job, intake.rules);
    if (rejection) {
      reject(rejection, item.company, item.job.title);
      rejected.push({ company: item.company, job: item.job, reason: rejection });
      if (item.job.catalogId) screenedOut.push({ postingId: item.job.catalogId, reason: rejection });
      continue;
    }
    const urlKey = postingUrlKey(item.job.url);
    const companyName = item.company.name || item.job.companyName;
    const jobKey = companyName && item.job.title ? sameJobKey(companyName, item.job.title) : null;
    const known = intake.known.has(urlKey) || intake.decidedJobs.has(urlKey) || (jobKey && intake.decidedJobs.has(jobKey)) || (item.job.catalogId && intake.knownPostings.has(item.job.catalogId));
    if (known) {
      reject('alreadySeen', item.company, item.job.title);
      rejected.push({ company: item.company, job: item.job, reason: 'alreadySeen' });
      continue;
    }
    // Score only the survivors. The location penalty is part of the score, so
    // it decides ordering and the cutoff exactly like a weaker match would.
    const lex = scoreLexically(item.job, intake.scoring);
    const score = Math.max(0, lex.score - locationPenalty(item.job.location, item.job.remote, item.job.descriptionText));
    // In fast mode, use a lower score threshold (25 instead of 40)
    // In normal mode, use the 40 threshold
    const scoreThreshold = fastMode ? 25 : 40;
    tally.scoreBands[score < 15 ? 'under15' : score < 25 ? 'from15to24' : score < 40 ? 'from25to39' : 'from40']++;
    if (score < scoreThreshold && score >= scoreThreshold - 15) tally.nearMiss++;
    if (score < scoreThreshold) {
      reject('scoreBelow40', item.company, item.job.title);
      rejected.push({ company: item.company, job: item.job, reason: 'scoreBelow40' });
      if (item.job.catalogId) screenedOut.push({ postingId: item.job.catalogId, reason: 'scoreBelow40' });
      continue;
    }
    if (seenUrls.has(urlKey) || (item.job.catalogId && seenPostings.has(item.job.catalogId))) {
      reject('alreadySeen', item.company, item.job.title);
      rejected.push({ company: item.company, job: item.job, reason: 'alreadySeen' });
      continue;
    }
    seenUrls.add(urlKey);
    if (item.job.catalogId) seenPostings.add(item.job.catalogId);
    candidates.push({ ...item, score });
  }

  if (screenedOut.length) {
    await rememberScreenedPostings(intake.profileId, screenedOut);
    for (const p of screenedOut) intake.screened.add(p.postingId);
  }

  // Sort candidates: by newest in fast mode, by score otherwise
  if (fastMode) {
    const when = (x: { job: DiscoveredJob }) => (x.job.postedAt ?? x.job.firstSeenAt)?.getTime() ?? 0;
    candidates.sort((a, b) => when(b) - when(a) || a.job.url.localeCompare(b.job.url));
  } else {
    candidates.sort((a, b) => b.score - a.score || a.job.url.localeCompare(b.job.url));
  }

  // Track queue full rejections
  if (candidates.length > capacity) {
    const overflow = candidates.slice(capacity);
    for (const item of overflow) {
      reject('queueFull', item.company, item.job.title);
    }
  }

  const kept = new Map<string, number>();
  // Group jobs by company to batch inserts
  const byCompany = new Map<string, { company: { id: string; name: string }; jobs: DiscoveredJob[] }>();
  for (const { company, job } of candidates.slice(0, capacity)) {
    const entry = byCompany.get(company.id) ?? { company, jobs: [] };
    entry.jobs.push(job);
    byCompany.set(company.id, entry);
  }
  for (const { company, jobs } of byCompany.values()) {
    kept.set(company.id, (kept.get(company.id) ?? 0) + await admit(intake, company, jobs, tally, reject));
  }

  return { kept, companyRejections };
}

/**
 * One insert for the whole batch. Rows come back keyed by url, which is unique
 * within a batch because admit() already dropped repeat canonical URLs.
 */
async function insertLeads(batch: PendingLead[], tally: IntakeTally, company: { id: string; name: string }, reject: RejectFn): Promise<number> {
  const failed = new Set<string>();
  const duplicates = new Set<string>();
  let created: { id: string; url: string }[];
  try {
    created = await prisma.jobLead.createManyAndReturn({
      data: batch.map((p) => p.data),
      // A lead saved since openIntake (another run, same URL) is skipped, not an error.
      skipDuplicates: true,
      select: { id: true, url: true },
    });
  } catch {
    // One bad row fails the whole insert. Retry singly so only that row is lost and reported.
    created = [];
    for (const p of batch) {
      try {
        created.push(await prisma.jobLead.create({ data: p.data, select: { id: true, url: true } }));
      } catch (err) {
        const error = err as { code?: string };
        // P2002 is Prisma's unique constraint violation - count as duplicate, not error
        if (error.code === 'P2002') {
          duplicates.add(p.data.url);
          reject('alreadySeen', company, p.named.title);
        } else {
          failed.add(p.data.url);
          tally.errors.push({ where: `saving ${p.data.url}`, error: (err as Error).message });
        }
      }
    }
  }

  const idByUrl = new Map(created.map((r) => [r.url, r.id]));
  let saved = 0;
  for (const p of batch) {
    const id = idByUrl.get(p.data.url);
    if (!id) {
      if (!failed.has(p.data.url) && !duplicates.has(p.data.url)) reject('alreadySeen', company, p.named.title);
      continue;
    }
    saved++;
    tally.saved++;
    tally.fresh.push({ id, job: p.named, lexScore: p.lexScore });
  }
  return saved;
}
