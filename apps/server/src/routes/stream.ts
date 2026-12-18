import type { FastifyInstance } from 'fastify';
import { prisma } from '../lib/db.js';
import { bus } from '../lib/events.js';
import { NOT_YOURS, ownedApplication } from '../auth/ownership.js';
import type { RequireProfile } from './types.js';
import type { RunEvent } from '@ja/shared';

const allowedOrigins = (process.env.WEB_ORIGIN ?? '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

/** How often the stream proves it is still alive. Overridable for tests. */
const HEARTBEAT_MS = Number(process.env.SSE_HEARTBEAT_MS) || 15_000;

/** Newest events replayed on connect; matches the application detail route. */
const REPLAY_LIMIT = 500;

export function registerStreamRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  app.get<{ Params: { id: string } }>('/api/applications/:id/stream', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const applicationId = req.params.id;
    if (!(await ownedApplication(profile.id, applicationId))) return reply.code(404).send(NOT_YOURS);

    const requestOrigin = req.headers.origin as string | undefined;
    const origin = allowedOrigins.length && requestOrigin && allowedOrigins.includes(requestOrigin)
      ? requestOrigin
      : (allowedOrigins[0] ?? '*');
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      Vary: 'Origin',
    });

    const writable = () => !reply.raw.destroyed && !reply.raw.writableEnded;

    // While history is being replayed, live events are buffered instead of
    // written: the browser would otherwise see new events before the older
    // ones that led to them, or miss events emitted during the history query.
    let replaying = true;
    const pending: RunEvent[] = [];
    const replayedIds = new Set<string>();

    const send = (evt: RunEvent) => {
      if (!writable()) return;
      // Only the replay overlaps with live delivery, so only there does an id
      // need remembering (and the set stays bounded by REPLAY_LIMIT).
      if (replaying && evt.id) {
        if (replayedIds.has(evt.id)) return;
        replayedIds.add(evt.id);
      }
      const id = evt.id ? `id: ${evt.id}\n` : '';
      reply.raw.write(`${id}data: ${JSON.stringify(evt)}\n\n`);
    };

    const channel = `app:${applicationId}`;
    const onEvent = (evt: RunEvent) => {
      if (replaying) pending.push(evt);
      else send(evt);
    };
    // Subscribe before the history query: an event that lands while the
    // database is being read is buffered rather than lost.
    bus.on(channel, onEvent);

    // Registered before the replay: a browser that disconnects mid-replay
    // would otherwise leave its listener behind, because close already fired.
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    req.raw.on('close', () => {
      if (heartbeat) clearInterval(heartbeat);
      try {
        bus.off(channel, onEvent);
      } catch (err) {
        // Log but don't throw - connection is already closing
        console.error('[SSE] Error removing event listener:', err);
      }
    });

    // A named event, not a `: ping` comment: EventSource never surfaces
    // comments to the page, so a comment cannot be counted as activity.
    heartbeat = setInterval(() => {
      if (!writable()) return;
      reply.raw.write(`event: heartbeat\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`);
    }, HEARTBEAT_MS);

    // A reconnect carries the last event the browser saw, so the replay can
    // resume instead of resending the whole run.
    // gte, not gt: events sharing a timestamp are re-sent and the client
    // dedupes by id - better than silently skipping one.
    const lastEventId = req.headers['last-event-id'];
    let resumeFrom: { id: string; createdAt: Date } | null = null;
    if (typeof lastEventId === 'string' && lastEventId) {
      const last = await prisma.applicationEvent.findUnique({
        where: { id: lastEventId },
        select: { createdAt: true, applicationId: true },
      });
      if (last && last.applicationId === applicationId) {
        resumeFrom = { id: lastEventId, createdAt: last.createdAt };
      }
    }

    const history = await prisma.applicationEvent.findMany({
      where: {
        applicationId,
        ...(resumeFrom
          // gte, not gt: events sharing a timestamp are re-sent and deduped by
          // id, which beats silently skipping one. The cursor event itself is
          // the exception - the browser already has it.
          ? { createdAt: { gte: resumeFrom.createdAt }, id: { not: resumeFrom.id } }
          : {}),
      },
      // Newest first, then reversed: a long run would otherwise replay only
      // its first events and never the ones that matter.
      orderBy: { createdAt: 'desc' },
      take: REPLAY_LIMIT,
    });
    for (const e of history.reverse()) {
      send({
        id: e.id,
        applicationId: e.applicationId,
        type: e.type,
        message: e.message,
        data: e.data ?? undefined,
        at: e.createdAt.toISOString(),
      });
    }
    if (!writable()) return;
    // No await between flushing and going live, so nothing can slip between.
    for (const evt of pending) send(evt);
    pending.length = 0;
    replaying = false;
    replayedIds.clear();
  });
}
