import { beforeEach, describe, expect, it, vi } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const mocks = vi.hoisted(() => ({ resolveCompany: vi.fn(), findJobs: vi.fn() }));
vi.mock('../src/discovery/companySearch.js', () => ({ resolveCompany: mocks.resolveCompany }));
vi.mock('../src/discovery/findJobs.js', () => ({ findJobs: mocks.findJobs }));

const { prisma } = await import('../src/lib/db.js');
const { registerCompanySearchRoutes } = await import('../src/routes/companySearch.js');
const { requireProfile } = await import('../src/auth/requireProfile.js');
const { FirecrawlError } = await import('../src/discovery/firecrawl.js');
const { LlmUnavailableError } = await import('../src/llm/client.js');
const { DEFAULT_DEEP_SCORE_TOP } = await import('../src/discovery/deepScore.js');
const { makeApp, makeUser, cookieHeader } = await import('./helpers/routes.js');

const app = makeApp();
registerCompanySearchRoutes(app, requireProfile);

let alice: Awaited<ReturnType<typeof makeUser>>;
const resolved = { company: { company: 'Acme', source: 'greenhouse', handle: 'acme', via: 'board' }, notes: ['resolved from board'] };

beforeEach(async () => {
  mocks.resolveCompany.mockReset().mockResolvedValue(resolved);
  mocks.findJobs.mockReset().mockResolvedValue({ found: 3, kept: 2, notes: ['scored'] });
  await prisma.session.deleteMany({});
  await prisma.profile.deleteMany({});
  await prisma.user.deleteMany({});
  alice = await makeUser();
});

const search = (payload: unknown, cookie = alice.cookie) =>
  app.inject({ method: 'POST', url: '/api/discovery/company', headers: cookieHeader(cookie), payload: payload as object });

describe('company search route', () => {
  it('requires a signed-in profile', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/discovery/company', payload: { company: 'Acme' } })).statusCode).toBe(401);
  });

  it('rejects a missing or malformed company name', async () => {
    expect((await search({})).statusCode).toBe(400);
    expect((await search({ company: '   ' })).statusCode).toBe(400);
    expect((await search({ company: 'Acme', country: 'IND' })).statusCode).toBe(400);
  });

  it('rejects a country the app cannot search', async () => {
    const res = await search({ company: 'Acme', country: 'ZZ' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/not supported yet/i);
    expect(mocks.findJobs).not.toHaveBeenCalled();
  });

  it('404s when the company cannot be located anywhere', async () => {
    mocks.resolveCompany.mockResolvedValue({ company: null, notes: [] });
    const res = await search({ company: 'Nowhere Inc' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toContain('Nowhere Inc');
  });

  it('502s when resolution cannot reach the job sources', async () => {
    mocks.resolveCompany.mockRejectedValue(new Error('ECONNRESET'));
    expect((await search({ company: 'Acme' })).statusCode).toBe(502);
  });

  it('reads one company through the normal pipeline and merges notes', async () => {
    const res = await search({ company: 'Acme' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      report: { found: 3, kept: 2, notes: ['resolved from board', 'scored'] },
      company: { company: 'Acme', source: 'greenhouse', handle: 'acme', via: 'board' },
    });

    const [profileId, options] = mocks.findJobs.mock.calls[0]!;
    expect(profileId).toBe(alice.profile!.id);
    expect(options).toMatchObject({ country: undefined, openToIndia: true, deepScoreTop: DEFAULT_DEEP_SCORE_TOP, force: true });
    expect(options.deps.companies()).toEqual([resolved.company]);
  });

  it('honours an explicit country and score depth', async () => {
    await search({ company: 'Acme', country: 'in', deepScoreTop: 10 });
    const [, options] = mocks.findJobs.mock.calls[0]!;
    expect(options).toMatchObject({ country: 'in', openToIndia: false, deepScoreTop: 10 });
  });

  it('409s while another search is running for the profile', async () => {
    mocks.findJobs.mockRejectedValue(new Error('A search is already running for this profile. Please wait for it to complete.'));
    const res = await search({ company: 'Acme' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/already running/);
  });

  it('400s with a person-readable failure from the pipeline', async () => {
    mocks.findJobs.mockRejectedValue(new Error('Finish your profile first.'));
    const res = await search({ company: 'Acme' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'Finish your profile first.' });
  });

  it('502s when Firecrawl fails', async () => {
    mocks.findJobs.mockRejectedValue(new FirecrawlError('upstream down', 503, true));
    expect((await search({ company: 'Acme' })).statusCode).toBe(502);
  });

  it('maps provider outages through the error handler', async () => {
    mocks.findJobs.mockRejectedValue(new LlmUnavailableError('429 rate limit', true));
    expect((await search({ company: 'Acme' })).statusCode).toBe(429);

    mocks.findJobs.mockRejectedValue(new LlmUnavailableError('Provider is down', false));
    expect((await search({ company: 'Acme' })).statusCode).toBe(400);
  });

  it('500s on an unexpected database failure', async () => {
    mocks.findJobs.mockRejectedValue(Object.assign(new Error('db exploded'), { name: 'PrismaClientKnownRequestError' }));
    const res = await search({ company: 'Acme' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ error: 'Search failed unexpectedly.' });
  });
});
