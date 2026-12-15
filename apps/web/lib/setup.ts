'use client';

import { useOverview, type Overview } from './overview';

export type SetupStep = Overview['setup'][number];

/**
 * The setup checklist, derived from the one /api/overview poll every page
 * already shares. Banner, nav and action gating all read this so they cannot
 * disagree about what is done — the mismatched-counts problem Home had came
 * from each surface counting differently.
 *
 * Until the first overview lands `items` is empty and `complete` is false;
 * callers that gate actions should treat "no data yet" as "not blocked" so a
 * slow poll never disables the UI.
 */
export function useSetupStatus(enabled: boolean = true) {
  const { data, error } = useOverview(enabled);
  const items = data?.setup ?? [];
  const doneCount = items.filter((s) => s.done).length;
  return {
    loading: enabled && !data && !error,
    items,
    doneCount,
    total: items.length,
    complete: items.length > 0 && doneCount === items.length,
    overview: data,
  };
}

/** The setup steps among `ids` that are not done yet. */
export function missingSteps(items: SetupStep[], ids: string[]): SetupStep[] {
  return items.filter((s) => ids.includes(s.id) && !s.done);
}
