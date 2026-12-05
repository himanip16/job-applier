import { prisma } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { schemaProblem } from '../lib/schemaCheck.js';
import { loadSettings } from '../lib/secrets.js';
import { startScheduler } from '../lib/scheduler.js';
import { rescoreLexically } from '../discovery/rescoring/lexicalRescoring.js';
import { reconcileLeads } from '../engine/leadSync.js';
import { recoverInterruptedRuns } from '../engine/queue.js';
import { acquireWorker } from '../automation/workerLease.js';

/**
 * Load persistent state before accepting requests. In particular, saved keys
 * must be available before the first route can ask an LLM for work.
 */
export async function prepareRuntime() {
  const bootProblem = await schemaProblem();
  if (bootProblem) logger.error({ bootProblem }, 'Schema problem detected');

  const savedSettings = await loadSettings();
  if (savedSettings) logger.info({ count: savedSettings }, 'Loaded settings saved from UI');

  // Acquire worker lease before recovering interrupted runs
  const workerAcquired = await acquireWorker();
  if (workerAcquired) {
    const recovered = await recoverInterruptedRuns();
    if (recovered) logger.info({ count: recovered }, 'Requeued runs interrupted by restart');
  } else {
    logger.warn('Could not acquire worker lease; skipping run recovery');
  }

  const moved = Object.entries(await reconcileLeads().catch(() => ({})));
  if (moved.length) logger.info({ moved: Object.fromEntries(moved) }, 'Re-sorted job cards after run status changes');

}

/** Start background work only after the process is listening. */
export function startBackgroundWork() {
  startScheduler();
  void rescoreLeadsOnStart().catch((error) => logger.error({ error }, 'Quick rescore on start failed'));
}

async function rescoreLeadsOnStart() {
  for (const { id } of await prisma.profile.findMany({ select: { id: true } })) {
    const count = await rescoreLexically(id);
    if (count) logger.info({ profileId: id, count }, 'Rescored quick-match leads with current rules');
  }
}
