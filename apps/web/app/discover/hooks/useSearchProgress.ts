'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '../../../lib/api';
import type { SearchProgress } from '../types';

/**
 * While a search runs, ask how far it has got every 2.5 s and pull in new
 * jobs as they land, rather than showing nothing until every company has
 * been read. `active` is true for the duration of a find/company search;
 * `since` is the timestamp the current run started at, so an older run's
 * progress is ignored.
 */
export function useSearchProgress(
  active: boolean,
  since: { current: number },
  refresh: () => Promise<void>,
): SearchProgress | null {
  const [progress, setProgress] = useState<SearchProgress | null>(null);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (!active) {
      setProgress(null);
      return;
    }
    let shown = 0;
    let stopped = false;
    const tick = async () => {
      try {
        const { progress: p } = await api<{ progress: SearchProgress | null }>('/api/discovery/progress');
        if (stopped || !p || new Date(p.startedAt).getTime() < since.current) return;
        setProgress(p);
        if (p.newLeads > shown) {
          shown = p.newLeads;
          await refreshRef.current();
        }
      } catch {
        // A missed tick is caught up by the next one, and the search's own result follows.
      }
    };
    void tick();
    const timer = setInterval(tick, 2500);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [active, since]);

  return progress;
}
