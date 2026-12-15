'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { countryByCode, countryFromText } from '@ja/shared/countries';
import { api, ApiError, needsProfile } from '../../lib/api';
import { Icon, type IconName } from '../../components/Icon';
import { ErrorNotice } from '../../components/ErrorNotice';
import { ApplyPreferences, useApplyPrefs } from './components/ApplyPreferences';
import { AttentionBanner } from './components/AttentionBanner';
import { CleanupDialog } from './components/CleanupDialog';
import { CountryDialog, WORLDWIDE, type CountryAction } from './components/CountryDialog';
import { FilterBar } from './components/FilterBar';
import { LeadCard, leadSkillTags } from './components/LeadCard';
import { Pager } from './components/Pager';
import { RejectDialog } from './components/RejectDialog';
import { SearchReportPanel } from './components/SearchReportPanel';
import { SelectionBar } from './components/SelectionBar';
import type { FindRun, Lead, LeadPage, RescoreResult, SearchReport } from './types';
import { missingSteps, useSetupStatus } from '../../lib/setup';
import { DEFAULT_VIEW, FILTER_KEYS, isDefault, pageFromQuery, queryString, viewFromQuery, type View } from './view';
import styles from './discover.module.css';

/** Where the last view is kept, for the nav link's bare /discover. */
const VIEW_KEY = 'discover.view';

const TABS: { status: string; label: string; icon: IconName }[] = [
  { status: 'NEW', label: 'For you', icon: 'sparkles' },
  { status: 'SHORTLISTED', label: 'Saved', icon: 'bookmark' },
  { status: 'PROCESSING', label: 'In progress', icon: 'clock' },
  { status: 'APPLIED', label: 'Applied', icon: 'send' },
  { status: 'REJECTED', label: 'Dismissed', icon: 'archive' },
  { status: 'ALL', label: 'All jobs', icon: 'list' },
];

/** The match score, in percent, that "Auto-apply" treats as good enough. */
const AUTO_APPLY_MIN_MATCH = 70;

const EMPTY_FACETS: LeadPage['facets'] = { companies: [], cities: [], tiers: [] };

interface SearchProgress {
  phase: 'reading' | 'scoring' | 'done';
  startedAt: string;
  companiesTotal: number;
  companiesDone: number;
  newLeads: number;
}

export default function DiscoverPage() {
  const [leads, setLeads] = useState<Lead[]>([]);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [facets, setFacets] = useState(EMPTY_FACETS);
  const [categories, setCategories] = useState<string[]>([]);
  const [report, setReport] = useState<SearchReport | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // No profile yet is a first visit, not a failure: it gets a welcome.
  const [noProfile, setNoProfile] = useState(false);
  const [loading, setLoading] = useState(true);
  const [rejecting, setRejecting] = useState<Lead | null>(null);
  // Keyed by lead. An error from a card has to appear on that card: the shared
  // banner at the top is often a screen away from the button that was pressed.
  const [leadErrors, setLeadErrors] = useState<Record<string, string>>({});
  // A failed search stays attached to the button that caused it: what failed,
  // what it means for the list on screen, and a way to try again - never a
  // bare status code floating between the cards and the tabs.
  const [searchError, setSearchError] = useState<{ title: string; detail: string; raw: string } | null>(null);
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
  const applyBlock = blockReason(['model', 'resume']);

  // Which page of which slice of the queue is on screen. Kept in the address
  // bar too, so a reload or a shared link shows the same list.
  const [view, setView] = useState<View>(DEFAULT_VIEW);
  const [page, setPage] = useState(1);
  const [ready, setReady] = useState(false);
  const [pageInfo, setPageInfo] = useState({ total: 0, pages: 1, maxRescoreBatch: 25 });

  // Typed straight into the box; `view.q` lags it by a beat so a search does
  // not fire a request per keystroke.
  const [typed, setTyped] = useState('');

  // Ticked leads, by id. Kept across pages on purpose: picking three here and
  // two on the next page, then rescoring all five, is the point.
  const [picked, setPicked] = useState<string[]>([]);
  // Memoized Set for efficient lookups
  const pickedSet = useMemo(() => new Set(picked), [picked]);
  const [applying, setApplying] = useState<string | null>(null);
  const [confirmAuto, setConfirmAuto] = useState<{ ids: string[]; which: string; leads?: Lead[] } | null>(null);
  const [cleaning, setCleaning] = useState(false);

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

  const listCache = useRef(new Map<string, { data: LeadPage; at: number }>());
  const listRequest = useRef<AbortController | null>(null);
  const listVersion = useRef(0);
  const listKey = queryString(view, page);
  const visibleListKey = useRef(listKey);
  visibleListKey.current = listKey;
  const displayedListKey = useRef<string | null>(null);

  const fetchList = useCallback(async (background = false) => {
    const key = queryString(view, page);
    // A mutation can finish after the user has switched tabs. Its old callback
    // must not fetch or replace the newly selected tab.
    if (visibleListKey.current !== key) return;
    const version = ++listVersion.current;
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    const apply = (l: LeadPage) => {
      displayedListKey.current = key;
      setLeads(l.leads);
      setCounts(l.counts);
      setFacets(l.facets ?? EMPTY_FACETS);
      setPageInfo({ total: l.total, pages: l.pages, maxRescoreBatch: l.maxRescoreBatch });
      if (l.page !== page) setPage(l.page);
    };
    const cached = listCache.current.get(key);
    if (cached && Date.now() - cached.at < 30_000) {
      apply(cached.data);
      setLoading(false);
    } else {
      setLoading(!background && displayedListKey.current !== key);
    }
    try {
      const l = await api<LeadPage>(`/api/leads?${key}`, { signal: controller.signal });
      if (controller.signal.aborted || version !== listVersion.current || visibleListKey.current !== key) return;
      listCache.current.delete(key);
      listCache.current.set(key, { data: l, at: Date.now() });
      if (listCache.current.size > 12) listCache.current.delete(listCache.current.keys().next().value!);
      apply(l);
      setError(null);
    } catch (error) {
      if (!controller.signal.aborted && version === listVersion.current && visibleListKey.current === key) throw error;
    } finally {
      if (version === listVersion.current && visibleListKey.current === key) setLoading(false);
    }
  }, [view, page]);

  // Mutation reloads invalidate other cached tabs but keep the current list
  // visible. Tab navigation can reuse a recent result while revalidating it.
  const load = useCallback(async () => {
    listCache.current.clear();
    await fetchList();
  }, [fetchList]);
  const refresh = useCallback(() => fetchList(true), [fetchList]);

  // Refs to track search start time and refresh function for progress effect
  const searchSince = useRef(0);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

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

  // Ref for the confirm modal cancel button
  const cancelAutoRef = useRef<HTMLButtonElement>(null);

  // Handle Escape key for confirm modal
  useEffect(() => {
    if (!confirmAuto) return;
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setConfirmAuto(null);
      }
    };
    window.addEventListener('keydown', handleEscape);
    // Focus the cancel button when modal opens
    cancelAutoRef.current?.focus();
    return () => window.removeEventListener('keydown', handleEscape);
  }, [confirmAuto]);

  // A search saves each company's jobs as soon as that company answers. While
  // one runs, ask how far it has got and pull in new jobs as they land, rather
  // than showing nothing until every company has been read.
  const [progress, setProgress] = useState<SearchProgress | null>(null);
  useEffect(() => {
    if (busy !== 'find' && busy !== 'company') {
      setProgress(null);
      return;
    }
    let shown = 0;
    let stopped = false;
    const tick = async () => {
      try {
        // A find run reports through its persisted row so progress survives a
        // reload; a single-company read still uses the in-memory endpoint.
        const p = busy === 'find'
          ? ((await api<{ run: FindRun | null }>('/api/discovery/find/status')).run?.progress ?? null)
          : (await api<{ progress: SearchProgress | null }>('/api/discovery/progress')).progress;
        if (stopped || !p || new Date(p.startedAt).getTime() < searchSince.current) return;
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
  }, [busy]);

  /** Any change to what is being shown starts again at page one. */
  function change(patch: Partial<View>) {
    if (patch.q !== undefined) setTyped(patch.q);
    setView((v) => ({ ...v, ...patch }));
    setPage(1);
    // Picks belong to the list they were ticked on. Once a filter, search or
    // tab changes, ticked jobs can leave the screen while staying in `picked`,
    // and auto-apply works from ids — so it would submit jobs the user can no
    // longer see. Paging keeps picks (setPage, not change); everything else
    // clears them.
    setPicked([]);
  }

  useEffect(() => {
    if (!ready) return;
    fetchList().catch((e) => (needsProfile(e) ? setNoProfile(true) : setError(e.message)));
    return () => { listRequest.current?.abort(); };
  }, [fetchList, ready]);

  // Clear lead errors when switching tabs (status changes)
  useEffect(() => {
    setLeadErrors({});
  }, [view.status]);

  // Picks can't outlive a status change either: change() clears them, and
  // this covers the initial view restored from the address bar or storage.
  useEffect(() => {
    if (view.status !== 'NEW' && view.status !== 'SHORTLISTED') {
      setPicked([]);
    }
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

  async function run(
    action: CountryAction,
    snapshot?: { country: string; companyName: string; fullRefresh: boolean },
  ) {
    if ((action === 'find' || action === 'company' || action === 'crawl') && findBlock) {
      setError(findBlock);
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
    setBusy(action);
    setError(null);
    setSearchError(null);
    setFlash(null);
    if (action === 'find' || action === 'company') setReport(null);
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
          : `Read ${board?.openings ?? 0} opening${board?.openings === 1 ? '' : 's'} at ${r.company.company} (${r.company.source}${r.company.via === 'linkedin' ? ', via LinkedIn' : ''}): ` +
            `${r.report.jobsSeen} relevant to your roles${worldwide ? '' : ` in ${name}`}, ${r.report.newLeads} new. Showing every job from ${r.company.company} below.`;
        setFlash(found);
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
        setReport(await watchFindRun(run.id));
      } else if (action === 'crawl') {
        const { report: r } = await api<{ report: Record<string, number> & { errors: { company: string }[] } }>(
          '/api/discovery/crawl',
          { method: 'POST', body: JSON.stringify({ country: target }) },
        );
        setFlash(
          `Searched ${r.companiesCrawled} watch-list companies${worldwide ? '' : ` for ${name}`}: ${r.newLeads} new job${r.newLeads === 1 ? '' : 's'}. ` +
            `Skipped ${r.skippedOtherCountry ?? 0} ${worldwide ? 'not open to India' : `outside ${name}`} and ` +
            `${r.skippedTooOld ?? 0} older than 3 months.` +
            (r.errors.length ? ` ${r.errors.length} board(s) failed.` : ''),
        );
      } else {
        const { report: r } = await api<{
          report: { checked: number; removed: number; removedBy: Record<string, number>; unreachable: string[]; unknown?: number; maxPerCompany?: number };
        }>('/api/discovery/recheck-leads', { method: 'POST', body: JSON.stringify({ country: target }) });
        const b = r.removedBy;
        const unknown = r.unknown ?? 0;
        setFlash(
          (r.removed === 0
            ? `Checked ${r.checked} jobs — none were closed, too old, off-target ${worldwide ? 'or not open to India' : `for ${name}`} or over the per-company limit.`
            : `Checked ${r.checked} jobs and removed ${r.removed}: ${b.wrongDomain} not engineering roles, ` +
                `${b.otherCountry} ${worldwide ? 'not open to India' : `outside ${name}`}, ` +
                `${b.closed} closed, ${b.tooOld} older than 3 months, ${b.tooSenior} too senior` +
                (b.tooJunior ? `, ${b.tooJunior} internship or new-grad` : '') +
                (b.overCap ? `, ${b.overCap} beyond the best ${r.maxPerCompany ?? 3} per company` : '') +
                '.') +
            (unknown ? ` ${unknown} posting page${unknown === 1 ? '' : 's'} gave no clear answer, so ${unknown === 1 ? 'it was' : 'they were'} kept.` : ''),
        );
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
          setError(`Finished, but the list could not refresh: ${(e as Error).message}`);
        });
      }
    } catch (e) {
      const err = e as Error;
      console.error(`[discover] "${action}" failed`, err);
      setSearchError({
        title:
          action === 'find'
            ? "Couldn't refresh new jobs."
            : action === 'company'
              ? "Couldn't read that company's jobs."
              : action === 'crawl'
                ? "Couldn't search your watch list."
                : "Couldn't clean up old jobs.",
        detail: 'Showing results from your last update.',
        raw: err instanceof ApiError
          ? `[${err.kind}${err.status ? ` · ${err.status}` : ''}] ${err.message}`
          : err.message,
      });
    } finally {
      setBusy(null);
    }
  }

  /**
   * Poll a persisted find run until it finishes. The run lives on the server,
   * so this keeps working across reloads; a restart shows up as 'interrupted'.
   */
  async function watchFindRun(runId: string): Promise<SearchReport> {
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const { run } = await api<{ run: FindRun | null }>('/api/discovery/find/status');
      if (!run || run.id !== runId) throw new Error('The search was superseded by a newer run.');
      if (run.status === 'done' && run.report) return run.report;
      if (run.status === 'failed') throw new Error(run.error ?? 'The search failed.');
      if (run.status === 'interrupted') {
        throw new Error('The server restarted in the middle of the search. Retry to pick up where it stopped.');
      }
    }
  }

  /** Reattach to a find run still going after a reload or navigation. */
  useEffect(() => {
    if (!ready) return;
    let stopped = false;
    void api<{ run: FindRun | null }>('/api/discovery/find/status')
      .then(async ({ run }) => {
        if (stopped || run?.status !== 'running') return;
        setBusy('find');
        setReport(null);
        try {
          setReport(await watchFindRun(run.id));
          await load().catch(() => {});
        } catch (e) {
          setSearchError({
            title: "Couldn't refresh new jobs.",
            detail: 'Showing results from your last update.',
            raw: (e as Error).message,
          });
        } finally {
          setBusy(null);
        }
      })
      .catch(() => {});
    return () => {
      stopped = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready]);

  /** Re-run the last action with the exact settings it was started with. */
  function retryLastRun() {
    const last = lastRun.current;
    if (last) void run(last.action, last);
  }

  // ---- per-job actions ---------------------------------------------------------
  async function decide(lead: Lead, action: 'apply' | 'shortlist' | 'applied') {
    if (action === 'apply' && applyBlock) {
      setError(applyBlock);
      return;
    }
    setBusy(lead.id);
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
      if (action === 'applied') setFlash(`Marked "${lead.title}" as applied. It is in the tracker now, and out of the queue.`);
      await load();
    } catch (e) {
      if (!applied) tab?.close();
      setLeadErrors((prev) => ({ ...prev, [lead.id]: (e as Error).message }));
    } finally {
      setBusy(null);
    }
  }

  /** Read the ticked postings properly - exactly those, not the whole queue. */
  async function rescorePicked() {
    if (modelBlock) {
      setError(modelBlock);
      return;
    }
    const batch = picked.slice(0, pageInfo.maxRescoreBatch);
    if (!batch.length) return;
    setBusy('rescore');
    setError(null);
    setFlash(null);
    setLeadErrors({});
    try {
      const r = await api<{ results: RescoreResult[]; rescored: number }>('/api/leads/rescore', {
        method: 'POST',
        body: JSON.stringify({ ids: batch }),
      });
      const failed = r.results.filter((x) => !x.ok);
      setLeadErrors(Object.fromEntries(failed.map((x) => [x.id, x.error ?? 'Could not read it.'])));
      const rest = picked.slice(batch.length);
      setPicked([...failed.map((x) => x.id), ...rest]);
      const restMsg = rest.length > 0 ? ` ${rest.length} more still ticked.` : '';
      setFlash(
        `Read ${r.rescored} posting${r.rescored === 1 ? '' : 's'} in full and re-scored ${r.rescored === 1 ? 'it' : 'them'}.` +
          (failed.length ? ` ${failed.length} could not be read — see the rows below.` : '') +
          restMsg,
      );
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  /** Read the top of the For you queue in full, in batches rather than one model call per job. */
  async function rescoreAll() {
    if (modelBlock) {
      setError(modelBlock);
      return;
    }
    setBusy('rescore-all');
    setError(null);
    setFlash(null);
    setLeadErrors({});
    try {
      const r = await api<{ message: string }>('/api/leads/rescore-all', {
        method: 'POST',
        body: JSON.stringify({ status: 'NEW', limit: 50 }),
      });
      setFlash(r.message);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  /**
   * Autopilot: apply to every ticked job and submit each without asking.
   *
   * The server queues the lot in one request and works through them a few at
   * a time (five by default), so nothing here has to stay open once it returns.
   */
  function autoApplyPicked() {
    if (applyBlock) {
      setError(applyBlock);
      return;
    }
    setBusy('collect');
    setError(null);
    setFlash(null);
    // Fetch all picked leads from the server (not just current page)
    api<{ leads: Lead[] }>('/api/leads/by-ids', {
      method: 'POST',
      body: JSON.stringify({ ids: picked }),
    })
      .then((r) => {
        const allPickedLeads = r.leads;
        const allPickedIds = allPickedLeads.map((l) => l.id);
        void autoApply(allPickedIds, (n) => `${n} ticked job${n === 1 ? '' : 's'}`, allPickedLeads);
      })
      .catch((e) => {
        setError((e as Error).message);
      })
      .finally(() => {
        setBusy(null);
      });
  }

  /**
   * Autopilot over the whole list: every job you have not acted on (For you
   * and Saved) whose match is at least AUTO_APPLY_MIN_MATCH, across all pages.
   *
   * The same eligibility rules shown in the list are applied.
   */
  async function autoApplyGoodMatches() {
    if (applyBlock) {
      setError(applyBlock);
      return;
    }
    setBusy('collect');
    setError(null);
    let leadsToApply: Lead[] = [];
    const MAX_BULK_SIZE = 500; // Cap to prevent runaway batches
    // The server's count of everything matching, so the cap message can say
    // "of N" rather than "of 500" when the slice hides the real total.
    let matchTotal = 0;
    const counted = new Set<string>();
    try {
      for (const status of ['NEW', 'SHORTLISTED']) {
        for (let p = 1; ; p++) {
          // Apply the same filters as the list: excludeSenior, country, etc.
          const filterParams = queryString(
            { ...view, status, sort: 'score', minScore: String(AUTO_APPLY_MIN_MATCH), limit: 100 },
            p,
          );
          const r = await api<{ leads: Lead[]; pages: number; total: number }>(`/api/leads?${filterParams}`);
          if (p === 1) {
            matchTotal += r.total;
            counted.add(status);
          }
          leadsToApply.push(...r.leads);
          if (p >= r.pages) break;
          if (leadsToApply.length >= MAX_BULK_SIZE) break;
        }
        if (leadsToApply.length >= MAX_BULK_SIZE) break;
      }
      // A cap can stop the scan before a status reports its total; ask each
      // missing one for its count with a one-row page.
      for (const status of ['NEW', 'SHORTLISTED']) {
        if (counted.has(status)) continue;
        const r = await api<{ total: number }>(
          `/api/leads?${queryString({ ...view, status, sort: 'score', minScore: String(AUTO_APPLY_MIN_MATCH), limit: 1 }, 1)}`,
        );
        matchTotal += r.total;
      }
      // Deduplicate by id to handle pagination over changing scores
      const uniqueLeads = new Map<string, Lead>();
      for (const lead of leadsToApply) {
        uniqueLeads.set(lead.id, lead);
      }
      leadsToApply = Array.from(uniqueLeads.values()).slice(0, MAX_BULK_SIZE);
    } catch (e) {
      setError((e as Error).message);
      return;
    } finally {
      setBusy(null);
    }
    if (!leadsToApply.length) {
      setFlash(`No jobs at ${AUTO_APPLY_MIN_MATCH}%+ match waiting to be applied to.`);
      return;
    }
    const ids = leadsToApply.map((l) => l.id);
    if (matchTotal > leadsToApply.length) {
      setFlash(
        `Showing the first ${leadsToApply.length} of ${matchTotal} jobs at ` +
          `${AUTO_APPLY_MIN_MATCH}%+ match. Narrow your filters or search country to see more.`,
      );
    }
    await autoApply(ids, (n) => `${n} job${n === 1 ? '' : 's'} at ${AUTO_APPLY_MIN_MATCH}%+ match`, leadsToApply);
  }

  /**
   * Ask first, in the page. window.confirm is not used: embedded browsers and
   * "block dialogs from this page" make it return false without showing
   * anything, and the button then silently does nothing.
   */
  async function autoApply(ids: string[], describe: (n: number) => string, leads?: Lead[]) {
    if (ids.length) {
      // Leads should always be provided by the caller
      setConfirmAuto({ ids, which: describe(ids.length), leads: leads ?? [] });
    }
  }

  async function runAutoApply(ids: string[]) {
    setConfirmAuto(null);
    setError(null);
    setFlash(null);
    setLeadErrors({});
    const options = {
      requiresReview: false,
      writeCoverLetter: prefs.writeCoverLetter,
      autoTailorResume: prefs.tailorResume,
    };
    let failed: Record<string, string> = {};
    let atOnce: number | null = null;
    let alreadyInProgress = 0;
    setApplying(`Queuing ${ids.length} job${ids.length === 1 ? '' : 's'}…`);
    try {
      const r = await api<{ failed: Array<{ id: string; error: string }>; concurrency: number; waiting: number }>(
        '/api/leads/apply-bulk',
        { method: 'POST', body: JSON.stringify({ ...options, ids }) },
      );
      failed = Object.fromEntries(r.failed.map((f) => [f.id, f.error]));
      atOnce = r.concurrency;
      alreadyInProgress = r.waiting;
    } catch (e) {
      setApplying(null);
      if (e instanceof ApiError && e.status === 404) {
        setError('Bulk apply endpoint not available. Please update the server.');
      } else {
        setError((e as Error).message);
      }
      return;
    }
    setApplying(null);
    const failedIds = Object.keys(failed);
    setLeadErrors(failed);
    // Keep only genuinely retryable failures selected
    // Filter out NEEDS_HUMAN and other states that shouldn't be retried blindly
    const retryableIds = failedIds.filter((id) => {
      const error = failed[id];
      // Don't auto-reselect items that need human attention
      if (error?.includes('Needs your attention') || error?.includes('may already have been pressed')) {
        return false;
      }
      // Don't auto-reselect items that are already in progress
      if (error?.includes('Already in progress') || error?.includes('Already applied')) {
        return false;
      }
      return true;
    });
    setPicked(retryableIds);
    const ok = ids.length - failedIds.length;
    // Build the message from actual counts
    const parts: string[] = [];
    if (ok > 0) {
      parts.push(`Queued ${ok} job${ok === 1 ? '' : 's'} for auto-apply.`);
      if (atOnce) parts.push(`${atOnce} run at a time.`);
      parts.push('You can leave this page. Follow along on Runs.');
    }
    if (alreadyInProgress > 0) {
      parts.push(`${alreadyInProgress} already in progress.`);
    }
    if (failedIds.length > 0) {
      parts.push(`${failedIds.length} could not be queued — see the rows below.`);
    }
    setFlash(parts.join(' '));
    await load().catch((e) => setError(`Auto-apply succeeded, but could not refresh the list: ${e.message}`));
  }

  const pageIds = leads.map((l) => l.id);
  const allPicked = pageIds.length > 0 && pageIds.every((id) => pickedSet.has(id));
  // Ticks survive page and filter changes on purpose; the bar needs to say
  // how many are on this page versus kept for later.
  const pickedHere = pageIds.filter((id) => pickedSet.has(id)).length;
  const filtered = FILTER_KEYS.some((k) => !isDefault(view, k));
  const canPick = view.status === 'NEW' || view.status === 'SHORTLISTED';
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
  const profileCode = countryFromText(profileCountry)?.code;

  if (noProfile) return <Welcome />;

  return (
    <div className="discover-page">
      <div className="discover-heading">
        <div className="spread">
          <div className={styles.minWidthZero}>
            <h1>Find work</h1>
          </div>
          <div className={styles.actions}>
            <button
              type="button"
              className="primary"
              disabled={busy !== null || !!findBlock}
              onClick={() => setAsking(findScope)}
              title={
                findBlock ??
                'Search every top-paying company in a country, or just one company you name.'
              }
            >
              <Icon name="sparkles" className={busy === 'find' || busy === 'company' ? 'spin' : undefined} />
              {busy === 'company'
                ? `Searching ${companyName.trim()}…`
                : busy === 'find'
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
                <button type="button" disabled={busy !== null || !!findBlock} onClick={() => setAsking('crawl')} title={findBlock ?? 'Re-read every company on your watch list for new jobs'}>
                  <Icon name="refresh" className={busy === 'crawl' ? 'spin' : undefined} />
                  <span>Search my watch list<span className={styles.menuHint}>Re-read every company on your watch list for new jobs</span></span>
                </button>
                <Link href="/watchlist" className={styles.menuLink}>
                  <Icon name="list" />
                  <span>Edit watch list<span className={styles.menuHint}>See, add or remove the companies it checks</span></span>
                </Link>
                <div className={styles.menuGroup}>Improve</div>
                <button type="button" disabled={busy !== null || !!modelBlock} onClick={rescoreAll} title={modelBlock ?? 'Read the top 50 in For you in full and re-rank them'}>
                  <Icon name="sparkles" className={busy === 'rescore-all' ? 'spin' : undefined} />
                  <span>{busy === 'rescore-all' ? 'Rescoring…' : 'Rescore all new jobs'}<span className={styles.menuHint}>Read the top 50 in For you in full and re-rank them</span></span>
                </button>
                <button type="button" disabled={busy !== null} onClick={() => setAsking('recheck')} title="Re-check every job in For you and Saved: remove the ones no longer available, too old, too senior or junior, or in the wrong country, and keep only the best few per company. Never adds jobs.">
                  <Icon name="checkCircle" className={busy === 'recheck' ? 'spin' : undefined} />
                  <span>{busy === 'recheck' ? 'Cleaning up…' : 'Remove closed or off-target jobs'}<span className={styles.menuHint}>Drop jobs that closed, aged out, or are not for you</span></span>
                </button>
                <button type="button" disabled={busy !== null} onClick={() => setCleaning(true)}>
                  <Icon name="archive" />
                  <span>Delete old low-scoring jobs<span className={styles.menuHint}>Delete jobs older and lower-scoring than you choose, after a preview</span></span>
                </button>
                <div className={styles.menuGroup}>Apply</div>
                {/* Clicks inside the preferences are not menu picks: without
                    this the menu's own close-on-click shuts it on every toggle. */}
                <div className={styles.prefs} onClick={(e) => e.stopPropagation()}>
                  <ApplyPreferences prefs={prefs} onChange={setPrefs} />
                </div>
                <div className={styles.menuDivider} />
                <button
                  type="button"
                  className={styles.menuDanger}
                  disabled={busy !== null || applying !== null || !!applyBlock}
                  onClick={autoApplyGoodMatches}
                  title={applyBlock ?? `Apply to every job at ${AUTO_APPLY_MIN_MATCH}%+ match and submit each without asking. You confirm the count first.`}
                >
                  <Icon name="send" className={busy === 'collect' ? 'spin' : undefined} />
                  <span>{applying ?? (busy === 'collect' ? 'Finding matches…' : `Apply to all ${AUTO_APPLY_MIN_MATCH}%+ matches`)}<span className={styles.menuHint}>Auto-apply to filtered jobs with strong match scores</span></span>
                </button>
              </div>
            </details>
          </div>
        </div>

        {searchError && (
          <ErrorNotice
            className={styles.marginTop09}
            title={searchError.title}
            detail={searchError.detail}
            raw={searchError.raw}
            onRetry={retryLastRun}
            onDismiss={() => setSearchError(null)}
          />
        )}

        {busy === 'company' && (
          <div className={`notice ${styles.marginTop09}`} role="status" aria-live="polite">
            {!progress
              ? `Finding where ${companyName.trim()} posts its jobs…`
              : progress.phase === 'reading'
                ? `Reading ${companyName.trim()}'s openings…`
                : `${progress.newLeads} new job${progress.newLeads === 1 ? '' : 's'} added · ranking the best matches`}
          </div>
        )}
        {flash && <div className={`notice good ${styles.marginTop09}`} role="status">{flash}</div>}
        {error && (
          <ErrorNotice
            className={styles.marginTop09}
            title="Something went wrong"
            detail={error}
            onDismiss={() => setError(null)}
          />
        )}
        {report && <SearchReportPanel report={report} onClose={() => setReport(null)} />}
      </div>

      <AttentionBanner setup={setupStatus} />

      <div className={styles.tabsRow}>
        <div className="tabs" role="tablist" aria-label="Job status">
          {TABS.filter((t) => t.status === 'NEW' || t.status === view.status || (counts[t.status] ?? 0) > 0)
            .map((t) => (
            <button
              type="button"
              key={t.status}
              role="tab"
              className={view.status === t.status ? 'active' : ''}
              aria-selected={view.status === t.status}
              onClick={() => change({ status: t.status })}
            >
              <Icon name={t.icon} size={15} />
              {t.label}
              {counts[t.status] !== undefined && <span className="muted nums"> {counts[t.status]}</span>}
            </button>
          ))}
        </div>
      </div>


      <FilterBar view={view} typed={typed} facets={facets} total={pageInfo.total} tabTotal={counts[view.status] ?? pageInfo.total} onTyped={setTyped} onChange={change} />

      <div className="panel discover-results">
        <SelectionBar
          picked={picked}
          pickedHere={pickedHere}
          max={pageInfo.maxRescoreBatch}
          allPicked={allPicked}
          pageCount={pageIds.length}
          busy={busy === 'rescore'}
          onToggleAll={() => {
            setPicked((p) => (allPicked ? p.filter((id) => !pageIds.includes(id)) : [...new Set([...p, ...pageIds])]));
          }}
          onClear={() => setPicked([])}
          onRescore={rescorePicked}
          rescoreDisabledReason={modelBlock}
          applying={applying}
          onAutoApply={autoApplyPicked}
          autoApplyDisabledReason={applyBlock}
          currentStatus={view.status}
        />

        {loading ? (
          <div className="discover-empty" role="status"><span className="spinner" /> Loading opportunities…</div>
        ) : leads.length === 0 ? (
          <div className="discover-empty" role="status">
            <span className="discover-empty-icon" aria-hidden="true">⌕</span>
            <h2>{error ? 'Jobs couldn’t load' : filtered ? 'Nothing matches these filters' : 'Make room for your next move'}</h2>
            <p className="muted small">
              {error
                ? 'Your job list is unavailable. Try again in a moment.'
                : filtered
                  ? 'Remove a filter above to see more.'
                  : view.status === 'SHORTLISTED'
                    ? 'Save a job to keep it here for later.'
                    : view.status === 'PROCESSING'
                      ? 'Jobs you hit Apply on wait here until they are submitted.'
                    : 'No jobs here yet. Use Find new jobs to get started.'}
            </p>
            {error ? (
              <button type="button" onClick={() => { setError(null); load().catch((e) => setError(e.message)); }}>Try again</button>
            ) : (
              filtered && <button type="button" onClick={() => change(Object.fromEntries(FILTER_KEYS.map((k) => [k, DEFAULT_VIEW[k]])))}>Clear all filters</button>
            )}
          </div>
        ) : (
          <div className="discover-job-list">
            {leads.map((lead, i) => (
              <LeadCard
                key={lead.id}
                index={i}
                lead={lead}
                busy={busy === lead.id || busy === 'rescore'}
                error={leadErrors[lead.id]}
                picked={pickedSet.has(lead.id)}
                onPick={() => {
                  setPicked((p) => (p.includes(lead.id) ? p.filter((x) => x !== lead.id) : [...p, lead.id]));
                }}
                onApply={() => decide(lead, 'apply')}
                onShortlist={() => decide(lead, 'shortlist')}
                onApplied={() => decide(lead, 'applied')}
                onReject={() => setRejecting(lead)}
                canPick={canPick}
                applyDisabledReason={applyBlock}
                commonTags={commonTags}
              />
            ))}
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
            setFlash(message);
            await load().catch((e) => setError(`Cleanup succeeded, but could not refresh the list: ${e.message}`));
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
      {confirmAuto && (
        <div className="modal-backdrop" onClick={() => setConfirmAuto(null)}>
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="auto-apply-title" onClick={(e) => e.stopPropagation()}>
            <h2 id="auto-apply-title" style={{ margin: '0 0 .2rem' }}>
              Auto-apply to {confirmAuto.which}?
            </h2>
            <p className="sub">
              Each one is filled in and submitted without asking you first. These are submitted unattended and cannot be recalled. Anything that needs you — a
              question it cannot answer from your profile, a captcha, a sign-in — is set aside and the rest
              carry on.
            </p>
            {confirmAuto.leads && confirmAuto.leads.length > 0 && (
              <div className={styles.modalList}>
                <p className="muted" style={{ margin: '0 0 0.5rem' }}>
                  {confirmAuto.leads.length} job{confirmAuto.leads.length === 1 ? '' : 's'} will be submitted a few at a time.
                </p>
                <ul style={{ margin: 0, paddingLeft: '1.2rem' }}>
                  {confirmAuto.leads.slice(0, 20).map((lead) => {
                    const leadCode = countryFromText(lead.location)?.code;
                    const outside = !!profileCode && !!leadCode && profileCode !== leadCode;
                    return (
                      <li key={lead.id} className={styles.modalListItem}>
                        <strong>{lead.companyName}</strong> · {lead.title}
                        {lead.location && ` · ${lead.location}`}
                        {outside && (
                          <span className={styles.countryWarning}>⚠️ Outside your country</span>
                        )}
                      </li>
                    );
                  })}
                  {confirmAuto.leads.length > 20 && (
                    <li className="muted">… and {confirmAuto.leads.length - 20} more</li>
                  )}
                </ul>
              </div>
            )}
            <div className="row">
              <button type="button" className="primary" onClick={() => void runAutoApply(confirmAuto.ids)}>
                Apply and submit
              </button>
              <button type="button" ref={cancelAutoRef} onClick={() => setConfirmAuto(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {rejecting && (
        <RejectDialog
          lead={rejecting}
          categories={categories}
          onClose={() => setRejecting(null)}
          onDone={(msg) => {
            const rejectedId = rejecting.id;
            listCache.current.clear();
            listRequest.current?.abort();
            listVersion.current++;
            setRejecting(null);
            setFlash(msg);
            setPicked((ids) => ids.filter((id) => id !== rejectedId));
            setLeads(rows => view.status === 'ALL' || view.status === 'REJECTED'
              ? rows.map(row => row.id === rejectedId ? { ...row, status: 'REJECTED' } : row)
              : rows.filter(row => row.id !== rejectedId));
            void refresh().catch(e => setError(`Dismissed the job, but could not refresh the list: ${e.message}`));
          }}
        />
      )}
    </div>
  );
}

function Welcome() {
  return (
    <div className="discover-page">
      <div className="discover-heading">
        <h1>Find work</h1>
      </div>
      <section className="discover-welcome">
        <span className="discover-welcome-icon" aria-hidden="true">
          <Icon name="sparkles" size={26} />
        </span>
        <h2>Set up your profile to see jobs picked for you</h2>
        <p>
          Upload your resume and the app reads your experience, then finds openings that match it and explains why
          each one fits. It takes about a minute.
        </p>
        <ol className="discover-welcome-steps">
          <li><Icon name="text" size={16} /> Upload your resume</li>
          <li><Icon name="checkCircle" size={16} /> Check the details it read</li>
          <li><Icon name="target" size={16} /> Come back here for your matches</li>
        </ol>
        <Link href="/profile" className="btn primary discover-welcome-cta">
          Set up my profile <Icon name="arrowRight" size={16} />
        </Link>
      </section>
    </div>
  );
}
