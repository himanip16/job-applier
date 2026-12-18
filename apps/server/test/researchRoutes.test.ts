import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const mocks = vi.hoisted(() => ({ triggerCompanyResearch: vi.fn(), getOrCreateResearch: vi.fn() }));
vi.mock('../src/research/service.js', () => ({
  triggerCompanyResearch: mocks.triggerCompanyResearch,
  getOrCreateResearch: mocks.getOrCreateResearch,
}));

const { prisma } = await import('../src/lib/db.js');
const { registerResearchRoutes } = await import('../src/routes/research.js');
const { requireProfile } = await import('../src/auth/requireProfile.js');
const { makeApp, makeUser, cookieHeader } = await import('./helpers/routes.js');

const app = makeApp();
registerResearchRoutes(app, requireProfile);

let alice: Awaited<ReturnType<typeof makeUser>>;

beforeEach(async () => {
  mocks.triggerCompanyResearch.mockReset();
  await prisma.companyResearch.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.session.deleteMany({});
  await prisma.profile.deleteMany({});
  await prisma.user.deleteMany({});
  alice = await makeUser();
});

const get = (url: string, cookie = alice.cookie) =>
  app.inject({ method: 'GET', url, headers: cookieHeader(cookie) });
const trigger = (payload: unknown, cookie = alice.cookie) =>
  app.inject({ method: 'POST', url: '/api/research/trigger', headers: cookieHeader(cookie), payload: payload as object });

describe('research routes', () => {
  it('requires a signed-in profile', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/research/job/x' })).statusCode).toBe(401);
  });

  it('returns a job\'s research state, with company research when it exists', async () => {
    const job = await prisma.job.create({
      data: {
        url: 'https://x.test/job', ats: 'greenhouse', company: 'Acme Corp', title: 'Engineer',
        researchStatus: 'COMPLETED', researchedAt: new Date('2026-01-01'), coverNote: 'Hi', coverNoteSource: 'RESEARCH',
      },
    });
    expect((await get(`/api/research/job/${job.id}`)).json().companyResearch).toBeNull();

    await prisma.companyResearch.create({
      data: { companyKey: 'acme-corp', companyName: 'Acme Corp', status: 'COMPLETED', domain: 'acme.test', githubOrg: 'acme', insights: [{ text: 'built X' }] },
    });

    const body = (await get(`/api/research/job/${job.id}`)).json();
    expect(body.job).toMatchObject({ id: job.id, company: 'Acme Corp', researchStatus: 'COMPLETED', coverNote: 'Hi', coverNoteSource: 'RESEARCH' });
    expect(body.companyResearch).toMatchObject({ status: 'COMPLETED', domain: 'acme.test', githubOrg: 'acme', insights: [{ text: 'built X' }] });
    // Only the fields the page needs; raw research data stays server-side.
    expect(body.companyResearch).not.toHaveProperty('companyKey');
  });

  it('404s for an unknown job', async () => {
    expect((await get('/api/research/job/nope')).statusCode).toBe(404);
  });

  it('returns a research record by id, or 404', async () => {
    const research = await prisma.companyResearch.create({
      data: {
        companyKey: 'acme', companyName: 'Acme', status: 'FAILED', errorMessage: 'no site',
        failedAt: new Date('2026-01-02'), expiresAt: new Date('2026-01-09'),
      },
    });
    const res = await get(`/api/research/${research.id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: research.id, companyKey: 'acme', status: 'FAILED', errorMessage: 'no site' });
    expect((await get('/api/research/missing')).statusCode).toBe(404);
  });

  it('triggers research and reports the id', async () => {
    mocks.triggerCompanyResearch.mockResolvedValue({ researchId: 'research-1' });
    const res = await trigger({ companyName: 'Acme', domain: 'acme.test' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ researchId: 'research-1' });
    expect(mocks.triggerCompanyResearch).toHaveBeenCalledWith('Acme', 'acme.test');
  });

  it('validates the trigger body and surfaces trigger failures', async () => {
    expect((await trigger({})).statusCode).toBe(400);

    mocks.triggerCompanyResearch.mockRejectedValue(new Error('boom'));
    const res = await trigger({ companyName: 'Acme' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'Error: boom' });
  });
});
