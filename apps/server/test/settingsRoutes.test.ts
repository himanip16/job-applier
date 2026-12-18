import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const { prisma } = await import('../src/lib/db.js');
const { registerSettingsRoutes } = await import('../src/routes/settings.js');
const { loadSettings, NAMED_API_KEY_KEYS, NAMED_API_KEY_ACTIVE_KEYS } = await import('../src/lib/secrets.js');
const { makeApp, makeUser, cookieHeader } = await import('./helpers/routes.js');

const app = makeApp();
registerSettingsRoutes(app);

let alice: Awaited<ReturnType<typeof makeUser>>;
let mallory: Awaited<ReturnType<typeof makeUser>>;

// The developer's shell/.env may hold real keys; keep this suite hermetic.
const ISOLATED = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY', 'SUBQ_API_KEY', 'FIRECRAWL_API_KEY', 'LLM_PROVIDER'];
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const key of ISOLATED) { savedEnv[key] = process.env[key]; delete process.env[key]; }
});
afterAll(() => {
  for (const key of ISOLATED) if (savedEnv[key] !== undefined) process.env[key] = savedEnv[key];
});

beforeEach(async () => {
  await prisma.setting.deleteMany({});
  await loadSettings(); // clear the in-memory cache too
  await prisma.session.deleteMany({});
  await prisma.profile.deleteMany({});
  await prisma.user.deleteMany({});
  alice = await makeUser();
  mallory = await makeUser();
});

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, cookie: string, payload?: unknown) =>
  app.inject({ method, url, headers: cookieHeader(cookie), ...(payload === undefined ? {} : { payload: payload as object }) });

const describeKey = async (cookie: string, key: string) =>
  (await call('GET', '/api/settings', cookie)).json().settings.find((s: { key: string }) => s.key === key);

describe('settings routes', () => {
  it('requires a signed-in profile', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/settings' })).statusCode).toBe(401);
  });

  it('describes every editable setting without leaking a value', async () => {
    const res = await call('GET', '/api/settings', alice.cookie);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.settings).toHaveLength(11);
    expect(body.settings[0]).toMatchObject({ key: expect.any(String), label: expect.any(String), origin: 'unset', set: false });
    expect(body.namedKeys).toEqual({
      anthropic: { activeId: undefined, keys: [] },
      gemini: { activeId: undefined, keys: [] },
      subq: { activeId: undefined, keys: [] },
    });
    expect(body.effect).toMatchObject({ modelReady: false, searchReady: false, writing: expect.any(String) });
  });

  it('stores a personal credential per profile and masks it', async () => {
    const res = await call('PUT', '/api/settings', alice.cookie, { key: 'JOB_SITE_PASSWORD', value: 'hunter2' });
    expect(res.statusCode).toBe(200);
    expect(res.json().check).toEqual({ ok: true, detail: 'Saved.' });

    const row = await prisma.setting.findUniqueOrThrow({ where: { key: `profile:${alice.profile!.id}:JOB_SITE_PASSWORD` } });
    expect(row.value).toBe('hunter2');

    const mine = await describeKey(alice.cookie, 'JOB_SITE_PASSWORD');
    expect(mine).toMatchObject({ set: true, preview: '••••' });
    const theirs = await describeKey(mallory.cookie, 'JOB_SITE_PASSWORD');
    expect(theirs).toMatchObject({ set: false, preview: '' });
  });

  it('saves a key without verifying when asked', async () => {
    const res = await call('PUT', '/api/settings', alice.cookie, { key: 'ANTHROPIC_API_KEY', value: 'sk-ant-0123456789abcdef', verify: false });
    expect(res.statusCode).toBe(200);
    expect(res.json().check).toBeNull();
    expect(await describeKey(alice.cookie, 'ANTHROPIC_API_KEY')).toMatchObject({ set: true, origin: 'saved', preview: 'sk••••ef' });
  });

  it('rejects unknown keys and unsupported providers', async () => {
    expect((await call('PUT', '/api/settings', alice.cookie, { key: 'PATH', value: '/etc', verify: false })).statusCode).toBe(400);
    expect((await call('PUT', '/api/settings', alice.cookie, { key: 'LLM_PROVIDER', value: 'openai' })).statusCode).toBe(400);
    expect((await call('PUT', '/api/settings', alice.cookie, {})).statusCode).toBe(400);
  });

  it('switches and clears the model provider', async () => {
    const set = await call('PUT', '/api/settings', alice.cookie, { key: 'LLM_PROVIDER', value: ' SubQ ' });
    expect(set.statusCode).toBe(200);
    expect(set.json().setting).toMatchObject({ key: 'LLM_PROVIDER', preview: 'subq', set: true });
    expect((await prisma.setting.findUniqueOrThrow({ where: { key: 'LLM_PROVIDER' } })).value).toBe('subq');

    expect((await call('DELETE', '/api/settings/LLM_PROVIDER', alice.cookie)).statusCode).toBe(200);
    expect(await prisma.setting.findUnique({ where: { key: 'LLM_PROVIDER' } })).toBeNull();

    expect((await call('DELETE', '/api/settings/NOPE', alice.cookie)).statusCode).toBe(400);
  });

  it('saves, activates, lists and deletes named provider keys', async () => {
    const saved = await call('POST', '/api/settings/keys/anthropic', alice.cookie, { name: 'Work', value: 'sk-ant-0123456789abcdef' });
    expect(saved.statusCode).toBe(200);
    const { id } = saved.json().key;
    expect(saved.json().provider).toBe('anthropic');

    let listed = (await call('GET', '/api/settings', alice.cookie)).json().namedKeys.anthropic;
    expect(listed.keys).toEqual([{ id, name: 'Work', preview: 'sk••••ef', status: 'not_tested', lastUsed: undefined }]);
    // With no explicit choice, the first saved key is the one in use.
    expect(listed.activeId).toBe(id);
    expect(await prisma.setting.findUnique({ where: { key: 'LLM_PROVIDER' } })).toBeNull();

    const activated = await call('PUT', '/api/settings/keys/anthropic/active', alice.cookie, { id });
    expect(activated.statusCode).toBe(200);
    expect((await prisma.setting.findUniqueOrThrow({ where: { key: NAMED_API_KEY_ACTIVE_KEYS.anthropic } })).value).toBe(id);
    expect((await prisma.setting.findUniqueOrThrow({ where: { key: 'LLM_PROVIDER' } })).value).toBe('anthropic');
    expect((await call('GET', '/api/settings', alice.cookie)).json().namedKeys.anthropic.activeId).toBe(id);

    const removed = await call('DELETE', `/api/settings/keys/anthropic/${id}`, alice.cookie);
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ provider: 'anthropic', id, nextActiveId: undefined });
    expect(await prisma.setting.findUnique({ where: { key: NAMED_API_KEY_KEYS.anthropic } })).toBeNull();
    listed = (await call('GET', '/api/settings', alice.cookie)).json().namedKeys.anthropic;
    expect(listed).toEqual({ activeId: undefined, keys: [] });
  });

  it('activates a newly saved key on request', async () => {
    const res = await call('POST', '/api/settings/keys/subq', alice.cookie, { name: 'Main', value: 'subq-key-1234567890', activate: true });
    expect(res.statusCode).toBe(200);
    const { id } = res.json().key;
    expect((await call('GET', '/api/settings', alice.cookie)).json().namedKeys.subq.activeId).toBe(id);
    expect((await prisma.setting.findUniqueOrThrow({ where: { key: 'LLM_PROVIDER' } })).value).toBe('subq');
  });

  it('404s testing a key id that does not exist', async () => {
    const res = await call('POST', '/api/settings/keys/gemini/missing/test', alice.cookie);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'Key not found' });
  });

  it('rejects an unknown provider in the key routes', async () => {
    expect((await call('POST', '/api/settings/keys/openai', alice.cookie, { name: 'x', value: 'y' })).statusCode).toBe(400);
  });
});
