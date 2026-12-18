/**
 * Script to delete a specific user account and associated data.
 *
 * Script-only: nothing here is wired to an API route. If this logic is ever
 * exposed over HTTP it must live behind an auth check - deleting by email
 * with no caller verification would let anyone delete any account.
 *
 * Usage:
 *   tsx src/cleanup/deleteAccount.ts <email>          # dry run: prints what would go
 *   tsx src/cleanup/deleteAccount.ts <email> --yes    # actually deletes
 *
 * Take a database backup before running with --yes. The delete cannot be undone.
 */

import path from 'node:path';
import { rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { prisma } from '../lib/db.js';
import { config, artifactsDir } from '../lib/config.js';

/** Application statuses a worker may still be driving. Everything else is terminal. */
const ACTIVE_APPLICATION_STATUSES = [
  'QUEUED',
  'PREPARING',
  'FILLING',
  'SUBMITTING',
  'NEEDS_INPUT',
  'NEEDS_HUMAN',
  'REVIEW',
] as const;

export interface DeleteAccountResult {
  deleted: boolean;
  reason?: string;
  userId?: string;
  profileId?: string | null;
}

/**
 * Rows keyed by profileId that have NO Prisma relation and therefore no
 * onDelete cascade - user.delete() would leave them behind. Deleted
 * explicitly, children before parents where the FK demands it.
 */
/** The delegate surface shared by the client and a $transaction callback. */
type DbClient = Omit<typeof prisma, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>;

async function deleteUnlinkedProfileRows(db: DbClient, profileId: string) {
  // outreach_messages cascades from contacts too, but deleting by profileId
  // first keeps the count honest and covers any row whose contact is gone.
  await db.outreachMessage.deleteMany({ where: { profileId } });
  await db.outreachItem.deleteMany({ where: { profileId } });
  // Deleting contacts cascades their conversations, messages and any
  // outreach rows still pointing at them.
  await db.contact.deleteMany({ where: { profileId } });
  await db.jobLead.deleteMany({ where: { profileId } });
  await db.digestItem.deleteMany({ where: { profileId } });
  await db.preferenceSignal.deleteMany({ where: { profileId } });
  await db.tailoredResume.deleteMany({ where: { profileId } });
  await db.lLMUsage.deleteMany({ where: { profileId } });
  // Saved site accounts and other per-profile secrets are Setting rows with
  // keys like `profile:<id>:JOB_SITE_PASSWORD`. The table has no profile
  // relation, so they survive the cascade unless deleted here.
  await db.setting.deleteMany({ where: { key: { startsWith: `profile:${profileId}:` } } });
}

/** Count everything that will be removed, for the dry-run summary. */
async function gatherInventory(userId: string, profileId: string | null) {
  const pid = profileId ?? '';
  const [
    sessions, passwordResets, applications, answers, facts, resumes,
    automationRuns, automationSchedule, applicationBudgets, autoApplyDecisions,
    companyExclusions, interviewPrepBanks, conversations, linkedinSyncs,
    matchDigests, postingExposures, screenedPostings, validationResults,
    jobLeads, preferenceSignals, tailoredResumes, contacts, outreachItems,
    outreachMessages, lLMUsage, digestItems, personalSettings,
  ] = await Promise.all([
    prisma.session.count({ where: { userId } }),
    prisma.passwordReset.count({ where: { userId } }),
    pid ? prisma.application.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.answer.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.profileFact.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.resumeFile.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.automationRun.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.automationSchedule.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.applicationBudget.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.autoApplyDecision.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.companyExclusion.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.interviewPrepBank.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.linkedInConversation.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.linkedInSync.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.matchDigest.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.postingExposure.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.screenedPosting.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.validationResult.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.jobLead.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.preferenceSignal.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.tailoredResume.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.contact.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.outreachItem.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.outreachMessage.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.lLMUsage.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.digestItem.count({ where: { profileId: pid } }) : 0,
    pid ? prisma.setting.count({ where: { key: { startsWith: `profile:${pid}:` } } }) : 0,
  ]);

  const activeApplications = pid
    ? await prisma.application.count({
        where: {
          profileId: pid,
          OR: [
            { status: { in: [...ACTIVE_APPLICATION_STATUSES] } },
            { executionOwner: { not: null } },
          ],
        },
      })
    : 0;
  const runningAutomation = pid
    ? await prisma.automationRun.count({ where: { profileId: pid, status: { in: ['QUEUED', 'RUNNING'] } } })
    : 0;
  const scheduleEnabled = pid
    ? await prisma.automationSchedule.count({ where: { profileId: pid, enabled: true } })
    : 0;

  return {
    sessions, passwordResets, applications, answers, facts, resumes,
    automationRuns, automationSchedule, applicationBudgets, autoApplyDecisions,
    companyExclusions, interviewPrepBanks, conversations, linkedinSyncs,
    matchDigests, postingExposures, validationResults,
    jobLeads, preferenceSignals, tailoredResumes, contacts, outreachItems,
    outreachMessages, lLMUsage, digestItems, personalSettings, screenedPostings,
    activeApplications, runningAutomation, scheduleEnabled,
  };
}

/** Files on disk that belong to this account. Paths are collected BEFORE the rows go. */
async function gatherFiles(profileId: string | null) {
  const files: string[] = [];
  const dirs: string[] = [];
  if (!profileId) return { files, dirs };

  const [resumeRows, tailoredRows, applicationRows] = await Promise.all([
    prisma.resumeFile.findMany({ where: { profileId }, select: { path: true } }),
    prisma.tailoredResume.findMany({
      where: { profileId },
      select: { txtPath: true, docxPath: true },
    }),
    prisma.application.findMany({ where: { profileId }, select: { id: true } }),
  ]);

  // Resume uploads store an absolute path; only delete inside storageDir so a
  // tampered row cannot point the script at an arbitrary file.
  const storageRoot = path.resolve(config.storageDir);
  const inside = (p: string) => {
    const abs = path.resolve(p);
    return abs === storageRoot || abs.startsWith(storageRoot + path.sep) ? abs : null;
  };

  for (const r of resumeRows) {
    const abs = inside(r.path);
    if (abs) files.push(abs);
  }
  for (const t of tailoredRows) {
    for (const rel of [t.txtPath, t.docxPath]) {
      if (rel) {
        const abs = inside(path.join(config.storageDir, rel));
        if (abs) files.push(abs);
      }
    }
  }
  // Screenshots, DOM snapshots and cover letters live in artifacts/<applicationId>/.
  for (const app of applicationRows) {
    dirs.push(path.join(artifactsDir, app.id));
  }
  // The Chromium profile holds every ATS/Google/LinkedIn login this account
  // ever used. It is keyed by profile id, so removing it signs out everywhere.
  dirs.push(path.join(config.browserProfileDir, `profile-${profileId}`));

  return { files, dirs };
}

async function removeFiles(files: string[], dirs: string[]) {
  let removed = 0;
  let failed = 0;
  for (const f of files) {
    try {
      await rm(f, { force: true });
      removed++;
    } catch {
      failed++;
    }
  }
  for (const d of dirs) {
    try {
      await rm(d, { recursive: true, force: true });
      removed++;
    } catch {
      failed++;
    }
  }
  return { removed, failed };
}

export async function deleteAccount(email: string, opts: { yes?: boolean } = {}): Promise<DeleteAccountResult> {
  // Sign-up lowercases after trimming; match it exactly or the lookup misses.
  const normalized = email.trim().toLowerCase();
  const confirm = opts.yes === true;

  const user = await prisma.user.findUnique({
    where: { email: normalized },
    include: { profile: { select: { id: true } } },
  });

  if (!user) {
    // A profile can outlive its user (the pre-sign-in migration profile). Say
    // so rather than reporting a bare miss.
    const orphanProfile = await prisma.profile.findUnique({
      where: { email: normalized },
      select: { id: true, userId: true },
    });
    if (orphanProfile) {
      console.log(`No user with that email, but an unlinked profile exists (id ${orphanProfile.id}).`);
      console.log('This script deletes users; handle the orphan profile separately.');
    } else {
      console.log('User not found.');
    }
    return { deleted: false, reason: 'User not found' };
  }

  const profileId = user.profile?.id ?? null;
  const inventory = await gatherInventory(user.id, profileId);
  const { files, dirs } = await gatherFiles(profileId);

  console.log('=== ACCOUNT DELETION SUMMARY ===');
  console.log(`User id: ${user.id}`);
  console.log(`Profile id: ${profileId ?? '(none)'}`);
  console.log(`Sign-in: ${inventory.sessions} sessions, ${inventory.passwordResets} password resets`);
  console.log(`Profile data: ${inventory.applications} applications, ${inventory.answers} answers, ` +
    `${inventory.facts} facts, ${inventory.resumes} resumes`);
  console.log(`Discovery/outreach: ${inventory.jobLeads} leads, ${inventory.matchDigests} digests, ` +
    `${inventory.postingExposures} exposures, ${inventory.screenedPostings} screened, ${inventory.contacts} contacts, ` +
    `${inventory.outreachItems} outreach items, ${inventory.outreachMessages} outreach messages, ` +
    `${inventory.conversations} conversations, ${inventory.linkedinSyncs} LinkedIn syncs`);
  console.log(`Automation: ${inventory.automationRuns} runs, ${inventory.automationSchedule} schedule, ` +
    `${inventory.applicationBudgets} budgets, ${inventory.autoApplyDecisions} decisions, ` +
    `${inventory.interviewPrepBanks} prep banks, ${inventory.companyExclusions} exclusions, ` +
    `${inventory.validationResults} validations`);
  console.log(`Unlinked rows (no cascade): ${inventory.tailoredResumes} tailored resumes, ` +
    `${inventory.preferenceSignals} preference signals, ${inventory.lLMUsage} LLM usage rows, ` +
    `${inventory.digestItems} digest items, ${inventory.personalSettings} saved credentials`);
  console.log(`Files: ${files.length} files, ${dirs.length} directories on disk`);

  if (inventory.activeApplications || inventory.runningAutomation || inventory.scheduleEnabled) {
    console.log('\n!! ACTIVE WORK --');
    console.log(`  ${inventory.activeApplications} application(s) not in a terminal state` +
      ` (${inventory.activeApplications} will be cancelled)`);
    console.log(`  ${inventory.runningAutomation} queued/running automation run(s)`);
    console.log(`  schedule enabled: ${inventory.scheduleEnabled > 0}`);
    console.log('  A worker mid-run cannot be killed from here; it will fail writing to deleted rows.');
  }

  if (!confirm) {
    console.log('\nDry run. Nothing was deleted.');
    console.log('Take a database backup, then re-run with --yes to delete.');
    return { deleted: false, reason: 'dry run', userId: user.id, profileId };
  }

  console.log('\nDeleting...');

  await prisma.$transaction(async (tx) => {
    // Stop new work first: the queue only picks up QUEUED rows, and a disabled
    // schedule cannot enqueue more while the delete is in flight.
    if (profileId) {
      await tx.automationSchedule.updateMany({
        where: { profileId },
        data: { enabled: false },
      });
      await tx.application.updateMany({
        where: {
          profileId,
          OR: [
            { status: { in: [...ACTIVE_APPLICATION_STATUSES] } },
            { executionOwner: { not: null } },
          ],
        },
        data: {
          status: 'CANCELLED',
          blockedReason: 'Account deleted.',
          executionOwner: null,
          executionRequested: false,
          browserSessionId: null,
          nextRetryAt: null,
        },
      });
      await tx.automationRun.updateMany({
        where: { profileId, status: { in: ['QUEUED', 'RUNNING'] } },
        data: { status: 'CANCELLED', activeKey: null, finishedAt: new Date() },
      });
      await deleteUnlinkedProfileRows(tx, profileId);
    }
    // Cascades: sessions, password resets, profile and everything hanging off
    // it (applications and their children, answers, facts, resumes, digests,
    // outreach items, syncs, budgets, decisions, ...).
    await tx.user.delete({ where: { id: user.id } });
  });

  // Rows are gone, so the paths collected above are the only record of these
  // files. Best-effort: a missing file is not a reason to fail the delete.
  const { removed, failed } = await removeFiles(files, dirs);
  if (failed) console.log(`Warning: ${failed} file(s)/dir(s) could not be removed.`);

  console.log(`Deleted user ${user.id}: ${removed} file(s)/dir(s) removed from disk.`);
  return { deleted: true, userId: user.id, profileId };
}

// Run if executed directly
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const email = args.find((a) => !a.startsWith('--'));
  if (!email) {
    console.error('Usage: tsx src/cleanup/deleteAccount.ts <email> [--yes]');
    process.exit(1);
  }

  deleteAccount(email, { yes: args.includes('--yes') })
    .then((result) => {
      if (result.deleted) {
        console.log('Deletion complete');
        process.exit(0);
      }
      console.log(`Nothing deleted: ${result.reason}`);
      process.exit(1);
    })
    .catch((error) => {
      console.error('Deletion failed:', error);
      process.exit(1);
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
