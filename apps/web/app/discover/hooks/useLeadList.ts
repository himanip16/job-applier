'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../../lib/api';
import type { Lead, LeadPage } from '../types';
import { queryString, type View } from '../view';

const EMPTY_FACETS: LeadPage['facets'] = { companies: [], cities: [], tiers: [] };
const CACHE_TTL_MS = 30_000;
const CACHE_MAX = 12;
/**
 * A list request has to end, even when the server never answers. Without this
 * the fetch promise can stay pending forever and `loading` never leaves true,
 * which is exactly the "Loading opportunities…" spinner that never resolves.
 */
const REQUEST_TIMEOUT_MS = 20_000;
/**
 * The API server restarts whenever server code is saved, so a refused
 * connection is often gone a second later. Retry those; an HTTP error (bad
 * request, auth, server error) is an answer and is not retried.
 */
const NETWORK_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;

export interface LeadList {
  leads: Lead[];
  counts: Record<string, number>;
  facets: LeadPage['facets'];
  pageInfo: { total: number; pages: number; maxRescoreBatch: number };
  loading: boolean;
  /** The fetch for what is on screen failed; the empty state says so. */
  loadFailed: boolean;
  /** Drop every cached page and refetch (after a mutation). */
  load: () => Promise<void>;
  /** Refetch what is on screen, reusing a recent cached page first. */
  refresh: () => Promise<void>;
  /** Drop cached pages and abort the request in flight, without refetching. */
  invalidate: () => void;
  /** Edit the rows on screen in place, without a refetch. */
  updateRows: (updater: (rows: Lead[]) => Lead[]) => void;
}

/**
 * The lead list for one view and page: fetching, caching, aborting stale
 * responses, and the counts and facets that come back with it.
 *
 * `onFetchError` hears about failures of the fetch for the visible list;
 * mutation reloads report their own errors to their callers instead.
 */
export function useLeadList(
  view: View,
  page: number,
  options: {
    /** False until the address bar has been read into the view. */
    enabled: boolean;
    /** The server can clamp the page; hand the correction back. */
    onPage: (page: number) => void;
    onFetchError: (e: unknown) => void;
    /** A fetch landed; lets the page clear the notice that fetch failure left. */
    onFetchOk?: () => void;
  },
): LeadList {
  const { enabled, onPage, onFetchError, onFetchOk } = options;
  const [leads, setLeads] = useState<Lead[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [facets, setFacets] = useState(EMPTY_FACETS);
  const [pageInfo, setPageInfo] = useState({ total: 0, pages: 1, maxRescoreBatch: 25 });
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);

  const listCache = useRef(new Map<string, { data: LeadPage; at: number }>());
  const listRequest = useRef<AbortController | null>(null);
  const listVersion = useRef(0);
  const listKey = queryString(view, page);
  const visibleListKey = useRef(listKey);
  visibleListKey.current = listKey;
  const displayedListKey = useRef<string | null>(null);

  const onPageRef = useRef(onPage);
  onPageRef.current = onPage;
  const onFetchErrorRef = useRef(onFetchError);
  onFetchErrorRef.current = onFetchError;
  const onFetchOkRef = useRef(onFetchOk);
  onFetchOkRef.current = onFetchOk;

  const fetchList = useCallback(
    async (background = false) => {
      const key = queryString(view, page);
      // A mutation can finish after the user has switched tabs. Its old callback
      // must not fetch or replace the newly selected tab - and must not touch
      // `loading`, which belongs to the fetch the new tab started.
      if (visibleListKey.current !== key) return;
      const version = ++listVersion.current;
      listRequest.current?.abort();
      const controller = new AbortController();
      listRequest.current = controller;
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, REQUEST_TIMEOUT_MS);
      const apply = (l: LeadPage, isCached = false) => {
        const keepCurrentRows = isCached && displayedListKey.current !== key;
        if (!keepCurrentRows) displayedListKey.current = key;
        if (!keepCurrentRows) setLeads(l.leads);
        setCounts(l.counts);
        setFacets(l.facets ?? EMPTY_FACETS);
        setPageInfo({ total: l.total, pages: l.pages, maxRescoreBatch: l.maxRescoreBatch });
        setLoadFailed(false);
        onFetchOkRef.current?.();
        if (!isCached && l.page !== page) onPageRef.current(l.page);
      };
      const cached = listCache.current.get(key);
      const cacheHit = cached && Date.now() - cached.at < CACHE_TTL_MS;
      if (cacheHit) apply(cached.data, true);
      setLoading(cacheHit ? false : !background && displayedListKey.current !== key);
      try {
        for (let attempt = 1; ; attempt++) {
          try {
            const l = await api<LeadPage>(`/api/leads?${key}`, { signal: controller.signal });
            if (controller.signal.aborted || version !== listVersion.current || visibleListKey.current !== key) return;
            listCache.current.delete(key);
            listCache.current.set(key, { data: l, at: Date.now() });
            if (listCache.current.size > CACHE_MAX) listCache.current.delete(listCache.current.keys().next().value!);
            apply(l);
            return;
          } catch (error) {
            const retryable = error instanceof ApiError && error.kind === 'network';
            if (!retryable || attempt >= NETWORK_ATTEMPTS || controller.signal.aborted || timedOut) throw error;
            if (version !== listVersion.current || visibleListKey.current !== key) return;
            await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * attempt));
            // A newer view, an unmount or the timeout may have intervened;
            // a superseded request must not fetch again.
            if (version !== listVersion.current || visibleListKey.current !== key) return;
          }
        }
      } catch (error) {
        const current = version === listVersion.current && visibleListKey.current === key;
        if (timedOut && current) {
          if (displayedListKey.current !== key) setLoadFailed(true);
          throw new Error(
            `The job list took longer than ${REQUEST_TIMEOUT_MS / 1000} seconds to answer. Check that the API server is running, then try again.`,
          );
        }
        if (!controller.signal.aborted && current) {
          if (displayedListKey.current !== key) setLoadFailed(true);
          throw error;
        }
      } finally {
        clearTimeout(timeout);
        if (version === listVersion.current && visibleListKey.current === key) setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [view, page],
  );

  // Mutation reloads invalidate other cached tabs but keep the current list
  // visible. Tab navigation can reuse a recent result while revalidating it.
  const load = useCallback(async () => {
    listCache.current.clear();
    await fetchList();
  }, [fetchList]);
  const refresh = useCallback(() => fetchList(true), [fetchList]);

  const invalidate = useCallback(() => {
    listCache.current.clear();
    listRequest.current?.abort();
    listVersion.current++;
    setLoading(false);
  }, []);

  const updateRows = useCallback((updater: (rows: Lead[]) => Lead[]) => {
    setLeads((rows) => {
      const next = updater(rows);
      for (const [key, cached] of listCache.current) {
        listCache.current.set(key, {
          ...cached,
          data: { ...cached.data, leads: updater(cached.data.leads) },
        });
      }
      return next;
    });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    fetchList().catch((e) => onFetchErrorRef.current(e));
    return () => {
      listRequest.current?.abort();
    };
  }, [fetchList, enabled]);

  return { leads, counts, facets, pageInfo, loading, loadFailed, load, refresh, invalidate, updateRows };
}
