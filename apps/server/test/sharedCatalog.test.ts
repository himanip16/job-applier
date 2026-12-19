import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { countryByCode } from '@ja/shared';
import { prisma } from '../src/lib/db.js';
import { collectSource, collectionScope } from '../src/discovery/catalog.js';
import { admit, admitRanked, emptyTally, makeReject, openIntake } from '../src/discovery/leadIntake.js';
import { verifyPosting } from '../src/discovery/digest.js';
import { purgeClosedPostings } from '../src/discovery/removeClosed.js';
import { extractEvidence } from '../src/discovery/evidence.js';
import { locationPenalty, locationVerdict, openToIndia } from '../src/discovery/leadCleanup.js';
import { isStale } from '../src/discovery/jobFilters.js';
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
  const tally = emptyTally();
  return admit(await openIntake(profileId, {}, scoring), c, jobs, tally, makeReject(tally));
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
    const tallyA = emptyTally();
    const tallyB = emptyTally();
    await admit(await openIntake(a.id, india, scoring), c, one, tallyA, makeReject(tallyA));
    await admit(await openIntake(b.id, netherlands, scoring), c, two, tallyB, makeReject(tallyB));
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

  it('counts a repeated URL once so duplicates do not eat queue capacity', async () => {
    const c1 = await company(); const c2 = await company(); const p = await profile();
    // 98 waiting leads leave room for exactly 2 more.
    await prisma.jobLead.createMany({ data: Array.from({ length: 98 }, (_, i) => ({
      profileId: p.id, url: `https://example.test/filler/${i}`, ats: 'greenhouse',
      title: 'Software Engineer', companyName: 'Catalog test',
      location: 'Bengaluru, India', descriptionText: 'Build Java and Kafka software.',
    }))});
    const dup = job('a-dup'); const distinct = job('z-distinct');
    const tally = emptyTally();
    const { kept } = await admitRanked(await openIntake(p.id, {}, scoring), [
      { company: c1, jobs: [dup] },
      { company: c2, jobs: [{ ...dup }, distinct] },
    ], tally);
    // The repeat took one alreadySeen, not a capacity slot: both distinct jobs fit.
    expect(tally.rejected.alreadySeen).toBe(1);
    expect(tally.rejected.queueFull).toBe(0);
    expect(tally.saved).toBe(2);
    expect(kept.get(c1.id)).toBe(1);
    expect(kept.get(c2.id)).toBe(1);
    expect(await prisma.jobLead.count({ where: { profileId: p.id, status: 'NEW' } })).toBe(100);
  });

  it('keeps last known availability on fetch failures; only complete feeds delete missing jobs', async () => {
    const c = await company();
    const first = await collectSource(c, {}, { fetchJobs: async () => [job('one')] });
    await expect(collectSource(c, {}, { force: true, fetchJobs: async () => { throw new Error('timeout'); } })).rejects.toThrow('timeout');
    expect((await prisma.catalogPosting.findUniqueOrThrow({ where: { id: first[0]!.catalogId } })).availability).toBe('open');
    const p = await profile();
    await match(p.id, c, first);
    await collectSource(c, {}, { force: true, fetchJobs: async () => [] });
    expect(await prisma.catalogPosting.findMany({ where: { companyId: c.id } })).toEqual([]);
    expect(await prisma.jobLead.count({ where: { profileId: p.id } })).toBe(0);
    const partial = await company('workday');
    const jobs = await collectSource(partial, {}, { fetchJobs: async () => [job('partial')] });
    await collectSource(partial, {}, { force: true, fetchJobs: async () => [] });
    expect(await prisma.catalogPosting.findUniqueOrThrow({ where: { id: jobs[0]!.catalogId } })).toMatchObject({ availability: 'open', needsVerification: true });
    expect((await prisma.sourceSnapshot.findFirstOrThrow({ where: { companyId: partial.id } })).postingIds).toEqual([]);
  });

  it('deletes a posting verified closed by its own page', async () => {
    const c = await company(); const p = await profile();
    const jobs = await collectSource(c, {}, { fetchJobs: async () => [job('closes')] });
    await match(p.id, c, jobs);
    expect(await verifyPosting(jobs[0]!.catalogId!, async () => 'closed')).toBe('closed');
    expect(await prisma.catalogPosting.count({ where: { companyId: c.id } })).toBe(0);
    expect(await prisma.jobLead.count({ where: { profileId: p.id } })).toBe(0);
  });

  it('deletes a posting missing from a complete feed and keeps decided cards detached', async () => {
    const c = await company(); const p = await profile();
    const jobs = await collectSource(c, {}, { fetchJobs: async () => [job('dismissed'), job('applied'), job('waiting')] });
    await match(p.id, c, jobs);
    const id = (source: string) => jobs.find(j => j.sourcePostingId === source)!.catalogId;
    await prisma.jobLead.updateMany({ where: { profileId: p.id, postingId: id('dismissed') }, data: { status: 'REJECTED' } });
    await prisma.jobLead.updateMany({ where: { profileId: p.id, postingId: id('applied') }, data: { status: 'APPLIED' } });
    await collectSource(c, {}, { force: true, fetchJobs: async () => [] });
    expect(await prisma.catalogPosting.findMany({ where: { companyId: c.id } })).toHaveLength(0);
    const leads = await prisma.jobLead.findMany({ where: { profileId: p.id } });
    expect(leads.map(l => l.status).sort()).toEqual(['APPLIED', 'REJECTED']);
    expect(leads.every(l => l.postingId === null)).toBe(true);
  });

  it('purges postings that older code left marked closed', async () => {
    const c = await company(); const p = await profile();
    const jobs = await collectSource(c, {}, { fetchJobs: async () => [job('legacy')] });
    await match(p.id, c, jobs);
    await prisma.catalogPosting.updateMany({ where: { companyId: c.id }, data: { availability: 'closed', closedAt: new Date() } });
    expect(await purgeClosedPostings()).toBe(1);
    expect(await prisma.catalogPosting.count({ where: { companyId: c.id } })).toBe(0);
    expect(await prisma.jobLead.count({ where: { profileId: p.id } })).toBe(0);
  });

  it('remembers a screened-out posting per profile instead of evaluating and counting it again', async () => {
    const c = await company(); const a = await profile(); const b = await profile();
    const jobs = await collectSource(c, {}, { fetchJobs: async () => [job('amsterdam', { location: 'Amsterdam, Netherlands' })] });
    const india = { country: countryByCode('IN') };

    const first = emptyTally();
    await admit(await openIntake(a.id, india, scoring), c, jobs, first, makeReject(first));
    expect(first.rejected.otherCountry).toBe(1);
    expect(await prisma.screenedPosting.count({ where: { profileId: a.id, postingId: jobs[0]!.catalogId! } })).toBe(1);

    // Same profile, same posting: skipped silently, no second rejection.
    const again = emptyTally();
    await admit(await openIntake(a.id, india, scoring), c, jobs, again, makeReject(again));
    expect(again.relevant).toBe(0);
    expect(Object.values(again.rejected).reduce((sum, n) => sum + n, 0)).toBe(0);

    // The marker is per profile: another person's rules still see the posting.
    const other = emptyTally();
    await admit(await openIntake(b.id, india, scoring), c, jobs, other, makeReject(other));
    expect(other.rejected.otherCountry).toBe(1);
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
  it('ranks an unstated foreign seat down instead of dropping it, and keeps regions that include India', () => {
    // Nothing said either way: kept, but ranked below a job that is clearly open.
    expect(locationVerdict('London, UK', 'onsite', 'Build APIs.')).toBe('unknown');
    expect(locationPenalty('London, UK', 'onsite', 'Build APIs.')).toBe(12);
    expect(locationPenalty('London, UK', 'remote', 'Build APIs.')).toBe(6);
    expect(locationPenalty('Bengaluru, India', 'onsite', '')).toBe(0);
    // A region India sits in is not a foreign seat; a named country inside it is.
    expect(locationVerdict('Remote, APAC', 'remote', '')).toBe('yes');
    expect(locationVerdict('Asia, Korea, Seoul', 'onsite', '')).toBe('unknown');
    // Only an outright refusal is a hard no.
    expect(locationVerdict('London, UK', 'onsite', 'We cannot sponsor visas.')).toBe('no');
    expect(locationVerdict('London, UK', 'onsite', 'Visa sponsorship is available.')).toBe('yes');
  });
  it('does not call a posting stale while its board still lists it', () => {
    const now = new Date('2026-12-18T00:00:00Z');
    const posted = new Date('2026-06-01T00:00:00Z'); // 200 days old
    expect(isStale(posted, { now })).toBe(true);
    expect(isStale(posted, { now, lastSeenAt: new Date('2026-12-10T00:00:00Z') })).toBe(false);
    expect(isStale(posted, { now, lastSeenAt: new Date('2026-09-01T00:00:00Z') })).toBe(true);
    expect(isStale(null, { now })).toBe(false);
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
