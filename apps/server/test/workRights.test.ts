import { describe, expect, it } from 'vitest';
import {
  workRights,
  extractJobCountry,
  authResultToBoolean,
  extractWorkRights,
  shouldSkipJob,
  postingOffersSponsorship,
  postingRulesOutSponsorship,
  type WorkRights,
  type WorkPermit,
} from '../src/engine/workRights.js';
import type { ProfileFact } from '../src/lib/db.js';

describe('extractJobCountry', () => {
  it('extracts country from city, country format', () => {
    expect(extractJobCountry('Bengaluru, India')).toBe('IN');
    expect(extractJobCountry('London, UK')).toBe('GB');
    expect(extractJobCountry('San Francisco, US')).toBe('US');
  });

  it('extracts country from country name', () => {
    expect(extractJobCountry('India')).toBe('IN');
    expect(extractJobCountry('United States')).toBe('US');
    expect(extractJobCountry('Germany')).toBe('DE');
  });

  it('extracts country from remote with country in parentheses', () => {
    expect(extractJobCountry('Remote (India)')).toBe('IN');
    expect(extractJobCountry('Remote (US)')).toBe('US');
    expect(extractJobCountry('Remote (UK)')).toBe('GB');
  });

  it('returns null for remote without country', () => {
    expect(extractJobCountry('Remote')).toBeNull();
    expect(extractJobCountry('Remote - Worldwide')).toBeNull();
  });

  it('returns null for region-only locations', () => {
    expect(extractJobCountry('Remote, EMEA')).toBeNull();
    expect(extractJobCountry('EMEA')).toBeNull();
    expect(extractJobCountry('APAC')).toBeNull();
  });

  it('returns null for empty or null input', () => {
    expect(extractJobCountry('')).toBeNull();
    expect(extractJobCountry(null)).toBeNull();
    expect(extractJobCountry(undefined)).toBeNull();
  });
});

describe('workRights', () => {
  const indianCitizen: WorkRights = {
    citizenships: ['IN'],
    residenceCountry: 'IN',
    permits: [],
  };

  const usCitizen: WorkRights = {
    citizenships: ['US'],
    residenceCountry: 'US',
    permits: [],
  };

  const euCitizen: WorkRights = {
    citizenships: ['FR'],
    residenceCountry: 'FR',
    permits: [],
  };

  const indianWithUSPermit: WorkRights = {
    citizenships: ['IN'],
    residenceCountry: 'IN',
    permits: [
      {
        country: 'US',
        type: 'H-1B',
        expiresOn: '2027-12-31',
        employerLocked: true,
      },
    ],
  };

  const indianWithExpiredUSPermit: WorkRights = {
    citizenships: ['IN'],
    residenceCountry: 'IN',
    permits: [
      {
        country: 'US',
        type: 'H-1B',
        expiresOn: '2020-12-31',
        employerLocked: true,
      },
    ],
  };

  it('citizen of job country is authorized, no sponsorship needed', () => {
    const result = workRights(indianCitizen, 'IN');
    expect(result).toEqual({
      authorized: true,
      needsSponsorship: false,
      why: 'Citizen of IN.',
    });
  });

  it('citizen cannot work in different country without permit', () => {
    const result = workRights(indianCitizen, 'US');
    expect(result).toEqual({
      authorized: false,
      needsSponsorship: true,
      why: 'No right to work in US on record.',
    });
  });

  it('EU citizen can work in other EU country (free movement)', () => {
    const result = workRights(euCitizen, 'DE');
    expect(result).toEqual({
      authorized: true,
      needsSponsorship: false,
      why: 'Free movement rights.',
    });
  });

  it('Swiss citizen can work in EU (free movement)', () => {
    const swissCitizen: WorkRights = {
      citizenships: ['CH'],
      residenceCountry: 'CH',
      permits: [],
    };
    const result = workRights(swissCitizen, 'DE');
    expect(result).toEqual({
      authorized: true,
      needsSponsorship: false,
      why: 'Free movement rights.',
    });
  });

  it('UK citizen can work in Ireland (Common Travel Area)', () => {
    const ukCitizen: WorkRights = {
      citizenships: ['GB'],
      residenceCountry: 'GB',
      permits: [],
    };
    const result = workRights(ukCitizen, 'IE');
    expect(result).toEqual({
      authorized: true,
      needsSponsorship: false,
      why: 'Free movement rights.',
    });
  });

  it('valid permit grants authorization', () => {
    const result = workRights(indianWithUSPermit, 'US');
    expect(result).toEqual({
      authorized: true,
      needsSponsorship: true, // employer-locked permit means future sponsorship may still be needed
      why: 'Holds H-1B (expires 2027-12-31).',
    });
  });

  it('expired permit does not grant authorization', () => {
    const result = workRights(indianWithExpiredUSPermit, 'US');
    expect(result).toEqual({
      authorized: false,
      needsSponsorship: true,
      why: 'No right to work in US on record.',
    });
  });

  it('permit without expiration date is treated as valid', () => {
    const indefinitePermit: WorkRights = {
      citizenships: ['IN'],
      residenceCountry: 'IN',
      permits: [
        {
          country: 'GB',
          type: 'Indefinite Leave to Remain',
          employerLocked: false,
        },
      ],
    };
    const result = workRights(indefinitePermit, 'GB');
    expect(result).toEqual({
      authorized: true,
      needsSponsorship: null, // not employer-locked, so future sponsorship uncertain
      why: 'Holds Indefinite Leave to Remain.',
    });
  });

  it('null job country returns uncertain result', () => {
    const result = workRights(indianCitizen, null);
    expect(result).toEqual({
      authorized: null,
      needsSponsorship: null,
      why: 'Job country unclear from location.',
    });
  });

  it('multiple citizenships are supported', () => {
    const dualCitizen: WorkRights = {
      citizenships: ['IN', 'GB'],
      residenceCountry: 'IN',
      permits: [],
    };
    const result = workRights(dualCitizen, 'GB');
    expect(result).toEqual({
      authorized: true,
      needsSponsorship: false,
      why: 'Citizen of GB.',
    });
  });
});

describe('authResultToBoolean', () => {
  it('converts true to Yes', () => {
    const result = authResultToBoolean(
      { authorized: true, needsSponsorship: false, why: 'Test' },
      'authorized',
    );
    expect(result).toBe('Yes');
  });

  it('converts false to No', () => {
    const result = authResultToBoolean(
      { authorized: false, needsSponsorship: true, why: 'Test' },
      'authorized',
    );
    expect(result).toBe('No');
  });

  it('converts null to null (uncertain)', () => {
    const result = authResultToBoolean(
      { authorized: null, needsSponsorship: true, why: 'Test' },
      'authorized',
    );
    expect(result).toBeNull();
  });

  it('works for needsSponsorship field', () => {
    const result = authResultToBoolean(
      { authorized: true, needsSponsorship: false, why: 'Test' },
      'needsSponsorship',
    );
    expect(result).toBe('No');
  });
});

describe('extractWorkRights', () => {
  it('extracts complete work rights from facts', () => {
    const facts: ProfileFact[] = [
      {
        id: '1',
        profileId: 'profile1',
        key: 'work_rights.citizenships',
        label: 'Citizenships',
        value: '["IN", "GB"]',
        kind: 'LIST',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: '2',
        profileId: 'profile1',
        key: 'work_rights.residence',
        label: 'Country of residence',
        value: 'IN',
        kind: 'TEXT',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: '3',
        profileId: 'profile1',
        key: 'work_rights.permits',
        label: 'Work permits',
        value: '[{"country":"US","type":"H-1B","expiresOn":"2027-12-31","employerLocked":true}]',
        kind: 'LIST',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    const result = extractWorkRights(facts);
    expect(result).toEqual({
      citizenships: ['IN', 'GB'],
      residenceCountry: 'IN',
      permits: [
        {
          country: 'US',
          type: 'H-1B',
          expiresOn: '2027-12-31',
          employerLocked: true,
        },
      ],
    });
  });

  it('returns null if citizenships fact is missing', () => {
    const facts: ProfileFact[] = [
      {
        id: '1',
        profileId: 'profile1',
        key: 'work_rights.residence',
        label: 'Country of residence',
        value: 'IN',
        kind: 'TEXT',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    const result = extractWorkRights(facts);
    expect(result).toBeNull();
  });

  it('returns null if residence fact is missing', () => {
    const facts: ProfileFact[] = [
      {
        id: '1',
        profileId: 'profile1',
        key: 'work_rights.citizenships',
        label: 'Citizenships',
        value: '["IN"]',
        kind: 'LIST',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    const result = extractWorkRights(facts);
    expect(result).toBeNull();
  });

  it('reads the citizenship country and residence the candidate form saves', () => {
    const facts: ProfileFact[] = [
      {
        id: '1',
        profileId: 'profile1',
        key: 'citizenship.country',
        label: 'Citizenship country',
        value: 'India',
        kind: 'TEXT',
        policy: 'DECLINE',
        userEdited: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    expect(extractWorkRights(facts, 'India')).toMatchObject({
      citizenships: ['IN'],
      residenceCountry: 'IN',
    });
    // Without a residence hint the same facts cannot place the person.
    expect(extractWorkRights(facts)).toBeNull();
  });

  it('handles missing permits (returns empty array)', () => {
    const facts: ProfileFact[] = [
      {
        id: '1',
        profileId: 'profile1',
        key: 'work_rights.citizenships',
        label: 'Citizenships',
        value: '["IN"]',
        kind: 'LIST',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: '2',
        profileId: 'profile1',
        key: 'work_rights.residence',
        label: 'Country of residence',
        value: 'IN',
        kind: 'TEXT',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    const result = extractWorkRights(facts);
    expect(result).toEqual({
      citizenships: ['IN'],
      residenceCountry: 'IN',
      permits: [],
    });
  });

  it('returns null if JSON is malformed', () => {
    const facts: ProfileFact[] = [
      {
        id: '1',
        profileId: 'profile1',
        key: 'work_rights.citizenships',
        label: 'Citizenships',
        value: 'not valid json',
        kind: 'LIST',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: '2',
        profileId: 'profile1',
        key: 'work_rights.residence',
        label: 'Country of residence',
        value: 'IN',
        kind: 'TEXT',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    const result = extractWorkRights(facts);
    expect(result).toBeNull();
  });

  it('returns null if citizenships is not an array', () => {
    const facts: ProfileFact[] = [
      {
        id: '1',
        profileId: 'profile1',
        key: 'work_rights.citizenships',
        label: 'Citizenships',
        value: '"IN"',
        kind: 'TEXT',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: '2',
        profileId: 'profile1',
        key: 'work_rights.residence',
        label: 'Country of residence',
        value: 'IN',
        kind: 'TEXT',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    const result = extractWorkRights(facts);
    expect(result).toBeNull();
  });

  it('returns null if citizenships array is empty', () => {
    const facts: ProfileFact[] = [
      {
        id: '1',
        profileId: 'profile1',
        key: 'work_rights.citizenships',
        label: 'Citizenships',
        value: '[]',
        kind: 'LIST',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: '2',
        profileId: 'profile1',
        key: 'work_rights.residence',
        label: 'Country of residence',
        value: 'IN',
        kind: 'TEXT',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    const result = extractWorkRights(facts);
    expect(result).toBeNull();
  });
});

describe('shouldSkipJob', () => {
  const indianCitizen: WorkRights = {
    citizenships: ['IN'],
    residenceCountry: 'IN',
    permits: [],
  };

  const indianWithUSPermit: WorkRights = {
    citizenships: ['IN'],
    residenceCountry: 'IN',
    permits: [
      {
        country: 'US',
        type: 'H-1B',
        expiresOn: '2027-12-31',
        employerLocked: true,
      },
    ],
  };

  it('does not skip job in home country', () => {
    const result = shouldSkipJob(indianCitizen, 'Bengaluru, India', null, false);
    expect(result).toBeNull();
  });

  it('does not skip job when authorized via permit', () => {
    const result = shouldSkipJob(indianWithUSPermit, 'San Francisco, US', null, false);
    expect(result).toBeNull();
  });

  it('skips job when not authorized and posting rules out sponsorship', () => {
    const result = shouldSkipJob(
      indianCitizen,
      'New York, US',
      'We do not offer visa sponsorship.',
      true,
    );
    expect(result).toBe('Posting rules out visa sponsorship; you need sponsorship for US.');
  });

  it('does not skip job when not authorized but sponsorship is uncertain', () => {
    const result = shouldSkipJob(indianCitizen, 'New York, US', null, false);
    expect(result).toBeNull();
  });

  it('does not skip job when job country is unclear', () => {
    const result = shouldSkipJob(indianCitizen, 'Remote', null, false);
    expect(result).toBeNull();
  });

  it('does not skip job when work rights data is uncertain', () => {
    // If workRights returns null for authorized/needsSponsorship, we don't skip
    const uncertainCitizen: WorkRights = {
      citizenships: ['IN'],
      residenceCountry: 'IN',
      permits: [
        {
          country: 'GB',
          type: 'Unknown Permit',
          employerLocked: false,
        },
      ],
    };
    const result = shouldSkipJob(uncertainCitizen, 'London, UK', null, false);
    // This would depend on the actual workRights result, but the function
    // should not skip when uncertain
    expect(result).toBeNull();
  });
});

describe('postingOffersSponsorship', () => {
  it('detects explicit sponsorship offers', () => {
    expect(postingOffersSponsorship('We offer visa sponsorship for qualified candidates.')).toBe(true);
    expect(postingOffersSponsorship('We will sponsor H-1B visas.')).toBe(true);
    expect(postingOffersSponsorship('Visa sponsorship is available.')).toBe(true);
    expect(postingOffersSponsorship('We are able to sponsor work visas.')).toBe(true);
  });

  it('returns false when no sponsorship mentioned', () => {
    expect(postingOffersSponsorship('We are looking for talented engineers.')).toBe(false);
    expect(postingOffersSponsorship('Join our team in Bangalore.')).toBe(false);
    expect(postingOffersSponsorship(null)).toBe(false);
  });
});

describe('postingRulesOutSponsorship', () => {
  it('detects explicit no-sponsorship statements', () => {
    expect(postingRulesOutSponsorship('We do not offer visa sponsorship.')).toBe(true);
    expect(postingRulesOutSponsorship('No visa sponsorship available.')).toBe(true);
    expect(postingRulesOutSponsorship('Unable to sponsor visas at this time.')).toBe(true);
    expect(postingRulesOutSponsorship('Must be legally authorized to work in the US.')).toBe(true);
  });

  it('returns false when sponsorship is not ruled out', () => {
    expect(postingRulesOutSponsorship('We offer visa sponsorship.')).toBe(false);
    expect(postingRulesOutSponsorship('Join our team in Bangalore.')).toBe(false);
    expect(postingRulesOutSponsorship(null)).toBe(false);
  });
});
