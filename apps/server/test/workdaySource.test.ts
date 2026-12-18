import { describe, expect, it, vi } from 'vitest';
import { workdaySource } from '../src/discovery/sources/careerSites/workday.js';

/**
 * Workday answers plain Node/curl with a Cloudflare challenge (429), while a
 * real browser page gets 200. The source must use the browser transport when
 * the caller offers one, for listings and detail pages alike.
 */
describe('the Workday source', () => {
  it('reads listings and details through the browser transport', async () => {
    const calls: { url: string; method?: string }[] = [];
    const browserFetch = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({ url, method: init?.method });
      if (url.endsWith('/jobs')) {
        return {
          status: 200,
          text: JSON.stringify({
            total: 1,
            jobPostings: [{ title: 'Backend Engineer', externalPath: '/job/India/Backend_JR1', locationsText: 'Bengaluru, India' }],
          }),
        };
      }
      return {
        status: 200,
        text: JSON.stringify({
          jobPostingInfo: {
            title: 'Backend Engineer',
            jobDescription: '<p>Go and Postgres.</p>',
            location: 'Bengaluru, India',
            startDate: '2026-01-01',
            externalUrl: 'https://acme.wd1.myworkdayjobs.com/Site/job/India/Backend_JR1',
          },
        }),
      };
    });

    const jobs = await workdaySource.fetchJobs('acme.wd1/Site', {
      queries: ['Backend Engineer'],
      browserFetch,
    });

    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ ats: 'workday', title: 'Backend Engineer', location: 'Bengaluru, India' });
    expect(jobs[0]?.descriptionText).toContain('Go and Postgres.');
    // No request escaped to plain fetch: listing POST and detail GET both went
    // through the browser.
    expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
    expect(calls.every((c) => c.url.startsWith('https://acme.wd1.myworkdayjobs.com/'))).toBe(true);
  });
});
