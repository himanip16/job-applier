import { describe, expect, it } from 'vitest';
import { isSeniorLevel, requiredExperience, requiresMoreThan5YearsExperience } from '../src/discovery/jobFilters.js';

/**
 * The title gates, read without a database: nothing here writes or deletes.
 *
 * Both gates fail silently - a posting they drop never reaches the queue - so
 * the cases are the titles real boards post under other names.
 */

// searchQueries imports the Prisma client; under vitest that refuses anything
// but a _test database, and building it runs no query.
const { titleMatchesPlan, normalizeTitle, jobMatchesPlan } = await import('../src/discovery/searchQueries.js');
const { boardSearchTitles } = await import('../src/discovery/titleMatch.js');

describe('one vocabulary for titles', () => {
  it('reads SDE, MTS and Developer as the engineer titles they are', () => {
    expect(normalizeTitle('SDE-2')).toBe('software engineer');
    expect(normalizeTitle('SDE II, Payments')).toBe('software engineer payments');
    expect(normalizeTitle('Software Development Engineer')).toBe('software engineer');
    expect(normalizeTitle('Member of Technical Staff')).toBe('software engineer');
    expect(normalizeTitle('SMTS')).toBe('senior software engineer');
    expect(normalizeTitle('Backend Developer')).toBe('backend engineer');
  });

  it('matches plans and postings that name the same job differently', () => {
    expect(titleMatchesPlan('SDE-2', ['Software Engineer'])).toBe(true);
    expect(titleMatchesPlan('Backend Developer', ['Backend Engineer'])).toBe(true);
    expect(titleMatchesPlan('MTS 2', ['Software Engineer'])).toBe(true);
    expect(titleMatchesPlan('SMTS', ['Senior Software Engineer'])).toBe(true);
    expect(titleMatchesPlan('Backend Engineer', ['Backend Developer'])).toBe(true);
  });

  it('does not widen into other jobs', () => {
    expect(titleMatchesPlan('SDET', ['Software Engineer'])).toBe(false);
    expect(titleMatchesPlan('Frontend Developer', ['Backend Engineer'])).toBe(false);
    expect(titleMatchesPlan('Technical Recruiter', ['Software Engineer'])).toBe(false);
  });

  it('matches spelling variants and generic engineering levels', () => {
    expect(titleMatchesPlan('Back-end Developer II', ['Backend Engineer'])).toBe(true);
    expect(titleMatchesPlan('Full Stack Engineer', ['Fullstack Developer'])).toBe(true);
    expect(titleMatchesPlan('SDE II', ['Senior Software Engineer'])).toBe(true);
    expect(titleMatchesPlan('Recruiter', ['Senior'])).toBe(false);
  });

  it('uses responsibilities when a software title does not name its speciality', () => {
    expect(jobMatchesPlan({ title: 'Software Engineer II', descriptionText: 'Build server-side services in Go.' }, ['Backend Engineer'])).toBe(true);
    expect(jobMatchesPlan({ title: 'MTS 2', descriptionText: 'Own our backend payment services.' }, ['Backend Engineer'])).toBe(true);
    expect(jobMatchesPlan({ title: 'Software Engineer II', descriptionText: 'Build user interfaces in React.' }, ['Backend Engineer'])).toBe(false);
    expect(jobMatchesPlan({ title: 'Software Engineer II' }, ['Backend Engineer'])).toBe(false);
  });

  it('does not let incidental description keywords override a different role', () => {
    for (const title of ['Frontend Engineer', 'Technical Recruiter', 'Sales Engineer', 'Counsel, Payments']) {
      expect(jobMatchesPlan({ title, descriptionText: 'Work alongside backend software engineers.' }, ['Backend Engineer'])).toBe(false);
    }
  });

  it('uses two stated skills to find generic software jobs without admitting different roles', () => {
    const skills = ['Go', 'Kafka'];
    expect(jobMatchesPlan({ title: 'Software Engineer II', descriptionText: 'Build services using Go and Kafka.' }, ['Backend Engineer'], skills)).toBe(true);
    expect(jobMatchesPlan({ title: 'Software Engineer II', descriptionText: 'Build services using Go.' }, ['Backend Engineer'], skills)).toBe(false);
    expect(jobMatchesPlan({ title: 'Frontend Engineer', descriptionText: 'Uses Go and Kafka.' }, ['Backend Engineer'], skills)).toBe(false);
  });

  it('adds generic board searches for specializations without broadening the role gate', () => {
    expect(boardSearchTitles(['Backend Engineer'])).toContain('Software Development Engineer');
    expect(boardSearchTitles(['Product Designer'])).toEqual(['Product Designer']);
  });
});

describe('the seniority gate', () => {
  it('matches whole words, not pieces of them', () => {
    expect(isSeniorLevel('Staff Software Engineer')).toBe(true);
    expect(isSeniorLevel('Staffing Platform Engineer')).toBe(false);
    expect(isSeniorLevel('Connectors Engineer')).toBe(false);
  });

  it('does not read Member of Technical Staff as the staff level', () => {
    expect(isSeniorLevel('Member of Technical Staff')).toBe(false);
    expect(isSeniorLevel('SMTS, Platform')).toBe(false);
    expect(isSeniorLevel('Principal MTS')).toBe(true);
    expect(isSeniorLevel('LMTS')).toBe(true);
    expect(isSeniorLevel('Lead Member of Technical Staff')).toBe(true);
  });

  it('only counts "manager" in the role, not the team', () => {
    expect(isSeniorLevel('Software Engineer – Package Manager')).toBe(false);
    expect(isSeniorLevel('Software Engineer, Package Manager')).toBe(false);
    expect(isSeniorLevel('Engineering Manager – Payments')).toBe(true);
    expect(isSeniorLevel('Engineering Manager, Payments')).toBe(true);
    expect(isSeniorLevel('Full-Stack Engineering Manager')).toBe(true);
  });
});

describe('the experience requirement parser', () => {
  it('extracts years of experience from standard phrasing', () => {
    expect(requiredExperience('We require 5+ years of experience.')).toEqual({ min: 5, quote: '5+ years of experience' });
    expect(requiredExperience('3-5 years of professional experience required.')).toEqual({ min: 3, max: 5, quote: '3-5 years of professional experience' });
    expect(requiredExperience('Minimum 7 years experience.')).toEqual({ min: 7, quote: 'Minimum 7 years experience' });
  });

  it('picks the strictest requirement when multiple are stated', () => {
    expect(requiredExperience('3+ years of Python and 7+ years of distributed systems experience.')).toEqual({ min: 7, quote: '7+ years of distributed systems experience' });
  });

  it('does not match age requirements as experience', () => {
    // Bug fix: "at least 18 years old" should not be parsed as requiring 18 years of experience
    expect(requiredExperience('Must be at least 18 years old.')).toBeNull();
    expect(requiredExperience('Candidates must be at least 21 years of age.')).toBeNull();
    expect(requiredExperience('You must be at least 18 years old to apply.')).toBeNull();
  });

  it('does not match in the middle of longer numbers', () => {
    // Bug fix: "125 years" should not match as "25 years"
    expect(requiredExperience('Founded 125 years ago.')).toBeNull();
    expect(requiredExperience('115 years of company history.')).toBeNull();
    expect(requiredExperience('With 25 years of experience, you are ideal.')).toEqual({ min: 25, quote: '25 years of experience' });
  });

  it('skips entire "preferred" sections but keeps real requirements', () => {
    // Bug fix: bullets under "Nice to have:" should be skipped entirely
    const text = `
Requirements:
- 5+ years of experience
- Strong Go skills

Nice to have:
- 8+ years of experience with distributed systems
- Kubernetes expertise
`;
    expect(requiredExperience(text)).toEqual({ min: 5, quote: '5+ years of experience' });
  });

  it('handles inline "preferred" clauses by removing only that clause', () => {
    // Bug fix: "5+ years of experience; Python preferred" should keep the 5+ years requirement
    expect(requiredExperience('5+ years of experience; Python preferred.')).toEqual({ min: 5, quote: '5+ years of experience' });
    expect(requiredExperience('3+ years of Go, plus preferred knowledge of Rust.')).toEqual({ min: 3, quote: '3+ years of Go' });
  });

  it('does not drop real requirements when mixed with preferred clauses', () => {
    // Bug fix: ensure real requirements aren't lost when "preferred" appears elsewhere
    expect(requiredExperience('7+ years of experience required. Nice to have: Kubernetes.')).toEqual({ min: 7, quote: '7+ years of experience required' });
  });

  it('handles bullet lists with mixed content', () => {
    const text = `
Requirements:
- 3+ years of backend experience
- Experience with cloud platforms (AWS preferred)
- Strong communication skills
`;
    expect(requiredExperience(text)).toEqual({ min: 3, quote: '3+ years of backend experience' });
  });

  it('does not cross clause boundaries when matching', () => {
    // Bug fix: "5 years in business, our team has experience" should not match as 5-year experience requirement
    expect(requiredExperience('5 years in business, our team has experience building great products.')).toBeNull();
    expect(requiredExperience('5 years of experience; our team has 100+ years combined.')).toEqual({ min: 5, quote: '5 years of experience' });
  });

  it('requiresMoreThan5YearsExperience returns correct boolean', () => {
    expect(requiresMoreThan5YearsExperience('6+ years of experience required.')).toBe(true);
    expect(requiresMoreThan5YearsExperience('3-5 years of experience.')).toBe(false);
    expect(requiresMoreThan5YearsExperience('No experience requirement stated.')).toBe(false);
    expect(requiresMoreThan5YearsExperience('Must be at least 18 years old.')).toBe(false);
  });
});
