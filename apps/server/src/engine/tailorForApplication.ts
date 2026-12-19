import { prisma } from '../lib/db.js';
import { prepareApplicationResume, TAILOR_LATER_NOTE } from '../resume/applicationResumeService.js';

export { TAILOR_LATER_NOTE };

/**
 * Tailor (or reuse) the resume for one application and attach it.
 *
 * Thin compatibility wrapper over the resume service; new callers should use
 * `prepareApplicationResume` directly, which also reports whether the resume
 * was reused and why it fell back.
 */
export async function tailorForApplication(applicationId: string): Promise<string | null> {
  const prepared = await prepareApplicationResume(applicationId);
  return prepared.tailoredResumeId;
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
        { message: { startsWith: 'Resume tailoring failed' } },
        { message: { startsWith: 'Reusing the resume already tailored' } },
      ],
    },
    orderBy: { createdAt: 'desc' },
    select: { message: true },
  });
  return last?.message === TAILOR_LATER_NOTE;
}
