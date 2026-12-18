import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

// The heartbeat is the only thing on this route that can be observed in a
// test without waiting 15 seconds. Must be set before the route module loads.
process.env.SSE_HEARTBEAT_MS = '50';

const { prisma } = await import('../src/lib/db.js');
const { bus } = await import('../src/lib/events.js');
const { registerStreamRoutes } = await import('../src/routes/stream.js');
const { requireProfile } = await import('../src/auth/requireProfile.js');
const { registerErrorHandler } = await import('../src/app/errorHandler.js');
const { hashPassword } = await import('../src/auth/passwords.js');
const { createSession, SESSION_COOKIE } = await import('../src/auth/sessions.js');
const { default: Fastify } = await import('fastify');

const app = Fastify({ logger: false });
registerErrorHandler(app);
registerStreamRoutes(app, requireProfile);

let counter = 0;
async function makeUser() {
  const email = `stream-${Date.now()}-${counter++}@example.com`;
  const user = await prisma.user.create({ data: { email, passwordHash: await hashPassword('a good long password') } });
  const profile = await prisma.profile.create({
    data: { userId: user.id, email, fullName: 'Test User', firstName: 'Test', lastName: 'User' },
  });
  const { token } = await createSession(user.id, 'test-agent');
  return { user, profile, cookie: `${SESSION_COOKIE}=${token}` };
}
const cookieHeader = (cookie: string) => ({ cookie });

let baseUrl = '';
beforeAll(async () => {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  baseUrl = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  await app.close();
});

let alice: Awaited<ReturnType<typeof makeUser>>;
let mallory: Awaited<ReturnType<typeof makeUser>>;
let urlCounter = 0;

beforeEach(async () => {
  await prisma.applicationEvent.deleteMany({});
  await prisma.pendingQuestion.deleteMany({});
  await prisma.application.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.session.deleteMany({});
  await prisma.profile.deleteMany({});
  await prisma.user.deleteMany({});
  alice = await makeUser();
  mallory = await makeUser();
});

async function seedApplication(profileId: string) {
  const job = await prisma.job.create({
    data: { url: `https://boards.greenhouse.io/acme/jobs/s${++urlCounter}`, ats: 'greenhouse', company: 'Acme', title: 'Engineer' },
  });
  return prisma.application.create({ data: { profileId, jobId: job.id, status: 'FILLING' } });
}

interface SseBlock { id?: string; event?: string; data?: { message?: string; at?: string } }

/** Parse SSE frames: `id:`/`event:` lines plus one `data:` payload each. */
function parseBlocks(text: string): SseBlock[] {
  return text
    .split('\n\n')
    .filter((block) => block.trim() && !block.startsWith(':'))
    .map((block) => {
      const lines = block.split('\n');
      const field = (name: string) => lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
      const raw = lines.filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
      return {
        id: field('id'),
        event: field('event'),
        data: raw ? JSON.parse(raw) : undefined,
      };
    });
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, marker: string): Promise<string> {
  let text = '';
  const decoder = new TextDecoder();
  while (!text.includes(marker)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

function openStream(applicationId: string, cookie: string, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const done = fetch(`${baseUrl}/api/applications/${applicationId}/stream`, {
    headers: { ...cookieHeader(cookie), ...headers },
    signal: controller.signal,
  });
  return { controller, done };
}

describe('application event stream', () => {
  it('requires a signed-in profile', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/applications/whatever/stream' });
    expect(res.statusCode).toBe(401);
  });

  it('hides another profile\'s application', async () => {
    const theirs = await seedApplication(mallory.profile.id);
    const res = await app.inject({ method: 'GET', url: `/api/applications/${theirs.id}/stream`, headers: cookieHeader(alice.cookie) });
    expect(res.statusCode).toBe(404);
  });

  it('replays history with ids, then forwards live events as server-sent events', async () => {
    const application = await seedApplication(alice.profile.id);
    const first = await prisma.applicationEvent.create({
      data: { applicationId: application.id, type: 'STATUS', message: 'first', createdAt: new Date('2026-01-01T00:00:00Z') },
    });
    const second = await prisma.applicationEvent.create({
      data: { applicationId: application.id, type: 'STATUS', message: 'second', data: { step: 2 }, createdAt: new Date('2026-01-01T00:00:01Z') },
    });

    const { controller, done } = openStream(application.id, alice.cookie);
    const channel = `app:${application.id}`;
    try {
      const res = await done;
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/event-stream');
      expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
      expect(res.headers.get('access-control-allow-origin')).toBe('*');

      const reader = res.body!.getReader();
      const blocks = parseBlocks(await readUntil(reader, 'second')).filter((b) => b.event !== 'heartbeat');
      expect(blocks.map((b) => b.data?.message)).toEqual(['first', 'second']);
      expect(blocks.map((b) => b.id)).toEqual([first.id, second.id]);
      expect(blocks[1]?.data).toMatchObject({ applicationId: application.id, type: 'STATUS', data: { step: 2 }, at: '2026-01-01T00:00:01.000Z' });

      expect(bus.listenerCount(channel)).toBe(1);
      await bus.emitEvent(application.id, 'STATUS', 'live update', { step: 3 });
      const live = parseBlocks(await readUntil(reader, 'live update')).filter((b) => b.event !== 'heartbeat');
      expect(live.at(-1)?.data).toMatchObject({ type: 'STATUS', message: 'live update', data: { step: 3 } });

      controller.abort();
      await new Promise<void>((resolve) => {
        let waited = 0;
        const tick = () => {
          if (bus.listenerCount(channel) === 0 || waited > 2000) resolve();
          else { waited += 25; setTimeout(tick, 25); }
        };
        tick();
      });
      expect(bus.listenerCount(channel)).toBe(0);
    } finally {
      controller.abort();
    }
  });

  it('resumes after Last-Event-ID instead of replaying the whole run', async () => {
    const application = await seedApplication(alice.profile.id);
    await prisma.applicationEvent.createMany({
      data: [
        { applicationId: application.id, type: 'STATUS', message: 'first', createdAt: new Date('2026-01-01T00:00:00Z') },
        { applicationId: application.id, type: 'STATUS', message: 'second', createdAt: new Date('2026-01-01T00:00:01Z') },
      ],
    });
    const second = await prisma.applicationEvent.findFirstOrThrow({ where: { message: 'second' } });
    await prisma.applicationEvent.create({
      data: { applicationId: application.id, type: 'STATUS', message: 'third', createdAt: new Date('2026-01-01T00:00:02Z') },
    });

    const { controller, done } = openStream(application.id, alice.cookie, { 'Last-Event-ID': second.id });
    try {
      const res = await done;
      const reader = res.body!.getReader();
      const messages = parseBlocks(await readUntil(reader, 'third'))
        .filter((b) => b.event !== 'heartbeat')
        .map((b) => b.data?.message);
      // The cursor event itself is not resent; everything after it is.
      expect(messages).toEqual(['third']);
    } finally {
      controller.abort();
    }
  });

  it('replays the newest 500 events in chronological order', async () => {
    const application = await seedApplication(alice.profile.id);
    const base = new Date('2026-01-01T00:00:00Z').getTime();
    await prisma.applicationEvent.createMany({
      data: Array.from({ length: 502 }, (_, i) => ({
        applicationId: application.id,
        type: 'LOG',
        message: `m${i + 1}`,
        createdAt: new Date(base + i),
      })),
    });

    const { controller, done } = openStream(application.id, alice.cookie);
    try {
      const res = await done;
      const reader = res.body!.getReader();
      const messages = parseBlocks(await readUntil(reader, 'm502'))
        .filter((b) => b.event !== 'heartbeat')
        .map((b) => b.data?.message);
      expect(messages).toHaveLength(500);
      expect(messages[0]).toBe('m3'); // the oldest two fell off
      expect(messages.at(-1)).toBe('m502');
      expect(messages).toEqual([...messages].sort((a, b) => Number(a!.slice(1)) - Number(b!.slice(1))));
    } finally {
      controller.abort();
    }
  });

  it('sends a named heartbeat event so the page can tell a quiet stream from a dead one', async () => {
    const application = await seedApplication(alice.profile.id);
    const { controller, done } = openStream(application.id, alice.cookie);
    try {
      const res = await done;
      const reader = res.body!.getReader();
      const beats = parseBlocks(await readUntil(reader, 'event: heartbeat')).filter((b) => b.event === 'heartbeat');
      expect(beats.length).toBeGreaterThan(0);
      expect(beats[0]?.data).toMatchObject({ at: expect.any(String) });
    } finally {
      controller.abort();
    }
  });
});
