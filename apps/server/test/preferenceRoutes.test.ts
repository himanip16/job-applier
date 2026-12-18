import { beforeEach, describe, expect, it } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const { prisma } = await import('../src/lib/db.js');
const { registerPreferenceRoutes } = await import('../src/routes/preferences.js');
const { requireProfile } = await import('../src/auth/requireProfile.js');
const { makeApp, makeUser, cookieHeader } = await import('./helpers/routes.js');

const app = makeApp();
registerPreferenceRoutes(app, requireProfile);

let alice: Awaited<ReturnType<typeof makeUser>>;
let mallory: Awaited<ReturnType<typeof makeUser>>;

beforeEach(async () => {
  await prisma.preferenceSignal.deleteMany({});
  await prisma.session.deleteMany({});
  await prisma.profile.deleteMany({});
  await prisma.user.deleteMany({});
  alice = await makeUser();
  mallory = await makeUser();
});

const get = (cookie: string) =>
  app.inject({ method: 'GET', url: '/api/preferences', headers: cookieHeader(cookie) });
const post = (cookie: string, payload: unknown) =>
  app.inject({ method: 'POST', url: '/api/preferences', payload: payload as object, headers: cookieHeader(cookie) });
const del = (cookie: string, id: string) =>
  app.inject({ method: 'DELETE', url: `/api/preferences/${id}`, headers: cookieHeader(cookie) });

describe('preference routes', () => {
  it('requires a signed-in profile', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/preferences' })).statusCode).toBe(401);
  });

  it('splits signals into strong likes and dislikes', async () => {
    for (const [term, weight] of [['remote', 0.9], ['startup', 0.4], ['node', 0.2], ['php', -0.8], ['onsite', -0.3], ['legacy', -0.2]] as [string, number][]) {
      await prisma.preferenceSignal.create({ data: { profileId: alice.profile!.id, term, weight } });
    }
    const body = (await get(alice.cookie)).json();
    expect(body.likes.map((s: { term: string }) => s.term)).toEqual(['remote', 'startup']);
    expect(body.dislikes.map((s: { term: string }) => s.term).sort()).toEqual(['onsite', 'php']);
    expect(body.total).toBe(6);
  });

  it('never shows another profile\'s signals', async () => {
    await prisma.preferenceSignal.create({ data: { profileId: mallory.profile!.id, term: 'secret', weight: 1 } });
    expect((await get(alice.cookie)).json()).toMatchObject({ likes: [], dislikes: [], total: 0 });
  });

  it('upserts a stated preference, normalising the term', async () => {
    const first = (await post(alice.cookie, { term: '  Remote ', weight: 2 })).json();
    expect(first.signal).toMatchObject({ term: 'remote', weight: 2, origin: 'STATED' });
    expect(first.total).toBe(1);

    const second = (await post(alice.cookie, { term: 'remote', weight: -1 })).json();
    expect(second.signal.id).toBe(first.signal.id);
    expect(second.signal.weight).toBe(-1);
    expect(await prisma.preferenceSignal.count({ where: { profileId: alice.profile!.id } })).toBe(1);
  });

  it('rejects a weight outside the allowed range', async () => {
    expect((await post(alice.cookie, { term: 'remote', weight: 9 })).statusCode).toBe(400);
  });

  it('deletes only your own signal', async () => {
    const mine = await prisma.preferenceSignal.create({ data: { profileId: alice.profile!.id, term: 'mine', weight: 1 } });
    const theirs = await prisma.preferenceSignal.create({ data: { profileId: mallory.profile!.id, term: 'theirs', weight: 1 } });

    expect((await del(alice.cookie, theirs.id)).statusCode).toBe(404);
    expect((await del(alice.cookie, mine.id)).statusCode).toBe(200);
    expect(await prisma.preferenceSignal.findUnique({ where: { id: mine.id } })).toBeNull();
    expect(await prisma.preferenceSignal.findUnique({ where: { id: theirs.id } })).not.toBeNull();
  });
});
