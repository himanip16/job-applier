import { prisma, type Prisma } from '../lib/db.js';
import { bus } from '../lib/events.js';
import { config } from '../lib/config.js';
import { tailorResume } from '../resume/tailor.js';
import { renderCandidateContext } from '../llm/candidateContext.js';
import { renderResume } from '../resume/render.js';

/**
 * Logged when a bulk run is queued to tailor once it starts. The queue is in
 * memory, so after a restart this line is the only record that it wanted one.
 */
export const TAILOR_LATER_NOTE = 'Queued. Your resume will be tailored for this job when its turn comes.';

/**
 * Compare labels the way a human would: ignore case, punctuation and spacing.
 * "Java Full Stack Developer - AiDP at Apple" and "java full stack developer
 * aidp at apple" are the same role.
 */
function matchKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * An existing tailored resume that fits this job, if there is one.
 *
 * The same posting comes back around - repostings, retries, an application
 * re-queued after a blocker - and tailoring is two expensive model calls. So
 * before making a new one, look through everything already made for this
 * profile: an exact job id wins, otherwise the visible "title at company"
 * label has to match.
 */
async function findReusableResume(
  profileId: string,
  job: { id: string; title: string; company: string },
): Promise<{ id: string; jobId: string | null; label: string } | null> {
  const rows = await prisma.tailoredResume.findMany({
    where: { profileId },
    orderBy: { createdAt: 'desc' },
    select: { id: true, jobId: true, label: true },
  });
  const wanted = matchKey(`${job.title} at ${job.company}`);
  return rows.find((r) => r.jobId === job.id) ?? rows.find((r) => matchKey(r.label) === wanted) ?? null;
}

/**
 * Tailor the resume for one application and attach it.
 *
 * Reuses a resume already tailored for the same job before calling a model.
 * Never throws: a slow or failing model must not hold the application hostage,
 * so it says why and the run goes ahead with the default resume.
 */
export async function tailorForApplication(applicationId: string): Promise<string | null> {
  try {
    const app = await prisma.application.findUniqueOrThrow({
      where: { id: applicationId },
      include: { job: true, profile: { include: { facts: true, resumes: true } } },
    });
    const { job, profile: full } = app;

    // Already prepared (a retry, or the run was re-queued): nothing to do.
    if (app.tailoredResumeId) return app.tailoredResumeId;

    const reusable = await findReusableResume(full.id, job);
    if (reusable) {
      await prisma.application.update({ where: { id: applicationId }, data: { tailoredResumeId: reusable.id } });
      // Learn the job id so the next run matches exactly instead of by label.
      if (!reusable.jobId) {
        await prisma.tailoredResume.update({ where: { id: reusable.id }, data: { jobId: job.id } });
      }
      await bus.emitEvent(
        applicationId,
        'LOG',
        `Reusing the resume already tailored for this job ("${reusable.label}") instead of making a new one.`,
      );
      return reusable.id;
    }

    if (!job.descriptionText || job.descriptionText.length < 200) return null;

    const base = full.resumes.find((r) => r.isDefault) ?? full.resumes[0];
    const resumeText = base?.text ?? full.resumeText;
    if (!resumeText || resumeText.trim().length < 100) return null;

    // The run does not start until this is done, so say so - otherwise
    // the page just reads "waiting" for as long as the model takes.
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
    return tailored.id;
  } catch (err) {
    console.error('Auto-tailor resume failed:', err);
    await bus
      .emitEvent(
        applicationId,
        'LOG',
        `Resume tailoring skipped (${(err as Error).message}). Applying with your default resume.`,
      )
      .catch(() => {});
    return null;
  }
}

/** Whether a queued application was waiting to be tailored when the process died. */
export async function wantedTailoring(applicationId: string): Promise<boolean> {
  const app = await prisma.application.findUnique({
    where: { id: applicationId },
    select: { tailoredResumeId: true },
  });
  if (!app || app.tailoredResumeId) return false;
  // The latest word on tailoring decides: a note followed by an attempt that
  // failed means it already had its go.
  const last = await prisma.applicationEvent.findFirst({
    where: {
      applicationId,
      OR: [
        { message: TAILOR_LATER_NOTE },
        { message: { startsWith: 'Tailoring your resume for this job' } },
        { message: { startsWith: 'Resume tailoring skipped' } },
        { message: { startsWith: 'Reusing the resume already tailored' } },
        { message: { startsWith: 'Tailored resume ready' } },
      ],
    },
    orderBy: { createdAt: 'desc' },
    select: { message: true },
  });
  return last?.message === TAILOR_LATER_NOTE;
}
