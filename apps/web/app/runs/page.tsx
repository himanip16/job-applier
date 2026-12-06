'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { api } from '../../lib/api';
import type { QuestionQueue } from '../../components/AllQuestions';
import { Icon } from '../../components/Icon';
import { Pager } from '../discover/components/Pager';
import s from './runs.module.css';

interface AppRow {
  id: string;
  status: string;
  blockedReason: string | null;
  submittedAt: string | null;
  requiresReview: boolean;
  prioritized: boolean;
  createdAt: string;
  job: { url: string; company: string; title: string; ats: string };
  _count: { pending: number };
}

const QUESTIONS_HREF = '/questions';
const PAGE_SIZE = 25;
const POLL_MS = 3000;

/** Waiting on you: approval, open questions, or a wall only a person can get past. */
function needsYou(r: AppRow): boolean {
  if (['REVIEW', 'NEEDS_HUMAN', 'NEEDS_INPUT'].includes(r.status)) return true;
  return r._count.pending > 0 && !['SUBMITTED', 'CANCELLED'].includes(r.status);
}

/** Status tabs. "Needs you" overlaps the others on purpose: it is a to-do list, not a state. */
const BUCKETS = [
  { key: 'ALL', label: 'All', test: () => true },
  { key: 'NEEDS_YOU', label: 'Needs you', test: needsYou },
  { key: 'IN_PROGRESS', label: 'In progress', test: (r: AppRow) => ['QUEUED', 'PREPARING', 'FILLING', 'SUBMITTING'].includes(r.status) },
  { key: 'SUBMITTED', label: 'Submitted', test: (r: AppRow) => r.status === 'SUBMITTED' },
  { key: 'FAILED', label: 'Failed', test: (r: AppRow) => r.status === 'FAILED' },
  { key: 'CANCELLED', label: 'Cancelled', test: (r: AppRow) => r.status === 'CANCELLED' },
] as const;
type Bucket = (typeof BUCKETS)[number]['key'];

/** Started within the last N days; 0 means since midnight today. */
const SINCE = [
  { value: '', label: 'Any time' },
  { value: '0', label: 'Today' },
  { value: '7', label: 'Last 7 days' },
  { value: '30', label: 'Last 30 days' },
  { value: '90', label: 'Last 90 days' },
];

function sinceCutoff(days: string): number {
  if (!days) return 0;
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - Number(days));
  return d.getTime();
}

/** Stopped and nothing is driving it. Never offered when a submit may already have gone through. */
function canRetry(r: AppRow, active: string[]): boolean {
  if (r.status === 'FAILED') return true;
  if (r.status !== 'NEEDS_HUMAN' || active.includes(r.id)) return false;
  return !/Submit was pressed|mid-submit/i.test(r.blockedReason ?? '');
}

/** Review and approval first, then other things waiting on you. Priority jobs lead. Fewest questions first. */
function sortNeedsYouFirst(rows: AppRow[]): AppRow[] {
  const rank = (r: AppRow) => (r.status === 'REVIEW' ? 0 : needsYou(r) ? 1 : 2);
  return [...rows].sort(
    (a, b) =>
      Number(b.prioritized) - Number(a.prioritized) ||
      rank(a) - rank(b) ||
      (a._count.pending || 99) - (b._count.pending || 99),
  );
}

/** Playwright errors carry the whole launch log. Show the message only; the tooltip has the rest. */
function shortReason(reason: string): string {
  return reason.split(/\s(?:Browser logs:|Call log:|=+ logs =+)/)[0]!.trim();
}

/** The one thing to do next on a row, if there is one. */
function nextStep(r: AppRow): { label: string; href: string } | null {
  if (r._count.pending > 0 && !['SUBMITTED', 'CANCELLED'].includes(r.status))
    return { label: `Answer ${r._count.pending}`, href: `${QUESTIONS_HREF}?app=${r.id}` };
  if (r.status === 'REVIEW') return { label: 'Review', href: `/applications/${r.id}` };
  if (r.status === 'NEEDS_HUMAN') return { label: 'Take over', href: `/applications/${r.id}` };
  return null;
}

const ago = (iso: string) => {
  const d = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
  if (d < 1) return 'Today';
  if (d < 7) return `${d}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};

export default function RunsPage() {
  const router = useRouter();
  const [rows, setRows] = useState<AppRow[]>([]);
  const [questionQueue, setQuestionQueue] = useState<QuestionQueue | null>(null);
  const [active, setActive] = useState<string[]>([]); // runs this server is driving right now
  const [health, setHealth] = useState<{ llmConfigured: boolean; headless: boolean } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null); // from polling, clears itself
  const [error, setError] = useState<string | null>(null); // from something you did
  const [url, setUrl] = useState('');
  const [review, setReview] = useState(true);
  const [busy, setBusy] = useState(false);
  const [working, setWorking] = useState<string | null>(null); // row id with an action running
  const [menu, setMenu] = useState<{ id: string; top: number; right: number } | null>(null);
  const [confirming, setConfirming] = useState<{ id: string; name: string } | null>(null);
  const [bucket, setBucket] = useState<Bucket>('ALL');
  const [query, setQuery] = useState('');
  const [ats, setAts] = useState('');
  const [since, setSince] = useState('');
  const [page, setPage] = useState(1);
  const inFlight = useRef(false);
  const picked = useRef(false);

  // Any filter change goes back to the first page; polling does not.
  useEffect(() => { setPage(1); }, [bucket, query, ats, since]);

  // Default to "Needs you" tab on first load if there are items that need you
  useEffect(() => {
    if (picked.current || rows.length === 0) return;
    picked.current = true;
    if (rows.some(needsYou)) setBucket('NEEDS_YOU');
  }, [rows]);

  const load = useCallback(async () => {
    if (inFlight.current) return; // a slow response must not stack up behind the next tick
    inFlight.current = true;
    try {
      const [apps, questions] = await Promise.allSettled([
        api<{ applications: AppRow[]; active?: string[] }>('/api/applications'),
        api<QuestionQueue>('/api/questions'),
      ]);
      if (apps.status === 'fulfilled') {
        setRows(apps.value.applications);
        setActive(apps.value.active ?? []);
        setLoadError(null);
      } else {
        setLoadError(apps.reason.message);
      }
      if (questions.status === 'fulfilled') setQuestionQueue(questions.value);
    } finally {
      inFlight.current = false;
    }
  }, []);

  useEffect(() => {
    load();
    api<typeof health>('/api/system').then(setHealth).catch(() => {});
    const tick = () => { if (!document.hidden) load(); };
    const t = setInterval(tick, POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', tick); };
  }, [load]);

  // The action menu closes on outside click, Escape, scroll and resize.
  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && close();
    document.addEventListener('click', close);
    document.addEventListener('keydown', key);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('click', close);
      document.removeEventListener('keydown', key);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [menu]);

  const atsOptions = useMemo(() => [...new Set(rows.map((r) => r.job.ats))].filter(Boolean).sort(), [rows]);
  const q = query.trim().toLowerCase();
  const cutoff = sinceCutoff(since);
  // Search, ATS and date narrow first so the tab counts say what each tab would show.
  const narrowed = useMemo(
    () => rows.filter((r) =>
      (!ats || r.job.ats === ats) &&
      (!cutoff || new Date(r.createdAt).getTime() >= cutoff) &&
      (!q || [r.job.title, r.job.company, r.job.url].some((x) => x.toLowerCase().includes(q)))),
    [rows, ats, cutoff, q],
  );
  const counts = useMemo(() => Object.fromEntries(BUCKETS.map((b) => [b.key, narrowed.filter(b.test).length])), [narrowed]);
  const shown = useMemo(() => sortNeedsYouFirst(narrowed.filter(BUCKETS.find((b) => b.key === bucket)!.test)), [narrowed, bucket]);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const current = Math.min(page, pages); // a run leaving the list can shrink it under the current page
  const pageRows = shown.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  const filtering = bucket !== 'ALL' || q !== '' || ats !== '' || since !== '';
  const clearFilters = () => { setQuery(''); setAts(''); setSince(''); };

  /** Run one action on one row, then refresh. */
  async function act(id: string, fn: () => Promise<unknown>) {
    setWorking(id);
    setError(null);
    try { await fn(); await load(); } catch (e) { setError((e as Error).message); } finally { setWorking(null); }
  }
  const retry = (id: string) => act(id, () => api(`/api/applications/${id}/start`, { method: 'POST' }));
  const restart = (id: string) => act(id, () => api(`/api/applications/${id}/restart`, { method: 'POST' }));
  const prioritize = (r: AppRow) =>
    act(r.id, () => api(`/api/applications/${r.id}/priority`, { method: 'PATCH', body: JSON.stringify({ prioritized: !r.prioritized }) }));
  const markSubmitted = (r: AppRow) => {
    const name = r.job.title === 'pending' ? r.job.url : `${r.job.title} at ${r.job.company}`;
    setConfirming({ id: r.id, name });
  };

  const confirmMarkSubmitted = () => {
    if (!confirming) return;
    const { id } = confirming;
    setConfirming(null);
    act(id, () => api(`/api/applications/${id}/outcome`, { method: 'POST', body: JSON.stringify({ submitted: true }) }));
  };

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ applicationId: string }>('/api/applications', {
        method: 'POST',
        body: JSON.stringify({ url, autoStart: true, requiresReview: review }),
      });
      setUrl('');
      router.push(`/applications/${r.applicationId}`);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  const menuRow = menu ? rows.find((r) => r.id === menu.id) : undefined;
  const nGroups = questionQueue?.groups.length ?? 0;

  return (
    <div className={s.page}>
      <header className={s.header}>
        <h1 className={s.title}>Applications</h1>
        <p className={s.subtitle}>Paste a job link and we fill the form. You approve before anything is sent.</p>
      </header>

      {health && !health.llmConfigured && (
        <p className={`${s.notice} ${s.warn}`}>
          <span><strong>No model key set.</strong> Field matching and saved answers still work, but cover letters and inference will fail.</span>
          <Link href="/settings" className={s.small}>Add a key</Link>
        </p>
      )}
      {health?.headless && (
        <p className={s.notice}>
          Running headless. Set <code>HEADLESS=false</code> so you can see the form and take over on a captcha.
        </p>
      )}

      <form onSubmit={add} className={s.add}>
        <label className={s.srOnly} htmlFor="job-url">Job URL</label>
        <input id="job-url" type="url" required value={url} onChange={(e) => setUrl(e.target.value)}
          placeholder="Paste a job link (Greenhouse, Lever, Ashby, Workable)" />
        <label className={s.check}>
          <input type="checkbox" checked={review} onChange={(e) => setReview(e.target.checked)} />
          Review before submit
        </label>
        <button className={s.primary} disabled={busy}>{busy ? 'Starting…' : 'Start'}</button>
      </form>
      {error && <p className={`${s.notice} ${s.bad}`} role="alert">{error}</p>}
      {loadError && <p className={`${s.notice} ${s.warn}`} role="status">Could not refresh: {loadError}. We will keep trying.</p>}

      {questionQueue && questionQueue.waiting > 0 && (
        <section className={s.hero} aria-label="Waiting for you">
          <p className={s.heroCount}>{questionQueue.waiting}</p>
          <div className={s.heroBody}>
            <h2>{questionQueue.waiting === 1 ? 'application is' : 'applications are'} waiting</h2>
            <p>
              {nGroups > 0
                ? `Answer ${nGroups} ${nGroups === 1 ? 'question' : 'questions'} once to unlock ${questionQueue.unlockable} ${questionQueue.unlockable === 1 ? 'application' : 'applications'}. Star a job and its questions come first.`
                : 'No new questions. The rest need your review or a browser action.'}
            </p>
          </div>
          {nGroups > 0 && (
            <Link href={QUESTIONS_HREF} className={s.heroBtn}>
              Answer {nGroups} {nGroups === 1 ? 'question' : 'questions'}
              <Icon name="arrowRight" size={16} />
            </Link>
          )}
        </section>
      )}

      {rows.length === 0 ? (
        <div className={s.empty}>
          <h2>Nothing yet</h2>
          <p>Paste a job link above to start your first application.</p>
        </div>
      ) : (
        <>
          <div className={s.tabs} role="tablist" aria-label="Application status">
            {BUCKETS.map((b) => (
              <button key={b.key} role="tab" aria-selected={bucket === b.key}
                className={`${s.tab} ${bucket === b.key ? s.tabOn : ''}`} onClick={() => setBucket(b.key)}>
                {b.label}{counts[b.key] ? <span className={s.tabN}>{counts[b.key]}</span> : null}
              </button>
            ))}
          </div>

          <div className={s.filters}>
            <label className={s.search}>
              <span className={s.srOnly}>Search</span>
              <input type="search" placeholder="Search role, company or URL" value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
            <select aria-label="ATS" value={ats} onChange={(e) => setAts(e.target.value)}>
              <option value="">All ATS</option>
              {atsOptions.map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
            <select aria-label="Started" value={since} onChange={(e) => setSince(e.target.value)}>
              {SINCE.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            <span className={s.count}>{shown.length} of {rows.length}</span>
            {filtering && <button className={s.textBtn} onClick={clearFilters}>Clear</button>}
          </div>

          {shown.length === 0 ? (
            <div className={s.empty}>
              <h2>No match</h2>
              <p>No application fits these filters.</p>
              <button className={s.secondary} onClick={clearFilters}>Clear filters</button>
            </div>
          ) : (
            <div className={s.tableWrap}>
              <table className={s.table}>
                <thead>
                  <tr><th>Role</th><th>Status</th><th>Started</th><th><span className={s.srOnly}>Actions</span></th></tr>
                </thead>
                <tbody>
                  {pageRows.map((r) => {
                    const step = nextStep(r);
                    const title = r.job.title === 'pending' ? r.job.url : r.job.title;
                    return (
                      <tr key={r.id} className={needsYou(r) ? s.attn : undefined}>
                        <td className={s.roleCell}>
                          <div className={s.role}>
                            <button type="button" className={`${s.star} ${r.prioritized ? s.starOn : ''}`}
                              disabled={working === r.id} aria-pressed={r.prioritized}
                              aria-label={`${r.prioritized ? 'Remove priority from' : 'Prioritize'} ${title}`}
                              title={r.prioritized ? 'Priority job. Runs first.' : 'Prioritize this job'}
                              onClick={() => prioritize(r)}>
                              <Icon name="star" size={18} />
                            </button>
                            <div className={s.roleText}>
                              <Link href={`/applications/${r.id}`} className={s.roleLink}>{title}</Link>
                              <span className={s.roleMeta}>
                                {r.job.title !== 'pending' && r.job.company}
                                {r.job.ats && r.job.ats !== 'unknown' && <span className={s.tag}>{r.job.ats}</span>}
                              </span>
                              {r.blockedReason && <span className={s.reason} title={r.blockedReason}>{shortReason(r.blockedReason)}</span>}
                            </div>
                          </div>
                        </td>
                        <td>
                          {step
                            ? <span className={s.needs}>
                                {r._count.pending > 0
                                  ? `${r._count.pending} question${r._count.pending === 1 ? '' : 's'}`
                                  : r.status === 'REVIEW' ? 'Ready for review' : 'Needs you'}
                              </span>
                            : <span className={`pill ${r.status}`}>{r.status.replace(/_/g, ' ')}</span>}
                        </td>
                        <td className={s.muted} title={new Date(r.createdAt).toLocaleString()}>{ago(r.createdAt)}</td>
                        <td className={s.actions}>
                          {step && <Link href={step.href} className={s.stepBtn}>{step.label}</Link>}
                          <button className={s.more} aria-label={`Actions for ${title}`} aria-haspopup="menu"
                            aria-expanded={menu?.id === r.id}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (menu?.id === r.id) return setMenu(null);
                              const b = e.currentTarget.getBoundingClientRect();
                              setMenu({ id: r.id, top: b.bottom + 4, right: window.innerWidth - b.right });
                            }}>
                            <Icon name="more" size={18} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <Pager page={current} pages={pages} total={shown.length} limit={PAGE_SIZE} shown={pageRows.length} onPage={setPage} />
        </>
      )}

      {/* Fixed, so the scrolling table cannot clip it. */}
      {menu && menuRow && (
        <div className={s.menu} role="menu" style={{ top: menu.top, right: menu.right }} onClick={(e) => e.stopPropagation()}>
          <Link role="menuitem" href={`/applications/${menuRow.id}`}>Open</Link>
          {canRetry(menuRow, active) && (
            <button role="menuitem" disabled={working !== null} onClick={() => { setMenu(null); retry(menuRow.id); }}>
              Retry, keep my answers
            </button>
          )}
          {(menuRow.status === 'FAILED' || menuRow.status === 'CANCELLED') && (
            <button role="menuitem" disabled={working !== null} onClick={() => { setMenu(null); restart(menuRow.id); }}>
              Start over
            </button>
          )}
          {menuRow.status !== 'SUBMITTED' && (
            <button role="menuitem" onClick={() => { setMenu(null); markSubmitted(menuRow); }}>Mark as submitted</button>
          )}
        </div>
      )}

      {/* In-page confirmation modal - window.confirm silently returns false in embedded browsers */}
      {confirming && (
        <div className={s.modalBackdrop} onClick={() => setConfirming(null)}>
          <div className={s.modal} role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <h2>Mark as submitted?</h2>
            <p className={s.modalSub}>Mark {confirming.name} as submitted? This cannot be undone.</p>
            <div className={s.modalActions}>
              <button className={s.primary} onClick={confirmMarkSubmitted}>Mark as submitted</button>
              <button onClick={() => setConfirming(null)}>Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
