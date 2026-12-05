import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { countryByCode } from '@ja/shared';
import { prisma } from '../src/lib/db.js';
import { collectSource, collectionScope } from '../src/discovery/catalog.js';
import { admit, emptyTally, openIntake } from '../src/discovery/leadIntake.js';
import { deliverDigest, retainCatalog } from '../src/discovery/digest.js';
import { extractEvidence } from '../src/discovery/evidence.js';
import { openToIndia } from '../src/discovery/leadCleanup.js';
import { screen } from '../src/discovery/screening.js';
import { verifyEmployer } from '../src/discovery/employerDiscovery.js';
import { postingUrlKey } from '../src/discovery/postingIdentity.js';
import { ashbySource } from '../src/discovery/sources/boards/ashby.js';
import { parseSalary } from '../src/discovery/hardRules.js';
import type { DiscoveredJob } from '../src/discovery/sources/types.js';

const companyIds: string[] = [];
const profileIds: string[] = [];
const scoring = { signals: new Map<string, number>(), vocabulary: new Set(['java', 'kafka', 'software', 'engineer']), candidateYears: 10, technical: true, backend: true };
async function company(source = 'greenhouse') {
  const row = await prisma.company.create({ data: { name: 'Catalog test', source, handle: randomUUID(), verifiedAt: new Date() } });
  companyIds.push(row.id); return row;
}
async function profile() {
  const row = await prisma.profile.create({ data: { email: `${randomUUID()}@example.test`, fullName: 'Test Engineer', firstName: 'Test', lastName: 'Engineer' } });
  profileIds.push(row.id); return row;
}
function job(id: string, patch: Partial<DiscoveredJob> = {}): DiscoveredJob {
  return { sourcePostingId: id, ats: 'greenhouse', url: `https://example.test/jobs/${id}`, applyUrl: `https://example.test/jobs/${id}/apply`, title: 'Software Engineer', location: 'Bengaluru, India', remote: 'onsite', descriptionText: 'Build Java and Kafka software. 4 years of experience required.', companyName: 'Catalog test', ...patch };
}
async function match(profileId: string, c: Awaited<ReturnType<typeof company>>, jobs: DiscoveredJob[]) {
  return admit(await openIntake(profileId, {}, scoring), c, jobs, emptyTally());
}
afterEach(async () => {
  vi.unstubAllGlobals();
  await prisma.jobLead.deleteMany({ where: { profileId: { in: profileIds.splice(0) } } });
  await prisma.profile.deleteMany({ where: { email: { endsWith: '@example.test' } } });
  await prisma.company.deleteMany({ where: { id: { in: companyIds.splice(0) } } });
});

describe('shared catalog with real Postgres', () => {
  it('fetches a full board once and matches two people in different countries independently', async () => {
    const c = await company(); const a = await profile(); const b = await profile();
    const fetchJobs = vi.fn(async () => [job('india'), job('nl', { location: 'Amsterdam, Netherlands', descriptionText: 'Build Go software. 8 years of experience required.' }), job('retail', { title: 'Retail Store Manager' })]);
    const india = { country: countryByCode('IN'), queries: ['Java'] };
    const netherlands = { country: countryByCode('NL'), queries: ['Go'] };
    const one = await collectSource(c, india, { fetchJobs });
    const two = await collectSource(c, netherlands, { fetchJobs });
    expect(fetchJobs).toHaveBeenCalledTimes(1);
    expect(one).toHaveLength(2);
    expect(two).toHaveLength(2);
    await admit(await openIntake(a.id, india, scoring), c, one, emptyTally());
    await admit(await openIntake(b.id, netherlands, scoring), c, two, emptyTally());
    expect((await prisma.jobLead.findMany({ where: { profileId: a.id } })).map(l => l.location)).toEqual(['Bengaluru, India']);
    expect((await prisma.jobLead.findMany({ where: { profileId: b.id } })).map(l => l.location)).toEqual(['Amsterdam, Netherlands']);
    const raw = await prisma.$queryRaw<Array<{ descriptionText: string | null; title: string }>>`SELECT "descriptionText", title FROM job_leads WHERE "profileId" IN (${a.id}, ${b.id})`;
    expect(raw.every(r => r.descriptionText === null && r.title === '')).toBe(true);
  });

  it('caches partial sources only for the same normalized title/country scope', async () => {
    const c = await company('workday');
    const fetchJobs = vi.fn(async () => [job(String(fetchJobs.mock.calls.length))]);
    await collectSource(c, { queries: ['Java'], country: countryByCode('IN') }, { fetchJobs });
    await collectSource(c, { queries: [' java '], country: countryByCode('IN') }, { fetchJobs });
    await collectSource(c, { queries: ['Java'], country: countryByCode('NL') }, { fetchJobs });
    await collectSource(c, { queries: ['Go'], country: countryByCode('NL') }, { fetchJobs });
    expect(fetchJobs).toHaveBeenCalledTimes(3);
    expect(await prisma.sourceSnapshot.count({ where: { companyId: c.id } })).toBe(3);
  });

  it('coalesces concurrent collection and deduplicates response entries', async () => {
    const c = await company();
    const fetchJobs = vi.fn(async () => { await new Promise(r => setTimeout(r, 20)); return [job('same'), job('same')]; });
    const [a, b] = await Promise.all([collectSource(c, {}, { fetchJobs }), collectSource(c, {}, { fetchJobs })]);
    expect(fetchJobs).toHaveBeenCalledTimes(1);
    expect(a).toHaveLength(1); expect(b[0]?.catalogId).toBe(a[0]?.catalogId);
  });

  it('does not rewrite unchanged postings, and preserves first-seen time across edits', async () => {
    const c = await company();
    await collectSource(c, {}, { fetchJobs: async () => [job('stable')] });
    const before = await prisma.catalogPosting.findFirstOrThrow({ where: { companyId: c.id } });
    await collectSource(c, {}, { force: true, fetchJobs: async () => [job('stable', { sourceUpdatedAt: new Date() })] });
    const same = await prisma.catalogPosting.findUniqueOrThrow({ where: { id: before.id } });
    expect(same.lastSeenAt).toEqual(before.lastSeenAt);
    const p = await profile(); await match(p.id, c, await collectSource(c));
    await prisma.jobLead.updateMany({ where: { profileId: p.id }, data: { status: 'REJECTED', rejectReason: 'Wrong team', deepScored: true } });
    await collectSource(c, {}, { force: true, fetchJobs: async () => [job('stable', { title: 'Platform Engineer', descriptionText: 'Own a new event platform.' })] });
    const edited = await prisma.catalogPosting.findUniqueOrThrow({ where: { id: before.id } });
    expect(edited.firstSeenAt).toEqual(before.firstSeenAt);
    const lead = await prisma.jobLead.findFirstOrThrow({ where: { profileId: p.id } });
    expect(lead.title).toBe('Platform Engineer');
    expect(lead.descriptionText).toBe('Own a new event platform.');
    expect(lead.status).toBe('REJECTED'); expect(lead.rejectReason).toBe('Wrong team');
  });

  it('preserves distinct requisitions with identical titles and a dismissed same-ID decision', async () => {
    const c = await company(); const p = await profile();
    const first = await collectSource(c, {}, { fetchJobs: async () => [job('one')] });
    await match(p.id, c, first);
    await prisma.jobLead.updateMany({ where: { profileId: p.id }, data: { status: 'REJECTED' } });
    const next = await collectSource(c, {}, { force: true, fetchJobs: async () => [job('one', { url: 'https://example.test/renamed' }), job('two')] });
    expect(await match(p.id, c, next)).toBe(1);
    expect(await prisma.jobLead.count({ where: { profileId: p.id } })).toBe(2);
  });

  it('keeps last known availability on fetch failures; only complete feeds close missing jobs', async () => {
    const c = await company();
    const first = await collectSource(c, {}, { fetchJobs: async () => [job('one')] });
    await expect(collectSource(c, {}, { force: true, fetchJobs: async () => { throw new Error('timeout'); } })).rejects.toThrow('timeout');
    expect((await prisma.catalogPosting.findUniqueOrThrow({ where: { id: first[0]!.catalogId } })).availability).toBe('open');
    await collectSource(c, {}, { force: true, fetchJobs: async () => [] });
    expect((await prisma.catalogPosting.findUniqueOrThrow({ where: { id: first[0]!.catalogId } })).availability).toBe('closed');
    const partial = await company('workday');
    const jobs = await collectSource(partial, {}, { fetchJobs: async () => [job('partial')] });
    await collectSource(partial, {}, { force: true, fetchJobs: async () => [] });
    expect(await prisma.catalogPosting.findUniqueOrThrow({ where: { id: jobs[0]!.catalogId } })).toMatchObject({ availability: 'open', needsVerification: true });
    expect((await prisma.sourceSnapshot.findFirstOrThrow({ where: { companyId: partial.id } })).postingIds).toEqual([]);
  });

  it('retains compact dismissed history, keeps saved details, and recognizes a republished ID', async () => {
    const c = await company(); const p = await profile();
    const jobs = await collectSource(c, {}, { fetchJobs: async () => [job('dismissed'), job('saved')] });
    await match(p.id, c, jobs);
    await prisma.jobLead.updateMany({ where: { profileId: p.id, postingId: jobs.find(j => j.sourcePostingId === 'dismissed')!.catalogId }, data: { status: 'REJECTED' } });
    await prisma.jobLead.updateMany({ where: { profileId: p.id, postingId: jobs.find(j => j.sourcePostingId === 'saved')!.catalogId }, data: { status: 'SHORTLISTED' } });
    await prisma.catalogPosting.updateMany({ where: { companyId: c.id }, data: { availability: 'closed', closedAt: new Date(Date.now() - 31 * 86_400_000) } });
    await retainCatalog();
    const rows = await prisma.catalogPosting.findMany({ where: { companyId: c.id } });
    expect(rows.find(r => r.sourcePostingId === 'dismissed')!.descriptionText).toBe('');
    expect(rows.find(r => r.sourcePostingId === 'saved')!.descriptionText).toContain('Java');
    const reopened = await collectSource(c, {}, { force: true, fetchJobs: async () => [job('dismissed'), job('saved')] });
    expect(await match(p.id, c, reopened)).toBe(0);
  });

  it('delivers only verified, unseen matches with a reason; retries never repeat a posting', async () => {
    const c = await company(); const p = await profile();
    const jobs = await collectSource(c, {}, { fetchJobs: async () => [job('good'), job('seen'), job('timeout')] });
    await match(p.id, c, jobs);
    await prisma.jobLead.updateMany({ where: { profileId: p.id }, data: { score: 80, deepScored: true, scoreReasons: { forIt: ['Your Kafka experience fits the ingestion work.'] } } });
    await prisma.postingExposure.create({ data: { profileId: p.id, postingId: jobs.find(j => j.sourcePostingId === 'seen')!.catalogId! } });
    const check = vi.fn(async (url: string) => url.includes('timeout') ? 'unknown' as const : 'open' as const);
    const result = await deliverDigest(p.id, { check });
    expect(result.items).toHaveLength(1); expect(result.checked).toBe(2); expect(result.repeatsSuppressed).toBe(1);
    expect((await deliverDigest(p.id, { check })).id).toBe(result.id);
    expect(check).toHaveBeenCalledTimes(2);
    const tomorrow = new Date(Date.now() + 86_400_000);
    expect((await deliverDigest(p.id, { check, now: tomorrow })).items).toHaveLength(0);
    const unknown = await prisma.catalogPosting.findUniqueOrThrow({ where: { id: jobs.find(j => j.sourcePostingId === 'timeout')!.catalogId } });
    expect(unknown.lastVerifiedOpenAt).toBeNull();
  });

  it('registers an official careers link without fetching a single current vacancy', async () => {
    const slug = randomUUID();
    const read = vi.fn(async (url: string) => ({ url, html: url.endsWith('/careers') ? `<a href="https://jobs.ashbyhq.com/${slug}">Openings</a>` : '<a href="/careers">Careers</a>' }));
    expect(await verifyEmployer('Zero vacancies', 'https://official.example.test', undefined, read)).toBe(1);
    const c = await prisma.company.findUniqueOrThrow({ where: { source_handle: { source: 'ashby', handle: slug } } }); companyIds.push(c.id);
    expect(c.verifiedAt).not.toBeNull(); expect(c.verificationUrl).toBe('https://official.example.test/careers');
    expect(await prisma.catalogPosting.count({ where: { companyId: c.id } })).toBe(0);
  });
});

describe('evidence and source normalization', () => {
  it('keeps sponsorship unknown and separates it from relocation funding', () => {
    const evidence = extractEvidence('Relocation assistance is provided.', 'https://example.test/job');
    expect(evidence.sponsorship.state).toBe('unknown'); expect(evidence.relocation.state).toBe('yes');
    expect(openToIndia('London, UK', 'onsite', 'Relocation assistance is provided. We cannot sponsor visas.')).toBe(false);
    expect(openToIndia('London, UK', 'onsite', 'We have an office in India. Must already have the right to work in the UK.')).toBe(false);
    expect(openToIndia('London, UK', 'onsite', 'Build APIs.')).toBe(true);
  });
  it('keeps preferred experience and arbitrary throughput numbers out of hard requirements', () => {
    expect(screen(job('preferred', { descriptionText: '4 years of experience required. 6 years of experience preferred.' }), { candidateYears: 5 })).toBeNull();
    expect(parseSalary('Process 150k events per second.')).toBeNull();
    expect(parseSalary('Salary £120k per year.')).toBeNull();
  });
  it('excludes unlisted Ashby jobs and preserves hybrid and republication semantics', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ jobs: [
      { title: 'Hidden', isListed: false, jobUrl: 'https://jobs.ashbyhq.com/acme/hidden' },
      { title: 'Engineer', isListed: true, jobUrl: 'https://jobs.ashbyhq.com/acme/listed', workplaceType: 'Hybrid', isRemote: true, publishedAt: '2026-12-01T00:00:00Z' },
    ] }), { status: 200 })));
    const jobs = await ashbySource.fetchJobs('acme');
    expect(jobs).toHaveLength(1); expect(jobs[0]!.remote).toBe('hybrid');
    expect(jobs[0]!.postedAt).toBeUndefined(); expect(jobs[0]!.lastPublishedAt).toBeInstanceOf(Date);
  });
  it('normalizes scope order and stable ATS identities', () => {
    expect(collectionScope(false, { queries: ['Go', ' Java '] })).toEqual(collectionScope(false, { queries: ['java', 'go'] }));
    expect(postingUrlKey('https://boards.greenhouse.io/acme/jobs/123')).toBe(postingUrlKey('https://acme.com/careers?gh_jid=123'));
    expect(postingUrlKey('https://jobs.lever.co/acme/one')).not.toBe(postingUrlKey('https://jobs.lever.co/acme/two'));
  });
});
