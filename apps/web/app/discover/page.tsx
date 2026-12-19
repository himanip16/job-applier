'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { countryByCode, countryFromText } from '@ja/shared/countries';
import { api, ApiError, needsProfile } from '../../lib/api';
import { describeError, friendlyError, isAbortError, isRunInterrupted } from '../../lib/errors';
import { Icon, type IconName } from '../../components/Icon';
import { ApplyPreferences, useApplyPrefs } from './components/ApplyPreferences';
import { AttentionBanner } from './components/AttentionBanner';
import { CleanupDialog } from './components/CleanupDialog';
import { ConfirmAutoApplyDialog } from './components/ConfirmAutoApplyDialog';
import { CountryDialog, WORLDWIDE, type CountryAction } from './components/CountryDialog';
import { FilterBar } from './components/FilterBar';
import { leadSkillTags } from './components/LeadCard';
import { LeadRow } from './components/LeadRow';
import { Notice, type NoticeData } from './components/Notice';
import { Pager } from './components/Pager';
import { RejectDialog } from './components/RejectDialog';
import { SearchReportPanel } from './components/SearchReportPanel';
import { SelectionBar } from './components/SelectionBar';
import { Welcome } from './components/Welcome';
import { useLeadList } from './hooks/useLeadList';
import { useSearchProgress } from './hooks/useSearchProgress';
import { BULK_APPLY_CAP, useAutoApply } from './hooks/useAutoApply';
import type { FindRun, Lead, RescoreResult, SearchReport } from './types';
import { missingSteps, useSetupStatus } from '../../lib/setup';
import { DEFAULT_VIEW, FILTER_KEYS, isDefault, pageFromQuery, queryString, viewFromQuery, type Sort, type SortDir, type View } from './view';
import styles from './discover.module.css';

/** Where the last view is kept, for the nav link's bare /discover. */
const VIEW_KEY = 'discover.view';

/** The title the list-fetch failure notice carries, so a later success can clear just it. */
const LIST_ERROR_TITLE = "Couldn't load jobs";

const TABS: { status: string; label: string; icon: IconName; className?: string }[] = [
  { status: 'NEW', label: 'For you', icon: 'sparkles' },
  { status: 'PROCESSING', label: 'In progress', icon: 'clock', className: 'inProgress' },
  { status: 'APPLIED', label: 'Applied', icon: 'send' },
  { status: 'REJECTED', label: 'Dismissed', icon: 'x', className: 'dismissed' },
];

/**
 * The table's columns. A column with a sort is a button: the first click
 * sorts by it, the next flips the direction. Text columns start A-Z, scores
 * and dates start best/newest first.
 */
const COLUMNS: { label: string; sort?: Sort; firstDir?: SortDir; className?: string }[] = [
  { label: 'Match', sort: 'score', firstDir: 'desc' },
  { label: 'Role', sort: 'title', firstDir: 'asc' },
  { label: 'Company', sort: 'company', firstDir: 'asc' },
  { label: 'Location', sort: 'location', firstDir: 'asc' },
  { label: 'Exp. · Posted', sort: 'posted', firstDir: 'desc' },
  { label: 'Actions' },
];

export default function DiscoverPage() {
  const [categories, setCategories] = useState<string[]>([]);
  const [report, setReport] = useState<SearchReport | null>(null);
  // The newest finished run, kept apart from `report` so the empty state can
  // still say what the last search did after the report panel is closed.
  const [lastReport, setLastReport] = useState<SearchReport | null>(null);
  // One slot for every page-level message: a success, a failure with a way
  // out, or a neutral note. Per-card errors stay separate (leadErrors).
  const [notice, setNotice] = useState<NoticeData | null>(null);
  // No profile yet is a first visit, not a failure: it gets a welcome.
  const [noProfile, setNoProfile] = useState(false);
  const [rejecting, setRejecting] = useState<Lead | null>(null);
  // Keyed by lead. An error from a card has to appear on that card: the shared
  // banner at the top is often a screen away from the button that was pressed.
  const [leadErrors, setLeadErrors] = useState<Record<string, string>>({});
  const lastRun = useRef<{ action: CountryAction; country: string; companyName: string; fullRefresh: boolean } | null>(null);
  const [prefs, setPrefs] = useApplyPrefs();
  // The same /api/overview poll the nav already runs: setup checklist for the
  // banner, and which actions are still missing a prerequisite.
  const setupStatus = useSetupStatus();

  // Actions that cannot work until setup is done are disabled up front, with
  // the reason on the control, rather than failing after the click. Until the
  // first overview lands there is nothing to block on, so the UI fails open.
  const blockReason = (ids: string[]) => {
    const missing = missingSteps(setupStatus.items, ids);
    return missing.length
      ? `Finish setting up first: ${missing.map((s) => s.label.toLowerCase()).join(', ')}.`
      : undefined;
  };
  const findBlock = blockReason(['search']);
  const modelBlock = blockReason(['model']);
  const applyBlock = blockReason(['apply']);

  // Which page of which slice of the queue is on screen. Kept in the address
  // bar too, so a reload or a shared link shows the same list.
  const [view, setView] = useState<View>(DEFAULT_VIEW);
  const [page, setPage] = useState(1);
  const [ready, setReady] = useState(false);

  // Typed straight into the box; `view.q` lags it by a beat so a search does
  // not fire a request per keystroke.
  const [typed, setTyped] = useState('');

  // Ticked leads, by id. A Set, and kept across pages, sorts and filters on
  // purpose: picking three here and two on the next page, then applying to all
  // five, is the point. The bar says when the current filter hides some.
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  // Where the last plain click landed, for shift-click ranges.
  const lastPickIndex = useRef<number | null>(null);
  // What the selected ids actually are, for the "M eligible" count: status
  // and whether a run is already attached. Fetched in the background; rows
  // not fetched yet count as eligible and the server has the final say.
  const [pickMeta, setPickMeta] = useState<Record<string, { status: string; applicationId: string | null }>>({});
  // The ids matching the current filter, for the "hidden by the filter" note.
  const [matchingIds, setMatchingIds] = useState<{ ids: Set<string>; total: number } | null>(null);
  const [cleaning, setCleaning] = useState(false);

  // Busy is two things, kept apart: an action name ('find', 'rescore', …)
  // that blocks the page's buttons, and the id of the one card being worked
  // on, which blocks only that card. Applying to a single job must not stop
  // a search, and vice versa.
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [busyLeadId, setBusyLeadId] = useState<string | null>(null);

  // The address bar wins; a bare /discover (the nav link) falls back to the
  // last view, so opening a job or another page and coming back keeps the
  // filters and the page you were on.
  useEffect(() => {
    let search = window.location.search;
    if (!new URLSearchParams(search).has('status')) {
      try {
        search = localStorage.getItem(VIEW_KEY) ?? search;
      } catch {}
    }
    const fromUrl = viewFromQuery(search);
    // The list should show the country the last search was pointed at, not
    // every job ever found. An explicit country parameter - even an empty
    // one, meaning "Any country" - always wins over that default.
    if (!new URLSearchParams(search).has('country')) {
      let saved = '';
      try {
        saved = window.localStorage.getItem('ja.searchCountry') ?? '';
      } catch {}
      const code = saved === WORLDWIDE ? '' : countryByCode(saved)?.code;
      if (code) fromUrl.country = code;
    }
    setView((v) => ({ ...v, ...fromUrl }));
    setTyped(fromUrl.q ?? '');
    setPage(pageFromQuery(search));
    setReady(true);
  }, []);

  useEffect(() => {
    if (!ready) return;
    const qs = queryString(view, page);
    window.history.replaceState(null, '', `${window.location.pathname}?${qs}`);
    try {
      localStorage.setItem(VIEW_KEY, `?${qs}`);
    } catch {}
  }, [view, page, ready]);

  useEffect(() => {
    if (typed === view.q) return;
    const t = setTimeout(() => change({ q: typed }), 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typed, view.q]);

  const handleFetchError = useCallback((e: unknown) => {
    if (needsProfile(e)) {
      setNoProfile(true);
    } else {
      const described = describeError(e);
      // The specific cause (signed out, can't reach the server, rate
      // limited) makes a better headline than the same "couldn't load" for
      // every failure; unknown errors keep the list-specific title.
      setNotice({ type: 'bad', title: described.title, text: described.detail, raw: described.raw, kind: 'list' });
    }
  }, []);

  const handleFetchOk = useCallback(() => {
    setNotice((n) => {
      if (!n || n.type !== 'bad') return n;
      // Clear errors that are clearly related to list loading/refreshing
      const isListError = n.kind === 'list' ||
        n.title === LIST_ERROR_TITLE ||
        n.title?.includes('refresh') ||
        n.title?.includes('could not refresh') ||
        n.title?.includes('Dismissed');
      return isListError ? null : n;
    });
  }, []);

  const {
    leads,
    counts,
    facets,
    pageInfo,
    loading,
    loadFailed,
    load,
    refresh,
    invalidate,
    updateRows,
  } = useLeadList(view, page, {
    enabled: ready,
    onPage: setPage,
    onFetchError: handleFetchError,
    onFetchOk: handleFetchOk,
  });

  // The ordered ids on screen. A ref mirrors it so the pick handlers stay
  // stable across renders and memoized rows are not invalidated.
  const pageIds = leads.map((l) => l.id);
  const pageIdsRef = useRef<string[]>([]);
  pageIdsRef.current = pageIds;
  const listRef = useRef<HTMLDivElement>(null);
  const confirmOpen = useRef(false);

  /**
   * Tick or untick a row; shift-click ticks the range since the last click,
   * in the direction the clicked row implies.
   */
  const pickLead = useCallback((id: string, shiftKey: boolean) => {
    const visible = pageIdsRef.current;
    const idx = visible.indexOf(id);
    setPicked((prev) => {
      const next = new Set(prev);
      if (shiftKey && lastPickIndex.current !== null && idx >= 0) {
        const from = Math.min(lastPickIndex.current, idx);
        const to = Math.max(lastPickIndex.current, idx);
        const select = !prev.has(id);
        for (let i = from; i <= to; i++) {
          const rowId = visible[i];
          if (!rowId) continue;
          if (select) next.add(rowId);
          else next.delete(rowId);
        }
      } else if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
    if (idx >= 0) lastPickIndex.current = idx;
  }, []);

  // Which ids match the current filter: lets the bar say how many selected
  // rows a filter change hides instead of silently dropping them.
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    api<{ ids: string[]; total: number }>(`/api/leads?${queryString(view, 1)}&idsOnly=true`)
      .then((r) => {
        if (!cancelled) setMatchingIds({ ids: new Set(r.ids), total: r.total });
      })
      .catch(() => {
        if (!cancelled) setMatchingIds(null);
      });
    return () => {
      cancelled = true;
    };
  }, [view, ready]);

  // Status of the selected ids, debounced: a shift-click range is one fetch
  // for the lot, not one per row.
  useEffect(() => {
    const ids = [...picked];
    if (!ids.length) {
      setPickMeta({});
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      void (async () => {
        const meta: Record<string, { status: string; applicationId: string | null }> = {};
        try {
          for (let i = 0; i < ids.length; i += 200) {
            const chunk = ids.slice(i, i + 200);
            const r = await api<{ leads: { id: string; status: string; applicationId: string | null }[] }>(
              '/api/leads/by-ids',
              { method: 'POST', body: JSON.stringify({ ids: chunk }) },
            );
            for (const l of r.leads) meta[l.id] = { status: l.status, applicationId: l.applicationId };
          }
        } catch {
          return; // the count stays approximate; the server is the final check
        }
        if (!cancelled) setPickMeta(meta);
      })();
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [picked]);

  // Esc clears the selection; Cmd/Ctrl+A ticks this page, but only while the
  // list has focus - in the search box it still means "select this text".
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        target instanceof HTMLInputElement
          ? !['checkbox', 'radio', 'button', 'submit'].includes(target.type)
          : target?.tagName === 'TEXTAREA' || target?.tagName === 'SELECT' || !!target?.isContentEditable;
      if (e.key === 'Escape') {
        if (typing || confirmOpen.current) return;
        setPicked(new Set());
        lastPickIndex.current = null;
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a' && !typing && listRef.current?.contains(document.activeElement)) {
        e.preventDefault();
        const page = pageIdsRef.current;
        setPicked((prev) => new Set([...prev, ...page]));
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // Refs to track search start time for the progress poll
  const searchSince = useRef(0);
  // AbortController for cancelling any in-progress watchFindRun
  const findAbortController = useRef<AbortController | null>(null);

  // While a find or company search runs, poll its progress and pull in new
  // jobs as they land.
  const progress = useSearchProgress(
    busyAction === 'find' ? 'find' : busyAction === 'company' ? 'company' : null,
    searchSince,
    refresh,
  );

  // Auto-apply to selected jobs
  const autoApply = useAutoApply({
    prefs,
    applyBlock,
    view,
    setNotice,
    setLeadErrors,
    setPicked,
    reload: load,
    setBusyAction,
  });
  // The keyboard handler skips Escape while the confirm dialog owns it.
  confirmOpen.current = autoApply.confirmAuto !== null;

  // Ref for the More menu to close it on item click
  const menuRef = useRef<HTMLDetailsElement>(null);

  // The menu closes on outside click and Escape, like every other popover.
  useEffect(() => {
    const close = () => menuRef.current?.removeAttribute('open');
    const onDown = (e: PointerEvent) => {
      if (menuRef.current?.hasAttribute('open') && !menuRef.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  /** Any change to what is being shown starts again at page one. */
  function change(patch: Partial<View>) {
    if (patch.q !== undefined) setTyped(patch.q);
    setView((v) => ({ ...v, ...patch }));
    setPage(1);
    // The selection is deliberately kept: it is a set of lead ids, not of
    // rows, and the bar reports how many the new filter hides.
  }

  /** A column header: sort by it, or flip the arrow when it already is. */
  function toggleSort(sort: Sort, firstDir: SortDir) {
    if (view.sort === sort) change({ dir: view.dir === 'asc' ? 'desc' : 'asc' });
    else change({ sort, dir: firstDir });
  }

  // Clear lead errors when switching tabs (status changes)
  useEffect(() => {
    setLeadErrors({});
  }, [view.status]);

  useEffect(() => {
    api<{ rejectCategories: string[] }>('/api/sources')
      .then((d) => setCategories(d.rejectCategories))
      .catch(() => {});
  }, []);

  // ---- country-scoped actions ------------------------------------------------
  //
  // Everything that reads or prunes jobs works in one country (or worldwide),
  // asked for each time and remembered.
  const [asking, setAsking] = useState<CountryAction | null>(null);
  const [country, setCountry] = useState('');
  const [companyName, setCompanyName] = useState('');
  // Which way "Find new jobs" opens: every company, or the one company last asked for.
  const [findScope, setFindScope] = useState<'find' | 'company'>('find');
  const [fullRefresh, setFullRefresh] = useState(false);
  const [profileCountry, setProfileCountry] = useState<string | null>(null);

  // One profile read feeds both the saved-search country default and the
  // "outside your country" warning in the auto-apply dialog.
  useEffect(() => {
    let saved = '';
    try { saved = window.localStorage.getItem('ja.searchCountry') ?? ''; } catch { /* default below */ }
    const hasSaved = saved === WORLDWIDE || !!countryByCode(saved);
    api<{ profile: { country: string | null } | null }>('/api/profile')
      .then((d) => {
        setProfileCountry(d.profile?.country ?? null);
        if (!hasSaved) setCountry(countryFromText(d.profile?.country)?.code ?? 'IN');
      })
      .catch(() => {
        if (!hasSaved) setCountry('IN');
      });
    if (hasSaved) setCountry(saved);
  }, []);

  // Derive the country code from the profile country text for comparisons
  const profileCountryCode = useMemo(() => countryFromText(profileCountry)?.code, [profileCountry]);

  async function run(
    action: CountryAction,
    snapshot?: { country: string; companyName: string; fullRefresh: boolean },
  ) {
    if ((action === 'find' || action === 'company' || action === 'crawl') && findBlock) {
      setNotice({ type: 'bad', text: findBlock });
      return;
    }
    setAsking(null);
    setFullRefresh(false);
    const c = snapshot?.country ?? country;
    const comp = snapshot?.companyName ?? companyName;
    const refreshAll = snapshot?.fullRefresh ?? fullRefresh;
    lastRun.current = { action, country: c, companyName: comp, fullRefresh: refreshAll };
    try { window.localStorage.setItem('ja.searchCountry', c); } catch { /* still used */ }
    const worldwide = c === WORLDWIDE;
    const name = worldwide ? 'worldwide' : countryByCode(c)?.name ?? c;
    // No country: the server searches everywhere and keeps jobs open to India.
    const target = worldwide ? undefined : c;
    searchSince.current = Date.now() - 5000;
    setBusyAction(action);
    setNotice(null);
    if (action === 'find' || action === 'company') setReport(null);
    // Cancel any previous watchFindRun before starting a new one
    findAbortController.current?.abort();
    findAbortController.current = new AbortController();
    const abortController = findAbortController.current;
    try {
      if (action === 'company') {
        const r = await api<{ report: SearchReport; company: { company: string; source: string; via: string } }>(
          '/api/discovery/company',
          { method: 'POST', body: JSON.stringify({ company: comp.trim(), country: target }) },
        );
        setReport(r.report);
        const board = r.report.boards[0];
        const found = board?.error
          ? `Found ${r.company.company} (${r.company.source}) but could not read its openings: ${board.error}`
          : `Read ${board?.openings ?? 0} opening${board?.openings === 1 ? '' : 's'} at ${r.company.company} (${r.company.source}): ` +
            `${r.report.jobsSeen} relevant to your roles${worldwide ? '' : ` in ${name}`}, ${r.report.newLeads} new. Showing every job from ${r.company.company} below.`;
        setNotice({ type: 'good', text: found });
        // Everything at that company, including ones already found, saved or applied to.
        change({ company: r.company.company, status: 'ALL' });
        return;
      }
      if (action === 'find') {
        // A run cut off by a restart resumes where it stopped; anything else
        // starts fresh.
        const { run: latest } = await api<{ run: FindRun | null }>('/api/discovery/find/status');
        const resume = latest?.status === 'interrupted';
        const { run } = await api<{ run: FindRun }>('/api/discovery/find', {
          method: 'POST',
          body: JSON.stringify({ country: target, mode: refreshAll ? 'full' : 'incremental', resume }),
        });
        const finished = await watchFindRun(run.id, abortController.signal);
        setReport(finished);
        setLastReport(finished);
      } else if (action === 'crawl') {
        const { report: r } = await api<{ report: Record<string, number> & { errors: { company: string }[] } }>(
          '/api/discovery/crawl',
          { method: 'POST', body: JSON.stringify({ country: target }) },
        );
        setNotice({
          type: 'good',
          text:
            `Searched ${r.companiesCrawled} watch-list companies${worldwide ? '' : ` for ${name}`}: ` +
            `${r.newLeads} new job${r.newLeads === 1 ? '' : 's'}.`,
          details:
            `Skipped ${r.skippedOtherCountry ?? 0} ${worldwide ? 'not open to India' : `outside ${name}`} and ` +
            `${r.skippedTooOld ?? 0} older than 3 months.` +
            (r.errors.length ? ` ${r.errors.length} board(s) failed.` : ''),
        });
      } else {
        const { report: r } = await api<{
          report: { checked: number; removed: number; removedBy: Record<string, number>; unreachable: string[]; unknown?: number; maxPerCompany?: number };
        }>('/api/discovery/recheck-leads', { method: 'POST', body: JSON.stringify({ country: target }) });
        const b = r.removedBy;
        const unknown = r.unknown ?? 0;
        setNotice({
          type: 'good',
          text:
            r.removed === 0
              ? `Checked ${r.checked} jobs — none were closed, too old, off-target ${worldwide ? 'or not open to India' : `for ${name}`} or over the per-company limit.`
              : `Checked ${r.checked} jobs and removed ${r.removed}.`,
          details:
            (r.removed > 0
              ? `${b.wrongDomain} not engineering roles, ` +
                `${b.otherCountry} ${worldwide ? 'not open to India' : `outside ${name}`}, ` +
                `${b.closed} closed, ${b.tooOld} older than 3 months, ${b.tooSenior} too senior` +
                (b.tooJunior ? `, ${b.tooJunior} internship or new-grad` : '') +
                (b.overCap ? `, ${b.overCap} beyond the best ${r.maxPerCompany ?? 3} per company` : '') +
                '.'
              : '') +
            (unknown ? ` ${unknown} posting page${unknown === 1 ? '' : 's'} gave no clear answer, so ${unknown === 1 ? 'it was' : 'they were'} kept.` : ''),
        });
      }
      // The list should show what was just searched: point its country filter
      // at the same place. change() refetches on its own; when the filter is
      // already there, a plain reload is enough.
      const listCountry = worldwide ? '' : c;
      if (view.country !== listCountry) {
        change({ country: listCountry });
      } else {
        // A refresh that fails after the action itself succeeded is not the
        // action failing - say so instead of reporting the whole thing as lost.
        await load().catch((e) => {
          console.error('[discover] could not refresh the list after the action', e);
          const described = describeError(e);
          setNotice({ type: 'bad', title: 'Finished, but the list could not refresh', text: described.detail, raw: described.raw });
        });
      }
    } catch (e) {
      // If aborted, return quietly without showing an error
      if (abortController.signal.aborted || isAbortError(e)) return;
      // An interrupted run is expected (the server restarted) and the notice
      // below already offers the retry that resumes it. Logging it as a
      // console error would raise Next's dev overlay over that notice.
      if (!isRunInterrupted(e)) console.error(`[discover] "${action}" failed`, e);
      const described = describeError(e);
      setNotice({
        type: 'bad',
        title:
          action === 'find'
            ? "Couldn't refresh new jobs."
            : action === 'company'
              ? "Couldn't read that company's jobs."
              : action === 'crawl'
                ? "Couldn't search your watch list."
                : "Couldn't clean up old jobs.",
        text: `${described.detail} Showing results from your last update.`,
        raw: described.raw,
        onRetry: retryLastRun,
      });
    } finally {
      if (!abortController.signal.aborted) setBusyAction(null);
    }
  }

  /**
   * Poll a persisted find run until it finishes. The run lives on the server,
   * so this keeps working across reloads; a restart shows up as 'interrupted'.
   */
  async function watchFindRun(runId: string, signal?: AbortSignal): Promise<SearchReport> {
    for (;;) {
      if (signal?.aborted) throw new Error('Cancelled');
      await new Promise((resolve) => setTimeout(resolve, 2500));
      if (signal?.aborted) throw new Error('Cancelled');
      const { run } = await api<{ run: FindRun | null }>('/api/discovery/find/status');
      if (!run || run.id !== runId) throw new Error('The search was superseded by a newer run.');
      if (run.status === 'done' && run.report) return run.report;
      if (run.status === 'failed') {
        // Carry the server's code so friendlyError can explain it; the message
        // is already the short, safe one, never raw driver text.
        const failure = new Error(run.error ?? 'The search failed.') as Error & { code?: string };
        failure.code = run.errorCode ?? undefined;
        throw failure;
      }
      if (run.status === 'interrupted') {
        // Coded like a failed run, so callers can tell this expected,
        // resumable stop from a real failure (see describeError).
        const interrupted = new Error('The server restarted in the middle of the search. Retry to pick up where it stopped.') as Error & { code?: string };
        interrupted.code = 'RUN_INTERRUPTED';
        throw interrupted;
      }
    }
  }

  /** Reattach to a find run still going after a reload or navigation. */
  useEffect(() => {
    if (!ready) return;
    findAbortController.current = new AbortController();
    const abortController = findAbortController.current;
    void api<{ run: FindRun | null }>('/api/discovery/find/status')
      .then(async ({ run: activeRun }) => {
        if (activeRun?.report) setLastReport(activeRun.report);
        if (abortController.signal.aborted || activeRun?.status !== 'running') return;
        setBusyAction('find');
        setReport(null);
        try {
          const finished = await watchFindRun(activeRun.id, abortController.signal);
          setReport(finished);
          setLastReport(finished);
          await load().catch(() => {});
        } catch (e) {
          if (!abortController.signal.aborted) {
            const described = describeError(e);
            const interrupted = isRunInterrupted(e);
            setNotice({
              type: 'bad',
              title: "Couldn't refresh new jobs.",
              text: interrupted || (e instanceof ApiError && e.kind === 'network')
                ? described.detail
                : 'Showing results from your last update.',
              raw: described.raw,
              // After a reload there is no lastRun to retry with, so restart
              // the search from the persisted run's own options. run() picks
              // up the interrupted run server-side and records lastRun afresh.
              onRetry: interrupted
                ? () => void run('find', {
                    country: activeRun.params?.country ?? WORLDWIDE,
                    companyName: '',
                    fullRefresh: activeRun.params?.mode === 'full',
                  })
                : undefined,
            });
          }
        } finally {
          if (!abortController.signal.aborted) setBusyAction(null);
        }
      })
      .catch(() => {});
    return () => {
      abortController.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  /** Abort any in-progress watchFindRun on unmount. */
  useEffect(() => {
    return () => {
      findAbortController.current?.abort();
    };
  }, []);

  /** Re-run the last action with the exact settings it was started with. */
  function retryLastRun() {
    const last = lastRun.current;
    if (last) void run(last.action, last);
  }

  /** The header checkbox: tick every row on this page, or untick them. */
  function toggleAllPicks() {
    const page = pageIdsRef.current;
    setPicked((prev) => {
      const next = new Set(prev);
      const all = page.length > 0 && page.every((id) => prev.has(id));
      for (const id of page) {
        if (all) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }

  function clearPicks() {
    setPicked(new Set());
    lastPickIndex.current = null;
  }

  /**
   * "Select all 439 matching": fetch the ids behind the filter rather than
   * paging through full rows. The server caps the reply at the bulk-apply
   * limit, so with more matches the bar says only the first N can go.
   */
  async function selectAllMatching() {
    setBusyAction('select-all');
    try {
      const r = await api<{ ids: string[]; total: number }>(`/api/leads?${queryString(view, 1)}&idsOnly=true`);
      setPicked((prev) => new Set([...prev, ...r.ids]));
      if (r.total > r.ids.length) {
        setNotice({
          type: 'info',
          text: `Selected the first ${r.ids.length} of ${r.total} matching jobs - one bulk apply queues at most ${BULK_APPLY_CAP}.`,
        });
      }
    } catch (e) {
      const { detail: text, raw } = describeError(e);
      setNotice({ type: 'bad', text, raw });
    } finally {
      setBusyAction(null);
    }
  }

  /** Drop the selected ids the current filter hides, keeping the rest. */
  function clearHiddenPicks() {
    if (!matchingIds) return;
    setPicked((prev) => new Set([...prev].filter((id) => matchingIds.ids.has(id))));
  }

  // ---- per-job actions ---------------------------------------------------------
  const decide = useCallback(async (lead: Lead, action: 'apply' | 'shortlist' | 'applied') => {
    setBusyLeadId(lead.id);
    setLeadErrors(({ [lead.id]: _, ...rest }) => rest);
    // Open the tab now, inside the click, so the popup blocker allows it;
    // it is pointed at the application once the server has made one.
    const tab = action === 'apply' ? window.open('about:blank', '_blank') : null;
    let applied = false;
    try {
      if (action === 'apply') {
        const r = await api<{ applicationId: string }>(`/api/leads/${lead.id}/apply`, {
          method: 'POST',
          body: JSON.stringify({ writeCoverLetter: prefs.writeCoverLetter, autoTailorResume: prefs.tailorResume }),
        });
        applied = true;
        const href = `/applications/${r.applicationId}`;
        if (tab) tab.location.href = href;
        else window.open(href, '_blank');
        await load().catch(() => {}); // A failed refresh is not a failed apply
        return;
      }
      await api(`/api/leads/${lead.id}/${action === 'applied' ? 'applied' : 'shortlist'}`, { method: 'POST' });
      if (action === 'applied') setNotice({ type: 'good', text: `Marked "${lead.title}" as applied. It is in the tracker now, and out of the queue.` });
      await load();
    } catch (e) {
      if (!applied) tab?.close();
      setLeadErrors((prev) => ({ ...prev, [lead.id]: friendlyError(e) }));
    } finally {
      setBusyLeadId(null);
    }
  }, [prefs.writeCoverLetter, prefs.tailorResume, load]);

  // Stable per-row callbacks: with LeadRow memoized, ticking a box re-renders
  // that row (its `picked` changed) and nothing else.
  const applyLead = useCallback((lead: Lead) => { void decide(lead, 'apply'); }, [decide]);
  const shortlistLead = useCallback((lead: Lead) => { void decide(lead, 'shortlist'); }, [decide]);
  const markApplied = useCallback((lead: Lead) => { void decide(lead, 'applied'); }, [decide]);
  const rejectLead = useCallback((lead: Lead) => setRejecting(lead), []);

  /** Read the ticked postings properly - exactly those, not the whole queue. */
  async function rescorePicked() {
    if (modelBlock) {
      setNotice({ type: 'bad', text: modelBlock });
      return;
    }
    const pickedList = [...picked];
    const batch = pickedList.slice(0, pageInfo.maxRescoreBatch);
    if (!batch.length) return;
    setBusyAction('rescore');
    setNotice(null);
    setLeadErrors({});
    try {
      const r = await api<{ results: RescoreResult[]; rescored: number }>('/api/leads/rescore', {
        method: 'POST',
        body: JSON.stringify({ ids: batch }),
      });
      const failed = r.results.filter((x) => !x.ok);
      setLeadErrors(Object.fromEntries(failed.map((x) => [x.id, x.error ?? 'Could not read it.'])));
      const rest = pickedList.slice(batch.length);
      setPicked(new Set([...failed.map((x) => x.id), ...rest]));
      const restMsg = rest.length > 0 ? ` ${rest.length} more still ticked.` : '';
      setNotice({
        type: 'good',
        text:
          `Read ${r.rescored} posting${r.rescored === 1 ? '' : 's'} in full and re-scored ${r.rescored === 1 ? 'it' : 'them'}.` +
          (failed.length ? ` ${failed.length} could not be read — see the rows below.` : '') +
          restMsg,
      });
      await load();
    } catch (e) {
      const { detail: text, raw } = describeError(e);
      setNotice({ type: 'bad', text, raw });
    } finally {
      setBusyAction(null);
    }
  }

  /** Read the top of the For you queue in full, in batches rather than one model call per job. */
  async function rescoreAll() {
    if (modelBlock) {
      setNotice({ type: 'bad', text: modelBlock });
      return;
    }
    setBusyAction('rescore-all');
    setNotice(null);
    setLeadErrors({});
    try {
      const r = await api<{ message: string }>('/api/leads/rescore-all', {
        method: 'POST',
        body: JSON.stringify({ status: 'NEW', limit: 50 }),
      });
      setNotice({ type: 'good', text: r.message });
      await load();
    } catch (e) {
      const { detail: text, raw } = describeError(e);
      setNotice({ type: 'bad', text, raw });
    } finally {
      setBusyAction(null);
    }
  }

  const allPicked = pageIds.length > 0 && pageIds.every((id) => picked.has(id));
  // Ticks survive page and filter changes on purpose; the bar needs to say
  // how many are on this page versus kept for later.
  const pickedHere = pageIds.filter((id) => picked.has(id)).length;
  const filtered = FILTER_KEYS.some((k) => !isDefault(view, k));
  // Eligibility, as far as the list knows: a selected lead can be queued when
  // it is undecided and has no run attached. Rows whose status is not fetched
  // yet count as eligible (the count shows a "~") and the server checks the
  // rest - support for the board, country, salary and so on.
  const pickEntries = [...picked];
  const eligibilityExact = pickEntries.every((id) => pickMeta[id]);
  const eligibleCount = pickEntries.reduce((n, id) => {
    const m = pickMeta[id];
    if (!m) return n + 1;
    return n + ((m.status === 'NEW' || m.status === 'SHORTLISTED') && !m.applicationId ? 1 : 0);
  }, 0);
  // Selected ids the current filter hides. Exact unless the ids reply was
  // itself capped by the bulk-apply limit.
  const hiddenPicked = matchingIds ? pickEntries.filter((id) => !matchingIds.ids.has(id)).length : 0;
  const hiddenExact = !!matchingIds && matchingIds.ids.size >= matchingIds.total;
  // Every id the filter has (up to the cap) is already selected: the
  // "select all matching" prompt has nothing left to offer.
  const allMatchingSelected =
    !!matchingIds && matchingIds.ids.size > 0 && [...matchingIds.ids].every((id) => picked.has(id));
  // A skill chip that shows on most of the cards on screen ("full stack" on a
  // page of full-stack jobs) differentiates nothing, so the cards hide it.
  const commonTags = useMemo(() => {
    const shown = leads.filter((l) => !l.deepScored);
    const counts = new Map<string, number>();
    for (const l of shown) {
      for (const t of leadSkillTags(l)) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    const cutoff = Math.max(2, Math.ceil(shown.length * 0.6));
    return new Set([...counts].filter(([, n]) => n >= cutoff).map(([t]) => t));
  }, [leads]);

  // What the last search did, for the empty state: "0 jobs" alone reads as a
  // broken page when the run actually read hundreds of openings and dropped
  // them. Built from the persisted run, so it survives a reload.
  const lastRunLine = (() => {
    if (!lastReport) return null;
    const fetched = lastReport.jobsFetched ?? lastReport.boards.reduce((sum, b) => sum + b.openings, 0);
    const skippedRecent = lastReport.recentlyCrawled?.length ?? 0;
    if (lastReport.boards.length === 0 && skippedRecent > 0) {
      return `Last search skipped ${skippedRecent} compan${skippedRecent === 1 ? 'y' : 'ies'} because ${skippedRecent === 1 ? 'it was' : 'they were'} read recently. Try a full refresh from the country dialog.`;
    }
    const top = lastReport.rejectionsByRule?.[0];
    const head = lastReport.status === 'suspect'
      ? `Last search read ${fetched} openings and kept none - the filters may be too narrow`
      : `Last search read ${lastReport.boards.length} compan${lastReport.boards.length === 1 ? 'y' : 'ies'}, ${fetched} openings, and kept ${lastReport.newLeads}`;
    return `${head}${top ? `; the biggest filter was ${top.rule} (${top.count}).` : '.'}`;
  })();

  if (noProfile) return <Welcome />;

  return (
    <div className="discover-page page">
      <div className="discover-heading">
        <div className={styles.header}>
          <h1>Find work</h1>
          <div className={styles.headerActions}>
          <button
            type="button"
            className={styles.cta}
            disabled={busyAction !== null || !!findBlock}
            onClick={() => setAsking(findScope)}
            title={
              findBlock ??
              'Search every top-paying company in a country, or just one company you name.'
            }
          >
            {busyAction === 'company'
              ? `Searching ${companyName.trim()}…`
              : busyAction === 'find'
                ? progress?.phase === 'reading'
                  ? `Searching… ${progress.companiesDone}/${progress.companiesTotal}`
                  : progress?.phase === 'scoring'
                    ? 'Ranking…'
                    : 'Searching…'
                : 'Find new jobs'}
          </button>
          <details ref={menuRef} className={styles.menu}>
            <summary>More <Icon name="chevron" size={14} /></summary>
            <div
              className={styles.menuBody}
              onClick={(e) => {
                if ((e.target as HTMLElement).closest('button, a')) {
                  menuRef.current?.removeAttribute('open');
                }
              }}
            >
                <div className={styles.menuGroup}>Find</div>
                <button type="button" disabled={busyAction !== null || !!findBlock} onClick={() => setAsking('crawl')} title={findBlock ?? 'Re-read every company on your watch list for new jobs'}>
                  <Icon name="refresh" className={busyAction === 'crawl' ? 'spin' : undefined} />
                  <span>Search my watch list<span className={styles.menuHint}>Re-read every company on your watch list for new jobs</span></span>
                </button>
                <Link href="/watchlist" className={styles.menuLink}>
                  <Icon name="list" />
                  <span>Edit watch list<span className={styles.menuHint}>See, add or remove the companies it checks</span></span>
                </Link>
                <div className={styles.menuGroup}>Improve</div>
                <button type="button" disabled={busyAction !== null || !!modelBlock} onClick={rescoreAll} title={modelBlock ?? 'Read the top 50 in For you in full and re-rank them'}>
                  <Icon name="sparkles" className={busyAction === 'rescore-all' ? 'spin' : undefined} />
                  <span>{busyAction === 'rescore-all' ? 'Rescoring…' : 'Rescore all new jobs'}<span className={styles.menuHint}>Read the top 50 in For you in full and re-rank them</span></span>
                </button>
                <details className={styles.menuSub}>
                  <summary>
                    <Icon name="archive" size={16} />
                    <span>Clean up</span>
                    <Icon name="chevron" size={12} className={styles.menuSubCaret} />
                  </summary>
                  <div className={styles.menuSubBody}>
                    <button type="button" disabled={busyAction !== null} onClick={() => setAsking('recheck')} title="Re-check every job in For you: remove the ones no longer available, too old, too senior or junior, or in the wrong country, and keep only the best few per company. Never adds jobs.">
                      <Icon name="checkCircle" className={busyAction === 'recheck' ? 'spin' : undefined} />
                      <span>{busyAction === 'recheck' ? 'Cleaning up…' : 'Remove closed or off-target jobs'}<span className={styles.menuHint}>Drop jobs that closed, aged out, or are not for you</span></span>
                    </button>
                    <button type="button" disabled={busyAction !== null} onClick={() => setCleaning(true)}>
                      <Icon name="archive" />
                      <span>Delete old low-scoring jobs<span className={styles.menuHint}>Delete jobs older and lower-scoring than you choose, after a preview</span></span>
                    </button>
                  </div>
                </details>
              </div>
            </details>
          </div>
        </div>

        <div className={styles.statusMessages}>
          {busyAction === 'company' && (
            <div className={`notice ${styles.marginTop09}`} role="status" aria-live="polite">
              {!progress
                ? `Finding where ${companyName.trim()} posts its jobs…`
                : progress.phase === 'reading'
                  ? `Reading ${companyName.trim()}'s openings…`
                  : `${progress.newLeads} new job${progress.newLeads === 1 ? '' : 's'} added · ranking the best matches`}
            </div>
          )}
          {notice && <Notice notice={notice} className={styles.marginTop09} onDismiss={() => setNotice(null)} />}
          {report && <SearchReportPanel report={report} onClose={() => setReport(null)} />}
        </div>
      </div>

      <AttentionBanner setup={setupStatus} />

      <div className={styles.tabs}>
        {TABS.filter((t) => t.status === 'NEW' || t.status === view.status || (counts[t.status] ?? 0) > 0)
          .map((t) => (
          <button
            type="button"
            key={t.status}
            className={`${t.className ? styles[t.className] : ''}`}
            aria-pressed={view.status === t.status}
            onClick={() => change({ status: t.status })}
          >
            {t.label}
            {counts[t.status] !== undefined && <span className={styles.tabN}> {counts[t.status]}</span>}
          </button>
        ))}
      </div>

      <div>
        <FilterBar view={view} typed={typed} facets={facets} total={pageInfo.total} tabTotal={counts[view.status] ?? pageInfo.total} onTyped={setTyped} onChange={change} />

        <SelectionBar
          pickedCount={picked.size}
          eligibleCount={eligibleCount}
          eligibilityExact={eligibilityExact}
          max={pageInfo.maxRescoreBatch}
          cap={BULK_APPLY_CAP}
          busy={busyAction === 'rescore'}
          onClear={clearPicks}
          onRescore={rescorePicked}
          rescoreDisabledReason={modelBlock}
          applying={autoApply.applying}
          onAutoApply={() => autoApply.askPicked([...picked])}
          autoApplyDisabledReason={applyBlock}
          applyPreferences={<ApplyPreferences prefs={prefs} onChange={setPrefs} />}
          matchingTotal={pageInfo.total}
          allPicked={allPicked}
          allMatchingSelected={allMatchingSelected}
          pageCount={leads.length}
          onSelectAllMatching={selectAllMatching}
          selectingAll={busyAction === 'select-all'}
          hiddenCount={hiddenPicked}
          hiddenExact={hiddenExact}
          onClearHidden={hiddenExact ? clearHiddenPicks : undefined}
        />

      {loading ? (
          <div className="discover-empty" role="status"><span className="spinner" /> Loading opportunities…</div>
        ) : leads.length === 0 ? (
          <div className="discover-empty" role="status">
            <span className="discover-empty-icon" aria-hidden="true">⌕</span>
            <h2>{loadFailed ? 'Jobs couldn’t load' : filtered ? 'Nothing matches these filters' : 'Make room for your next move'}</h2>
            <p className="muted small">
              {loadFailed
                ? 'Your job list is unavailable. Try again in a moment.'
                : filtered
                  ? 'Remove a filter above to see more.'
                  : view.status === 'PROCESSING'
                    ? 'Jobs you hit Apply on wait here until they are submitted.'
                    : 'No jobs here yet. Use Find new jobs to get started.'}
            </p>
            {!loadFailed && !filtered && view.status === 'NEW' && lastRunLine && (
              <p className="muted small">{lastRunLine}</p>
            )}
            {loadFailed ? (
              <button type="button" onClick={() => {
                setNotice(null);
                void load().catch((e) => {
                  const { detail: text, raw } = describeError(e);
                  setNotice({ type: 'bad', text, raw });
                });
              }}>Try again</button>
            ) : (
              filtered && <button type="button" onClick={() => change(Object.fromEntries(FILTER_KEYS.map((k) => [k, DEFAULT_VIEW[k]])))}>Clear all filters</button>
            )}
          </div>
        ) : (
          <div className={styles.panel} ref={listRef} tabIndex={-1}>
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col" className={styles.pickCol}>
                      <input
                        type="checkbox"
                        aria-label="Select this page"
                        checked={allPicked}
                        disabled={!leads.length}
                        ref={(el) => {
                          if (el) el.indeterminate = !allPicked && pickedHere > 0;
                        }}
                        onChange={toggleAllPicks}
                      />
                    </th>
                    {COLUMNS.map((col) => {
                      const active = col.sort !== undefined && view.sort === col.sort;
                      const ascending = active && view.dir === 'asc';
                      return (
                        <th
                          key={col.label}
                          scope="col"
                          aria-sort={active ? (ascending ? 'ascending' : 'descending') : undefined}
                        >
                          {col.sort ? (
                            <button
                              type="button"
                              className={`${styles.sortHeader}${active ? ` ${styles.sortHeaderOn}` : ''}`}
                              onClick={() => toggleSort(col.sort!, col.firstDir ?? 'desc')}
                              title={active ? 'Sorted - click to reverse' : `Sort by ${col.label.toLowerCase()}`}
                            >
                              {col.label}
                              <Icon
                                name="arrowUp"
                                size={12}
                                className={`${styles.sortArrow}${active && !ascending ? ` ${styles.sortArrowDesc}` : ''}`}
                              />
                            </button>
                          ) : (
                            <span className={styles.srOnly}>{col.label}</span>
                          )}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {leads.map((lead) => (
                    <LeadRow
                      key={lead.id}
                      lead={lead}
                      busy={busyLeadId === lead.id}
                      error={leadErrors[lead.id]}
                      picked={picked.has(lead.id)}
                      onPick={pickLead}
                      onApply={applyLead}
                      onShortlist={shortlistLead}
                      onApplied={markApplied}
                      onReject={rejectLead}
                      commonTags={commonTags}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        <Pager
          page={page}
          pages={pageInfo.pages}
          total={pageInfo.total}
          limit={view.limit}
          onPage={setPage}
          onLimit={(limit) => change({ limit })}
        />
      </div>

      {cleaning && (
        <CleanupDialog
          onClose={() => setCleaning(false)}
          onDone={async (message) => {
            setCleaning(false);
            setNotice({ type: 'good', text: message });
            await load().catch((e) => {
              const { detail: text, raw } = describeError(e);
              setNotice({ type: 'bad', title: 'Cleanup finished, but the list could not refresh', text, raw });
            });
          }}
        />
      )}
      {asking && (
        <CountryDialog
          value={country}
          action={asking}
          onChange={setCountry}
          company={companyName}
          onCompanyChange={setCompanyName}
          onActionChange={(a) => { setAsking(a); if (a === 'find' || a === 'company') setFindScope(a); }}
          fullRefresh={fullRefresh}
          onFullRefreshChange={setFullRefresh}
          onCancel={() => setAsking(null)}
          onConfirm={() => run(asking)}
        />
      )}

      {rejecting && (
        <RejectDialog
          lead={rejecting}
          categories={categories}
          onClose={() => setRejecting(null)}
          onDone={(msg) => {
            const rejectedId = rejecting.id;
            invalidate();
            setRejecting(null);
            setNotice({ type: 'good', text: msg });
            setPicked((ids) => {
              const next = new Set(ids);
              next.delete(rejectedId);
              return next;
            });
            updateRows((rows) => view.status === 'ALL' || view.status === 'REJECTED'
              ? rows.map((row) => (row.id === rejectedId ? { ...row, status: 'REJECTED' } : row))
              : rows.filter((row) => row.id !== rejectedId));
            void refresh().catch((e) => {
              const { detail: text, raw } = describeError(e);
              setNotice({ type: 'bad', title: 'Dismissed the job, but could not refresh the list', text, raw });
            });
          }}
        />
      )}
      {autoApply.confirmAuto && (
        <ConfirmAutoApplyDialog
          confirm={autoApply.confirmAuto}
          profileCode={profileCountryCode ?? undefined}
          onConfirm={autoApply.confirm}
          onCancel={autoApply.cancel}
        />
      )}
    </div>
  );
}
