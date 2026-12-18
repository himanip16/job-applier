import { EventEmitter } from 'node:events';
import type { RunEvent } from '@ja/shared';
import { prisma } from './db.js';

/**
 * In-process pub/sub for run events. The API layer subscribes and forwards to
 * browsers over SSE; the runner publishes. Every event is also persisted so a
 * page refresh can replay the whole history.
 */
class RunBus extends EventEmitter {
  async emitEvent(
    applicationId: string,
    type: string,
    message: string,
    data?: unknown,
  ): Promise<void> {
    const row = await prisma.applicationEvent.create({
      data: {
        applicationId,
        type,
        message,
        data: (data ?? undefined) as never,
      },
    });
    const evt: RunEvent = {
      id: row.id,
      applicationId,
      type,
      message,
      data,
      at: row.createdAt.toISOString(),
    };
    this.emit('event', evt);
    this.emit(`app:${applicationId}`, evt);
    // Mirror to stdout so the CLI path is usable without the UI.
    const tag = type.padEnd(16);
    process.stdout.write(`[${evt.at}] ${tag} ${message}\n`);
  }
}

export const bus = new RunBus();
// Set a high but finite limit to detect actual leaks while allowing many SSE connections
// Each SSE connection adds 1 listener per application being streamed
bus.setMaxListeners(1000);

/**
 * Clean up old application events.
 *
 * Removes events that were created more than the specified days ago to
 * prevent the application_events table from growing indefinitely.
 */
export async function cleanupOldEvents(daysToKeep: number = 14): Promise<number> {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);

  const result = await prisma.applicationEvent.deleteMany({
    where: {
      createdAt: { lte: cutoffDate },
    },
  });

  return result.count;
}
