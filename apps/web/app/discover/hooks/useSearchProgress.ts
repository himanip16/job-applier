'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '../../../lib/api';
import type { FindRun, SearchProgress } from '../types';

/**
 * While a search runs, ask how far it has got every 2.5 s and pull in new
 * jobs as they land, rather than showing nothing until every company has
 * been read.
 *
 * `kind` is the search on screen: a full find reports through its persisted
 * run so progress survives a reload, while a single-company read still uses
 * the in-memory endpoint. `since` is the timestamp the current run started
 * at, so an older run's progress is ignored.
 */
export function useSearchProgress(
  kind: 'find' | 'company' | null,
  since: { current: number },
  refresh: () => Promise<void>,
): SearchProgress | null {
  const [progress, setProgress] = useState<SearchProgress | null>(null);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (!kind) {
      setProgress(null);
      return;
    }
    let shown = 0;
    let stopped = false;
    const tick = async () => {
      try {
        const p =
          kind === 'find'
            ? ((await api<{ run: FindRun | null }>('/api/discovery/find/status')).run?.progress ?? null)
            : (await api<{ progress: SearchProgress | null }>('/api/discovery/progress')).progress;
        // Progress without a startedAt is a resumed run's saved boards, not a
        // live snapshot; it is ignored until the run starts writing again.
        if (stopped || !p?.startedAt || new Date(p.startedAt).getTime() < since.current) return;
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
  }, [kind, since]);

  return progress;
}
