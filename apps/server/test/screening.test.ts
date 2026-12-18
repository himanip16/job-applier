import { describe, expect, it } from 'vitest';
import { looksLikeRealJob, screen } from '../src/discovery/screening.js';
import type { DiscoveredJob } from '../src/discovery/sources/index.js';

const job = (over: Partial<DiscoveredJob> = {}): DiscoveredJob => ({
  url: 'https://boards.example.com/acme/jobs/1',
  ats: 'greenhouse',
  title: 'Backend Engineer',
  companyName: 'Acme',
  location: 'Bengaluru, India',
  remote: 'unknown',
  descriptionText: 'Build backend services and APIs.',
  ...over,
});

describe('junk postings', () => {
  it('keeps a real posting', () => {
    expect(looksLikeRealJob('Acme', 'Backend Engineer')).toBe(true);
    expect(screen(job(), { candidateYears: 4 })).toBeNull();
  });

  it.each([
    'Apply',
    'Career Opportunities: Sign In',
    'Job Title: Sr. Software Engineer',
    'JPMC Candidate Experience page Careers',
  ])('rejects the page heading %j', (title) => {
    expect(looksLikeRealJob('Acme', title)).toBe(false);
    expect(screen(job({ title }), {})).toBe('notAJob');
  });

  it('rejects a company that is page furniture, not an employer', () => {
    expect(screen(job({ companyName: 'careers' }), {})).toBe('notAJob');
  });
});
