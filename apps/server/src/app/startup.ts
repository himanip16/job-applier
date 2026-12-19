import { prisma } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { schemaProblem } from '../lib/schemaCheck.js';
import { loadSettings } from '../lib/secrets.js';
import { startScheduler } from '../lib/scheduler.js';
import { rescoreLexical } from '../discovery/rescoring/lexicalRescoring.js';
import { reconcileLeads } from '../engine/leadSync.js';
import { startApplicationWorker } from '../automation/workerRuntime.js';
import { initNotificationService } from '../engine/notificationService.js';
import { interruptStaleFindRuns } from '../discovery/findRun.js';
import { clearStaleSearchLocks } from '../discovery/searchRunState.js';
import { pruneScreenedPostings } from '../discovery/screenMemory.js';
import { reconcileResumeFiles } from '../services/resumeService.js';

/**
 * Load persistent state before accepting requests. In particular, saved keys
 * must be available before the first route can ask an LLM for work.
 */
export async function prepareRuntime() {
  const bootProblem = await schemaProblem();
  if (bootProblem) logger.error({ bootProblem }, 'Schema problem detected');

  const savedSettings = await loadSettings();
  if (savedSettings) logger.info({ count: savedSettings }, 'Loaded settings saved from UI');

  const moved = Object.entries(await reconcileLeads().catch(() => ({})));
  if (moved.length) logger.info({ moved: Object.fromEntries(moved) }, 'Re-sorted job cards after run status changes');

  // Initialize notification service for stuck applications
  initNotificationService();

  // A find run still marked 'running' belonged to the process that just died.
  await interruptStaleFindRuns().catch((error) => logger.error({ error }, 'Marking stale find runs failed'));

  // Clear any stale in-memory search locks (though they should be cleared on process restart anyway)
  clearStaleSearchLocks();

  // Screening memory only has to outlive the postings it describes; drop the rest.
  const prunedScreens = await pruneScreenedPostings().catch((error) => {
    logger.error({ error }, 'Pruning screening memory failed');
    return 0;
  });
  if (prunedScreens) logger.info({ pruned: prunedScreens }, 'Pruned expired screening memory');

  // Resume rows are the only pointer to their file on disk. Hash the old ones
  // so a re-upload is recognised, and say which files are already gone before
  // an application discovers it mid-form.
  const resumes = await reconcileResumeFiles().catch((error) => {
    logger.error({ error }, 'Reconciling resume files failed');
    return { hashed: 0, missing: [] };
  });
  if (resumes.hashed) logger.info({ hashed: resumes.hashed }, 'Backfilled resume content hashes');
  if (resumes.missing.length) {
    logger.warn({ missing: resumes.missing }, 'Resume rows whose file is missing from storage; re-upload or remove them');
  }
}

/** Start background work only after the process is listening. */
export function startBackgroundWork() {
  const stopWorker = startApplicationWorker();
  startScheduler();
  void rescoreLeadsOnStart().catch((error) => logger.error({ error }, 'Quick rescore on start failed'));
  return stopWorker;
}

async function rescoreLeadsOnStart() {
  for (const { id } of await prisma.profile.findMany({ select: { id: true } })) {
    const count = await rescoreLexical(id);
    if (count) logger.info({ profileId: id, count }, 'Rescored quick-match leads with current rules');
  }
}
