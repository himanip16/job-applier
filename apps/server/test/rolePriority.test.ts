import { describe, expect, it } from 'vitest';
import { prioritizeRole } from '../src/discovery/searchQueries.js';

describe('preferred search role', () => {
  it('puts the preferred role first and retains other search directions within the limit', () => {
    const result = prioritizeRole({ roleTitles: ['Full Stack Engineer', 'Data Engineer'], queries: ['full stack engineer India', 'data engineer India'] }, 'Backend Engineer', 3);
    expect(result.roleTitles).toEqual(['Backend Engineer', 'Full Stack Engineer', 'Data Engineer']);
    expect(result.queries).toEqual(['Backend Engineer jobs', 'full stack engineer India', 'data engineer India']);
  });

  it('leaves other profiles unchanged when no preference is saved', () => {
    const plan = { roleTitles: ['Data Engineer'], queries: ['data engineer'] };
    expect(prioritizeRole(plan, undefined, 3)).toEqual(plan);
  });

  it('places the secondary role after the primary role', () => {
    const result = prioritizeRole({ roleTitles: ['Data Engineer'], queries: ['data engineer'] }, 'Backend Engineer', 3, 'Full Stack Engineer');
    expect(result.roleTitles.slice(0, 2)).toEqual(['Backend Engineer', 'Full Stack Engineer']);
    expect(result.queries.slice(0, 2)).toEqual(['Backend Engineer jobs', 'Full Stack Engineer jobs']);
  });
});
