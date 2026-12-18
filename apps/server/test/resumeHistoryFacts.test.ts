import { beforeEach, describe, expect, it } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const { prisma } = await import('../src/lib/db.js');
const { mergeHistoryFacts, replaceHistoryFacts } = await import('../src/resume/applyToProfile.js');

let profileId: string;

const experience = (overrides: Record<string, unknown> = {}) => ({
  company: 'Deliveroo',
  title: 'Software Engineer 2',
  location: 'Bangalore',
  startDate: 'Oct 2025',
  endDate: '',
  isCurrent: true,
  ...overrides,
});

beforeEach(async () => {
  await prisma.profileFact.deleteMany({});
  await prisma.profile.deleteMany({});
  await prisma.user.deleteMany({});
  const user = await prisma.user.create({
    data: { email: 'history@example.com', passwordHash: 'not-used-here' },
  });
  const profile = await prisma.profile.create({
    data: {
      userId: user.id,
      email: 'history@example.com',
      fullName: 'History User',
      firstName: 'History',
      lastName: 'User',
    },
  });
  profileId = profile.id;
});

const factAt = (key: string) =>
  prisma.profileFact.findUnique({ where: { profileId_key: { profileId, key } } });

describe('mergeHistoryFacts', () => {
  it('writes employment facts from an extraction', async () => {
    const result = await replaceHistoryFacts(profileId, { experience: [experience()], education: [] });

    expect(result).toEqual({ written: 1, kept: 0, removed: 0 });
    const fact = await factAt('employment.1');
    expect(fact?.label).toBe('Experience 1');
    expect(fact?.value).toContain('Company: Deliveroo');
    expect(fact?.value).toContain('End: Present');
  });

  it('never overwrites a fact the candidate edited', async () => {
    await prisma.profileFact.create({
      data: { profileId, key: 'employment.1', label: 'Experience 1', value: 'Company: My own wording', userEdited: true },
    });

    const result = await replaceHistoryFacts(profileId, {
      experience: [experience(), experience({ company: 'Uber', title: 'Software Engineer' })],
      education: [],
    });

    expect(result).toEqual({ written: 1, kept: 1, removed: 0 });
    expect((await factAt('employment.1'))?.value).toBe('Company: My own wording');
    expect((await factAt('employment.2'))?.value).toContain('Company: Uber');
  });

  it('removes surplus derived rows when the resume lists fewer entries', async () => {
    await prisma.profileFact.createMany({
      data: [
        { profileId, key: 'employment.1', label: 'Experience 1', value: 'old 1' },
        { profileId, key: 'employment.2', label: 'Experience 2', value: 'old 2' },
        { profileId, key: 'employment.3', label: 'Experience 3', value: 'old 3' },
      ],
    });

    const result = await replaceHistoryFacts(profileId, { experience: [experience()], education: [] });

    expect(result.removed).toBe(2);
    expect(await prisma.profileFact.count({ where: { profileId, key: { startsWith: 'employment.' } } })).toBe(1);
  });

  it('keeps surplus rows the candidate edited', async () => {
    await prisma.profileFact.createMany({
      data: [
        { profileId, key: 'employment.1', label: 'Experience 1', value: 'old 1' },
        { profileId, key: 'employment.2', label: 'Experience 2', value: 'mine', userEdited: true },
      ],
    });

    const result = await replaceHistoryFacts(profileId, { experience: [experience()], education: [] });

    expect(result).toEqual({ written: 1, kept: 1, removed: 0 });
    expect((await factAt('employment.2'))?.value).toBe('mine');
  });

  it('leaves education alone when the extraction has none', async () => {
    await prisma.profileFact.create({
      data: { profileId, key: 'education.1', label: 'Education 1', value: 'School: Haldia' },
    });

    await replaceHistoryFacts(profileId, { experience: [experience()], education: [] });

    expect((await factAt('education.1'))?.value).toBe('School: Haldia');
  });

  it('merges education entries too', async () => {
    const result = await replaceHistoryFacts(profileId, {
      experience: [],
      education: [{
        institution: 'Haldia Institute of Technology',
        degree: 'Bachelor of Technology',
        field: 'Computer Science',
        location: 'West Bengal',
        startDate: '2017',
        endDate: '2021',
        gpa: '8.05',
      }],
    });

    expect(result.written).toBe(1);
    const fact = await factAt('education.1');
    expect(fact?.value).toContain('School: Haldia Institute of Technology');
    expect(fact?.value).toContain('CGPA: 8.05');
  });

  it('shares the caller transaction', async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        await mergeHistoryFacts(tx, profileId, { experience: [experience()], education: [] });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');

    expect(await prisma.profileFact.count({ where: { profileId } })).toBe(0);
  });
});
