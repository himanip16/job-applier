import { citiesIn } from '@ja/shared';

export interface FacetInput {
  companyName: string;
  location: string | null;
}

export interface FacetOutput {
  companies: Array<{ name: string; count: number }>;
  cities: Array<{ name: string; count: number }>;
  tiers: Array<{ name: string; count: number }>;
}

/**
 * Calculate facet counts for companies, cities, and tiers.
 */
export function calculateFacets(
  rows: FacetInput[],
  directory: Map<string, { tier?: string }>,
): FacetOutput {
  const tally = (keys: string[]) => {
    const m = new Map<string, number>();
    for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
    return [...m].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  };

  const facts = (name: string) => directory.get(name.toLowerCase());

  return {
    companies: tally(rows.map((r) => r.companyName)),
    cities: tally(rows.flatMap((r) => citiesIn(r.location))),
    tiers: tally(rows.flatMap((r) => facts(r.companyName)?.tier ?? [])),
  };
}
