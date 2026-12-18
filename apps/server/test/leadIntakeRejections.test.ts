import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Rejection } from '../src/discovery/screening.js';
import type { DiscoveredJob } from '../src/discovery/sources/index.js';
import { postingUrlKey } from '../src/discovery/postingIdentity.js';
import { admitRanked, emptyTally, type Intake, type IntakeTally } from '../src/discovery/leadIntake.js';

const { createManyAndReturn } = vi.hoisted(() => ({ createManyAndReturn: vi.fn() }));

vi.mock('../src/lib/db.js', () => ({
  prisma: {
    jobLead: {
      count: vi.fn(async () => 0),
      updateMany: vi.fn(async () => ({ count: 0 })),
      createManyAndReturn,
      create: vi.fn(),
    },
  },
  Prisma: {},
}));

const job = (company: string, n: number, over: Partial<DiscoveredJob> = {}): DiscoveredJob => ({
  url: `https://boards.example.com/${company.toLowerCase()}/jobs/${n}`,
  ats: 'test',
  title: 'Backend Engineer',
  companyName: company,
  location: 'Bengaluru, India',
  remote: 'unknown',
  descriptionText: 'Build backend services and APIs.',
  ...over,
});

const intake = (known: Set<string>): Intake => ({
  profileId: 'profile-1',
  rules: { candidateYears: 4 },
  scoring: { signals: new Map(), vocabulary: new Set(), candidateYears: 4 },
  known,
  knownPostings: new Set(),
  decidedJobs: new Set(),
  screened: new Set(),
});

/** Per-company rejection counts must add up to the run tally, reason by reason. */
const expectBreakdownMatchesTally = (tally: IntakeTally, breakdowns: Map<string, { rejected: Record<Rejection, number> }>) => {
  for (const reason of Object.keys(tally.rejected) as Rejection[]) {
    const sum = [...breakdowns.values()].reduce((s, b) => s + b.rejected[reason], 0);
    expect(sum, `company breakdown for ${reason}`).toBe(tally.rejected[reason]);
  }
};

describe('admitRanked rejection accounting', () => {
  beforeEach(() => {
    createManyAndReturn.mockReset();
  });

  it('counts every rejection in both the tally and the per-company breakdown', async () => {
    const seenUrl = 'https://boards.example.com/acme/jobs/seen';
    const known = new Set([postingUrlKey(seenUrl)]);

    const acmeJobs: DiscoveredJob[] = [
      job('Acme', 0, { postedAt: new Date(Date.now() - 400 * 24 * 60 * 60 * 1000) }), // tooOld
      job('Acme', 1, { url: seenUrl }), // alreadySeen before scoring
      ...Array.from({ length: 105 }, (_, i) => job('Acme', i + 2)), // 100 fit, 5 overflow the queue
    ];
    const betaJobs: DiscoveredJob[] = [
      job('Beta', 0, { title: 'Software Engineering Intern' }), // tooJunior
      // Sorts ahead of Acme's URLs so it fits inside the queue capacity.
      job('Beta', 1, { url: 'https://boards.example.com/0/jobs/1' }), // saved
    ];

    // Acme's batch conflicts with leads saved since intake opened, so every
    // pending row comes back missing and is rejected as alreadySeen inside
    // insertLeads. Beta's row is created.
    createManyAndReturn.mockImplementation(async ({ data }: { data: { url: string; companyName: string }[] }) =>
      data.filter((d) => d.companyName === 'Beta').map((d, i) => ({ id: `lead-${i}`, url: d.url })),
    );

    const tally = emptyTally();
    const result = await admitRanked(
      intake(known),
      [
        { company: { id: 'acme', name: 'Acme' }, jobs: acmeJobs },
        { company: { id: 'beta', name: 'Beta' }, jobs: betaJobs },
      ],
      tally,
      true,
    );

    expect(tally.saved).toBe(1);
    expect(tally.rejected.tooOld).toBe(1);
    expect(tally.rejected.tooJunior).toBe(1);
    // 106 candidates, capacity 100: Beta's one survivor plus 99 of Acme's fit,
    // leaving 6 of Acme's overflowing.
    expect(tally.rejected.queueFull).toBe(6);
    // 1 seen before scoring + 99 dropped by the insert = 100.
    expect(tally.rejected.alreadySeen).toBe(100);

    const breakdowns = result.companyRejections!;
    expect(breakdowns.get('acme')!.rejected.alreadySeen).toBe(100);
    expect(breakdowns.get('acme')!.rejected.queueFull).toBe(6);
    expect(breakdowns.get('beta')!.rejected.tooJunior).toBe(1);

    expectBreakdownMatchesTally(tally, breakdowns);
  });
});
