import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import Fastify from 'fastify';

const root = vi.hoisted(() => `/tmp/job-applier-static-test-${process.pid}`);
vi.mock('../src/lib/config.js', () => ({ artifactsDir: `${root}/artifacts`, resumesDir: `${root}/resumes` }));
vi.mock('../src/auth/sessions.js', () => ({ currentUser: async (req: any) => req.headers.cookie ? { id: req.headers.cookie } : null }));
vi.mock('../src/lib/db.js', () => ({ prisma: {
  application: { findFirst: async ({ where }: any) => where.id === `app-${where.profile.userId}` ? { id: where.id } : null },
  resumeFile: { findFirst: async ({ where }: any) => where.path === `${root}/resumes/${where.profile.userId}.txt` ? { id: 'resume' } : null },
} }));
const { configureHttp } = await import('../src/app/http.js');
const app = Fastify();
beforeAll(async () => {
  await configureHttp(app);
  for (const user of ['alice', 'bob']) {
    await mkdir(`${root}/artifacts/app-${user}`, { recursive: true });
    await writeFile(`${root}/artifacts/app-${user}/form.html`, `${user}'s private form`);
    await writeFile(`${root}/resumes/${user}.txt`, `${user}'s resume`);
  }
  await symlink(`${root}/artifacts/app-bob/form.html`, `${root}/artifacts/app-alice/linked.html`);
  await app.ready();
});
afterAll(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });

describe('protected static files', () => {
  it.each(['/artifacts/app-alice/form.html', '/files/resumes/alice.txt'])('requires authentication for %s', async (url) => {
    expect((await app.inject({ url })).statusCode).toBe(401);
  });
  it.each(['/artifacts/app-alice/form.html', '/files/resumes/alice.txt'])('serves the owner and refuses another user for %s', async (url) => {
    const own = await app.inject({ url, headers: { cookie: 'alice' } });
    expect(own.statusCode).toBe(200);
    expect(own.headers['cache-control']).toBe('private, no-store');
    expect((await app.inject({ url, headers: { cookie: 'bob' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'HEAD', url, headers: { cookie: 'bob', range: 'bytes=0-4' } })).statusCode).toBe(404);
  });
  it.each(['/artifacts/app-bob/%66orm.html', '/files/resumes/%62ob.txt', '/artifacts/app-alice/linked.html', '/artifacts/app-alice/%2e%2e/app-bob/form.html'])('rejects encoded or symlink access to another owner: %s', async (url) => {
    expect((await app.inject({ url, headers: { cookie: 'alice' } })).statusCode).toBe(404);
  });
});
