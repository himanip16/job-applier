import path from 'node:path';
import { prisma, type Prisma } from '../lib/db.js';
import { bus } from '../lib/events.js';
import { config } from '../lib/config.js';
import { fileExists } from '../lib/files.js';
import { tailorResume } from './tailor.js';
import { renderCandidateContext } from '../llm/candidateContext.js';
import { renderResume } from './render.js';

/**
 * Resume preparation for an application, kept apart from application execution.
 *
 * The runner only consumes the result (the resume attached to the application);
 * everything about finding, matching, generating and attaching one lives here.
 * That is what makes it reusable: a second application for the same job, or a
 * reposted one, finds the earlier resume instead of paying for another pair of
 * model calls.
 */

/**
 * Logged when a bulk run is queued to tailor once it starts. The queue is in
 * memory, so after a restart this line is the only record that it wanted one.
 */
export const TAILOR_LATER_NOTE = 'Queued. Your resume will be tailored for this job when its turn comes.';

export interface PreparedResume {
  /** Null means no tailored resume was made or found; the run uses the default. */
  tailoredResumeId: string | null;
  /** True when an existing tailored resume was attached instead of generating. */
  reused: boolean;
  label?: string;
  /** 0-1 match score when reused. */
  matchScore?: number;
  /** Why preparation fell back, when it did. */
  error?: string;
}

// ------------------------------------------------------------ text matching ---

const STOPWORDS = new Set(
  (
    'the and for with you your our are will that this from have has been not but all can who what when ' +
    'where how their they them its it a an to of in on at as or by is be we us if so do does did was ' +
    'were would could should may might must more most than then there these those into over under ' +
    'about across per via etc eg ie also within without between through during before after while ' +
    'job role team work working experience years year including include includes new using use'
  ).split(' '),
);

/** The words that carry meaning: lowercased, no stopwords, no bare numbers. */
export function terms(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9+#.]+/)) {
    const word = raw.replace(/^\.+|\.+$/g, '');
    if (word.length < 3 || STOPWORDS.has(word) || /^\d+$/.test(word)) continue;
    out.add(word);
  }
  return out;
}

function intersection(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const word of a) if (b.has(word)) n++;
  return n;
}

/** How much of `a` is in `b` - 0 when `a` is empty. */
export function containment(a: Set<string>, b: Set<string>): number {
  return a.size ? intersection(a, b) / a.size : 0;
}

/** Symmetric overlap, used where both sides are equally "the subject". */
export function jaccard(a: Set<string>, b: Set<string>): number {
  const union = a.size + b.size - intersection(a, b);
  return union ? intersection(a, b) / union : 0;
}

export interface WantedJob {
  id: string;
  title: string;
  company: string;
  descriptionText: string | null;
}

export interface MatchCandidate {
  id: string;
  jobId: string | null;
  label: string;
  /** The tailored resume's own text. */
  text: string;
  /** The posting it was tailored for, when it is known. */
  sourceJob?: { title: string; company: string; descriptionText: string | null } | null;
}

/**
 * How well an existing tailored resume fits this job, 0-1.
 *
 * The job description is the comparison, because it is where skills,
 * responsibilities and experience requirements live. A shared title is worth
 * almost nothing on its own - "Software Engineer" at every company - so it is
 * only a small weight. The resume's actual content is scored too: how much of
 * this job's language it already speaks.
 */
export function scoreResumeMatch(wanted: WantedJob, candidate: MatchCandidate): number {
  const wantedTerms = terms(wanted.descriptionText ?? '');
  const resumeTerms = terms(candidate.text);
  const coverage = containment(wantedTerms, resumeTerms);
  const titleTerms = terms(`${wanted.title} ${wanted.company}`);
  const titleScore = containment(titleTerms, terms(candidate.label));

  const sourceDescription = candidate.sourceJob?.descriptionText;
  if (sourceDescription && sourceDescription.trim()) {
    const jobSimilarity = jaccard(wantedTerms, terms(sourceDescription));
    return 0.55 * jobSimilarity + 0.35 * coverage + 0.1 * titleScore;
  }
  // No source posting to compare against (tailored from pasted text): only the
  // resume's own content can justify reuse, never its title.
  return 0.75 * coverage + 0.25 * titleScore;
}

// ---------------------------------------------------------------- finding one ---

interface StoredTailoredResume {
  id: string;
  jobId: string | null;
  label: string;
  text: string;
  txtPath: string | null;
  docxPath: string | null;
  job: { id: string; title: string; company: string; descriptionText: string | null } | null;
}

/** Absolute path of the file that will actually be attached, if any is left. */
async function existingFile(row: StoredTailoredResume): Promise<string | null> {
  for (const relative of [row.docxPath, row.txtPath]) {
    if (!relative) continue;
    const absolute = path.resolve(config.storageDir, relative);
    if (await fileExists(absolute)) return absolute;
  }
  return null;
}

/**
 * The best existing tailored resume for this job, or null.
 *
 * A row whose file is gone is never returned: attaching it would fail halfway
 * through the form. An exact job id short-circuits - that is the same posting.
 */
export async function findReusableTailoredResume(
  profileId: string,
  job: WantedJob,
): Promise<{ id: string; jobId: string | null; label: string; score: number; file: string } | null> {
  const rows: StoredTailoredResume[] = await prisma.tailoredResume.findMany({
    where: { profileId },
    orderBy: { createdAt: 'desc' },
    // Bounded so a long history cannot make every application scan megabytes
    // of resume text; the newest ones are the ones worth reusing.
    take: 200,
    select: {
      id: true, jobId: true, label: true, text: true, txtPath: true, docxPath: true,
      job: { select: { id: true, title: true, company: true, descriptionText: true } },
    },
  });
  let best: { id: string; jobId: string | null; label: string; score: number; file: string } | null = null;
  for (const row of rows) {
    const file = await existingFile(row);
    if (!file) continue;
    if (row.jobId === job.id) return { id: row.id, jobId: row.jobId, label: row.label, score: 1, file };
    const score = scoreResumeMatch(job, {
      id: row.id, jobId: row.jobId, label: row.label, text: row.text, sourceJob: row.job,
    });
    if (score >= config.resumeReuseThreshold && (!best || score > best.score)) {
      best = { id: row.id, jobId: row.jobId, label: row.label, score, file };
    }
  }
  return best;
}

// ------------------------------------------------------------- preparing one ---

/**
 * Get a resume ready for one application: reuse the best match, generate one
 * only when nothing matches, and attach whatever came back.
 *
 * Never throws. A slow or failing model must not hold the application hostage:
 * the failure is logged, recorded in the result, and the run goes ahead with
 * the default resume.
 */
export async function prepareApplicationResume(applicationId: string): Promise<PreparedResume> {
  try {
    const app = await prisma.application.findUniqueOrThrow({
      where: { id: applicationId },
      include: { job: true, profile: { include: { facts: true, resumes: true } } },
    });
    const { job, profile: full } = app;

    // Already prepared (a retry, or the run was re-queued): nothing to do.
    if (app.tailoredResumeId) return { tailoredResumeId: app.tailoredResumeId, reused: true, matchScore: 1 };

    const reusable = await findReusableTailoredResume(full.id, job);
    if (reusable) {
      await prisma.application.update({ where: { id: applicationId }, data: { tailoredResumeId: reusable.id } });
      // Learn the job id so the next run matches exactly instead of by score.
      if (!reusable.jobId) {
        await prisma.tailoredResume.update({ where: { id: reusable.id }, data: { jobId: job.id } });
      }
      await bus.emitEvent(
        applicationId,
        'LOG',
        `Reusing the resume already tailored for this job ("${reusable.label}", ` +
          `${Math.round(reusable.score * 100)}% match) instead of making a new one.`,
      );
      return { tailoredResumeId: reusable.id, reused: true, label: reusable.label, matchScore: reusable.score };
    }

    if (!job.descriptionText || job.descriptionText.length < 200) {
      return { tailoredResumeId: null, reused: false };
    }
    const base = full.resumes.find((r) => r.isDefault) ?? full.resumes[0];
    const resumeText = base?.text ?? full.resumeText;
    if (!resumeText || resumeText.trim().length < 100) {
      return { tailoredResumeId: null, reused: false };
    }

    await bus.emitEvent(applicationId, 'LOG', 'Tailoring your resume for this job before starting…');
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      tailorResume({
        candidateContext: renderCandidateContext(full, resumeText),
        resumeText,
        jobTitle: job.title,
        companyName: job.company,
        jobDescription: job.descriptionText,
        signal: controller.signal,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Losing the race must also stop the model call, or it keeps
          // running (and billing) after the application has moved on.
          controller.abort();
          reject(new Error(`took longer than ${Math.round(config.tailorTimeoutMs / 60_000)} minutes`));
        }, config.tailorTimeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));

    const rendered = await renderResume(result.text, {
      profileName: full.fullName,
      slug: `${job.company}-${job.title}`,
    });

    const tailored = await prisma.tailoredResume.create({
      data: {
        profileId: full.id,
        jobId: job.id,
        baseResumeId: base?.id ?? null,
        label: `${job.title} at ${job.company}`,
        text: result.text,
        txtPath: rendered.txtPath,
        docxPath: rendered.docxPath,
        insertions: result.insertions as unknown as Prisma.InputJsonValue,
        unsupported: result.unsupported as unknown as Prisma.InputJsonValue,
        covered: result.covered as unknown as Prisma.InputJsonValue,
        coverage: result.coverage,
      },
    });
    await prisma.application.update({ where: { id: applicationId }, data: { tailoredResumeId: tailored.id } });
    // The outcome was previously only visible on failure; say it worked too.
    await bus.emitEvent(
      applicationId,
      'LOG',
      `Tailored resume ready (${Math.round(result.coverage)}% keyword coverage). Using it for this application.`,
    );
    return { tailoredResumeId: tailored.id, reused: false, label: tailored.label };
  } catch (err) {
    const message = (err as Error).message;
    console.error('Resume preparation failed:', err);
    await bus
      .emitEvent(applicationId, 'LOG', `Resume tailoring failed (${message}). Continuing with your default resume.`)
      .catch(() => {});
    return { tailoredResumeId: null, reused: false, error: message };
  }
}
