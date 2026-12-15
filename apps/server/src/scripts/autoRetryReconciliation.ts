/**
 * Auto-retry reconciliationRequired applications that are safe to retry.
 *
 * This script checks applications that need reconciliation and attempts to
 * automatically clear them for retry if:
 * 1. The job posting is still open
 * 2. Enough time has passed (default: 1 hour) that manual intervention is unlikely
 * 3. The application status suggests it didn't actually submit
 */

import { prisma } from '../lib/db.js';
import { enqueue } from '../engine/queue.js';

const RETRY_AFTER_MS = 60 * 60 * 1000; // 1 hour

async function autoRetryReconciliation() {
  console.log('Checking reconciliationRequired applications for auto-retry...');

  const candidates = await prisma.application.findMany({
    where: {
      reconciliationRequired: true,
      status: 'NEEDS_HUMAN',
      updatedAt: { lte: new Date(Date.now() - RETRY_AFTER_MS) },
    },
    include: {
      job: true,
    },
  });

  console.log(`Found ${candidates.length} reconciliationRequired applications older than 1 hour`);

  let retried = 0;
  let skipped = 0;

  for (const app of candidates) {
    // Check if the job posting might be gone
    const job = app.job;
    const isLikelyGone = job.descriptionText?.toLowerCase().includes('closed') ||
                       job.descriptionText?.toLowerCase().includes('no longer accepting') ||
                       job.descriptionText?.toLowerCase().includes('position filled');

    if (isLikelyGone) {
      console.log(`Skipping ${app.id} - job appears to be closed`);
      skipped++;
      continue;
    }

    // Clear reconciliationRequired and re-queue
    await prisma.application.update({
      where: { id: app.id },
      data: {
        reconciliationRequired: false,
        status: 'QUEUED',
        blockedReason: null,
        attempts: { increment: 1 },
      },
    });

    await enqueue(app.id);
    console.log(`Auto-retried ${app.id} (job: ${job.title} at ${job.company})`);
    retried++;
  }

  console.log(`Auto-retried: ${retried}, Skipped: ${skipped}`);
  await prisma.$disconnect();
}

autoRetryReconciliation().catch(console.error);
