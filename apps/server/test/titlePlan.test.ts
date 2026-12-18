import { describe, expect, it } from 'vitest';
import { jobMatchesPlan, normalizeTitle, withoutLevel } from '../src/discovery/titleMatch.js';
import { sanitizeRoleTitles } from '../src/discovery/searchQueries.js';

/**
 * Golden set for title matching and plan hygiene.
 *
 * Each entry is a real-world title shape, labelled keep or drop. When a
 * matching rule changes, these are the cases that must not regress - the point
 * of the exercise being that a fix for one over-strict rule does not quietly
 * reopen a hole another rule closed.
 */

describe('title normalisation', () => {
  it('maps the ways companies write the same level onto one form', () => {
    expect(normalizeTitle('SDE-2')).toBe('software engineer');
    expect(normalizeTitle('SDE II')).toBe('software engineer');
    expect(normalizeTitle('Software Development Engineer II')).toBe('software engineer');
    expect(withoutLevel(normalizeTitle('Software Engineer 2'))).toBe('software engineer');
  });

  it('knows Member of Technical Staff is a software engineer, and SMTS is senior', () => {
    expect(normalizeTitle('Member of Technical Staff')).toBe('software engineer');
    expect(normalizeTitle('SMTS')).toBe('senior software engineer');
  });
});

describe('jobMatchesPlan golden set', () => {
  const plan = ['Software Engineer', 'Backend Engineer', 'Site Reliability Engineer', 'Security Software Engineer'];

  const keep = [
    'Member of Technical Staff',
    'SDE-2',
    'Software Engineer II, Platform',
    'Backend Developer',
    'Senior Backend Engineer (Payments)',
    'Site Reliability Engineer',
    'Security Engineer',
  ];
  const drop = [
    'Account Executive',
    'Product Designer',
    'Counsel, Product & Regulatory - Payments & AML',
  ];

  it.each(keep)('keeps %s', (title) => {
    expect(jobMatchesPlan({ title }, plan)).toBe(true);
  });

  it.each(drop)('drops %s', (title) => {
    expect(jobMatchesPlan({ title }, plan)).toBe(false);
  });

  // Known gaps, kept visible instead of silently omitted. When one starts
  // passing, vitest reports it and the case moves up into `keep`.
  it.fails('keeps a misspelled Site Reliablity Engineer', () => {
    expect(jobMatchesPlan({ title: 'Site Reliablity Engineer' }, plan)).toBe(true);
  });

  it.fails('keeps a Cybersecurity Engineer for a security plan', () => {
    expect(jobMatchesPlan({ title: 'Cybersecurity Engineer' }, plan)).toBe(true);
  });

  it.fails('keeps a Kubernetes Engineer for a platform plan', () => {
    expect(jobMatchesPlan({ title: 'Kubernetes Engineer' }, [...plan, 'Platform Engineer'])).toBe(true);
  });
});

describe('plan hygiene', () => {
  it('strips a page artifact and a bare fragment, and dedupes by role kind', () => {
    expect(
      sanitizeRoleTitles(['You are applying for Software Engineer', 'Software Engineer-1', 'backend', 'Backend Engineer']),
    ).toEqual(['Software Engineer', 'Backend Engineer']);
  });

  it('drops a fragment that is not a role at all', () => {
    expect(sanitizeRoleTitles(['backend'])).toEqual([]);
  });
});
