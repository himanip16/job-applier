import { describe, expect, it } from 'vitest';
import { requiredExperience, requiresMoreThan5YearsExperience } from '../src/discovery/jobFilters.js';

/**
 * Tests for job filtering logic that don't require database access.
 *
 * These test the pure functions in jobFilters.ts that parse job descriptions
 * for experience requirements and seniority indicators.
 */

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
    // The quote is the matched phrase, not the whole sentence; the requirement
    // (min 7) is what has to survive the preferred clause.
    expect(requiredExperience('7+ years of experience required. Nice to have: Kubernetes.')).toEqual({ min: 7, quote: '7+ years of experience' });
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

  it('handles various experience phrasings', () => {
    expect(requiredExperience('experience: 5+ years')).toEqual({ min: 5, quote: 'experience: 5+ years' });
    expect(requiredExperience('Experience required - 3 to 5 years')).toEqual({ min: 3, max: 5, quote: 'Experience required - 3 to 5 years' });
    expect(requiredExperience('Experience:\n- 7+ years')).toEqual({ min: 7, quote: 'Experience:\n- 7+ years' });
  });

  it('returns null for no experience stated', () => {
    expect(requiredExperience('No experience requirement stated.')).toBeNull();
    expect(requiredExperience('We are looking for great engineers.')).toBeNull();
    expect(requiredExperience('')).toBeNull();
    expect(requiredExperience(null)).toBeNull();
    expect(requiredExperience(undefined)).toBeNull();
  });

  it('filters out unreasonable values', () => {
    expect(requiredExperience('0 years of experience.')).toBeNull();
    expect(requiredExperience('-5 years of experience.')).toBeNull();
    expect(requiredExperience('100 years of experience.')).toBeNull();
  });

  it('requiresMoreThan5YearsExperience returns correct boolean', () => {
    expect(requiresMoreThan5YearsExperience('6+ years of experience required.')).toBe(true);
    expect(requiresMoreThan5YearsExperience('3-5 years of experience.')).toBe(false);
    expect(requiresMoreThan5YearsExperience('No experience requirement stated.')).toBe(false);
    expect(requiresMoreThan5YearsExperience('Must be at least 18 years old.')).toBe(false);
  });
});
