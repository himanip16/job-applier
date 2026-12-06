import { prisma } from '../lib/db.js';
import { activeRuns, enqueue } from './queue.js';

export async function resumeAfterAnswers(applicationId: string): Promise<{ resumed: 'elsewhere' | 'restarted' | 'waiting' }> {
  const application = await prisma.application.findUnique({ where: { id: applicationId } });
  if (!application || !['NEEDS_INPUT', 'NEEDS_HUMAN', 'FAILED'].includes(application.status)) {
    return { resumed: 'elsewhere' };
  }
  if (application.reconciliationRequired || application.submittedAt) return { resumed: 'waiting' };
  // A leased worker reads persisted answers on its own poll. The HTTP request
  // need not wait for it, and must never queue a second execution alongside it.
  if (application.executionOwner || activeRuns().includes(applicationId)) return { resumed: 'elsewhere' };
  const open = await prisma.pendingQuestion.count({ where: { applicationId, answeredAt: null } });
  if (open > 0) return { resumed: 'waiting' };
  const requeued = await prisma.application.updateMany({
    where: { id: applicationId, status: { in: ['NEEDS_INPUT', 'NEEDS_HUMAN', 'FAILED'] },
      submittedAt: null, reconciliationRequired: false, executionOwner: null,
      pending: { none: { answeredAt: null } } },
    data: { status: 'QUEUED', blockedReason: 'Back in the queue with your answers.' },
  });
  if (!requeued.count) return { resumed: 'waiting' };
  await enqueue(applicationId);
  return { resumed: 'restarted' };
}

