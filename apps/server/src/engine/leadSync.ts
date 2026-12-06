import { prisma, type AppStatus, type LeadStatus, type Prisma } from '../lib/db.js';

/**
 * Keeps a Find-work card in step with its application:
 *
 *   run in flight (or waiting on you) -> Processing (SHORTLISTED + applicationId)
 *   submitted                         -> Applied
 *   failed or cancelled               -> back to For you, unlinked
 *
 * Processing is not its own LeadStatus: it is a Saved card with a run attached,
 * which leadListing splits into its own tab. Plain Saved never has one.
 */
type Target = { status: LeadStatus; linked: boolean };

function targetFor(app: AppStatus | null): Target {
  if (app === 'SUBMITTED') return { status: 'APPLIED', linked: true };
  if (app === null || app === 'FAILED' || app === 'CANCELLED') return { status: 'NEW', linked: false };
  return { status: 'SHORTLISTED', linked: true };
}

/**
 * Which cards a run may move to `target`. Each case is as narrow as it can be,
 * because two runs can share a posting and one must not move the other's card.
 */
function movable(target: Target, applicationId: string): Prisma.JobLeadWhereInput[] {
  const thisRunsApplied: Prisma.JobLeadWhereInput = { status: 'APPLIED', applicationId };
  if (target.status === 'APPLIED') {
    // Submitting wins over a dismissal.
    return [{ status: { in: ['NEW', 'SHORTLISTED', 'EXPIRED', 'REJECTED'] } }, thisRunsApplied];
  }
  if (target.status === 'NEW') {
    // Only this run's own Processing card goes back to For you. Before, any Saved card for the
    // same URL did too (the user's own Saved card, another run's card), and Expired ones came back to life.
    return [{ status: 'SHORTLISTED', applicationId }, thisRunsApplied];
  }
  // In flight: take a free card, or this run's own. A card another run is on stays with that run.
  return [
    { status: { in: ['NEW', 'EXPIRED'] } },
    { status: 'SHORTLISTED', OR: [{ applicationId: null }, { applicationId }] },
    thisRunsApplied,
  ];
}

/** Move the matching cards, skipping the ones already there so decidedAt is not rewritten on every call. */
async function moveCards(application: { profileId: string; job: { url: string } }, applicationId: string, target: Target) {
  await prisma.jobLead.updateMany({
    where: {
      profileId: application.profileId,
      url: application.job.url,
      OR: movable(target, applicationId),
      NOT: { status: target.status, applicationId: target.linked ? applicationId : null },
    },
    data: { status: target.status, applicationId: target.linked ? applicationId : null, decidedAt: new Date() },
  });
}

/**
 * Move the card(s) for this application to where its status says.
 *
 * Matched by the posting URL, which is what both records are keyed on, so a
 * run started from a pasted URL (Runs page, a job page) moves its card too.
 * Only ever updates existing leads - never creates one - and never moves an
 * Applied card on behalf of a different run.
 */
export async function syncLead(applicationId: string): Promise<void> {
  const application = await prisma.application.findUnique({
    where: { id: applicationId },
    select: { status: true, profileId: true, job: { select: { url: true } } },
  });
  if (!application) return;
  await moveCards(application, applicationId, targetFor(application.status));
}

/** A submitted application moves its card to Applied. */
export const markLeadApplied = syncLead;

/**
 * Re-sort every card a run has touched, from before Applied meant submitted:
 * each goes wherever its application says now, and Applied cards whose
 * application no longer exists go back to For you. Idempotent; run at boot.
 */
export async function reconcileLeads(): Promise<Record<string, number>> {
  const leads = await prisma.jobLead.findMany({
    where: { OR: [{ status: 'APPLIED' }, { status: 'SHORTLISTED', applicationId: { not: null } }] },
    select: { id: true, status: true, applicationId: true },
  });
  const ids = [...new Set(leads.map((l) => l.applicationId).filter((id): id is string => !!id))];
  const apps = new Map(
    (await prisma.application.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } })).map(
      (a) => [a.id, a.status],
    ),
  );

  const moved: Record<string, number> = {};
  for (const lead of leads) {
    // An Applied card that never had a run (marked by hand) has nothing to reconcile against.
    // Treating "no run" as "run is gone" sent it back to For you, and the job got applied to twice.
    if (lead.status === 'APPLIED' && !lead.applicationId) continue;

    const target = targetFor(lead.applicationId ? (apps.get(lead.applicationId) ?? null) : null);
    const applicationId = target.linked ? lead.applicationId : null;
    if (target.status === lead.status && applicationId === lead.applicationId) continue;
    await prisma.jobLead.update({ where: { id: lead.id }, data: { status: target.status, applicationId } });
    const label = target.status === 'SHORTLISTED' ? 'Processing' : target.status === 'NEW' ? 'For you' : 'Applied';
    moved[label] = (moved[label] ?? 0) + 1;
  }
  return moved;
}

/** A run was queued: its card shows under Processing until the run ends. */
export async function markLeadProcessing(applicationId: string): Promise<void> {
  const application = await prisma.application.findUnique({
    where: { id: applicationId },
    select: { profileId: true, job: { select: { url: true } } },
  });
  if (!application) return;
  await moveCards(application, applicationId, { status: 'SHORTLISTED', linked: true });
}
