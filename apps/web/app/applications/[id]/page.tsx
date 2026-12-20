'use client';

import { use, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { API, api } from '../../../lib/api';
import { friendlyError } from '../../../lib/errors';
import { Loading } from '../../../components/Loading';
import {
  QuestionField,
  initialRemember,
  initialValue,
  type PendingQuestion,
} from '../../../components/QuestionField';


interface PlanRow {
  label: string;
  value: unknown;
  source: string;
  confidence: number;
  rationale?: string;
  filled: boolean;
  error?: string;
  kind?: string;
  required?: boolean;
}

interface AppDetail {
  id: string;
  status: string;
  blockedReason: string | null;
  submittedAt: string | null;
  coverLetter: string | null;
  fieldPlan: PlanRow[] | null;
  confirmation: string | null;
  job: {
    url: string;
    company: string;
    title: string;
    ats: string;
    location?: string | null;
    salaryMin?: number | null;
    salaryMax?: number | null;
    workMode?: string | null;
    discoveredAt: string;
  };
  pending: PendingQuestion[];
  artifacts: { id: string; kind: string; label: string; path: string; createdAt: string }[];
}

interface Evt { id?: string; type: string; message: string; at: string }

/** Health of the SSE connection, which says nothing about the worker. */
type Connection = 'connecting' | 'live' | 'reconnecting' | 'offline';

/** Health of the worker process, read from its database lease. */
interface WorkerStatus { active: boolean; expiresAt: string | null; heartbeatAt: string | null }

/** Statuses where a worker is supposed to be doing something. */
const RUNNING = ['QUEUED', 'PREPARING', 'FILLING', 'SUBMITTING'];

/** Which kind of NEEDS_HUMAN this is; see handoffKind in the server's routes/applications.ts. */
type Handoff = 'WALL' | 'CAPTCHA_ON_SUBMIT' | 'UNCONFIRMED' | 'SET_ASIDE' | 'STOPPED';

export default function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [detail, setDetail] = useState<AppDetail | null>(null);
  const [handoff, setHandoff] = useState<Handoff | null>(null);
  const [tabOpen, setTabOpen] = useState(false);
  const [events, setEvents] = useState<Evt[]>([]);
  const [error, setError] = useState<string | null>(null);
  // A failed button press. Shown beside the buttons, never in place of the page.
  const [actionError, setActionError] = useState<string | null>(null);
  // The question ids the popup was closed on. Close used to just refresh, and
  // the same unanswered questions put the popup straight back. Keyed by ids so
  // a new question still opens it.
  const [closedOn, setClosedOn] = useState<string | null>(null);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [worker, setWorker] = useState<WorkerStatus | null>(null);
  const lastSeenRef = useRef(Date.now());
  const logRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(
    () => api<{ application: AppDetail; handoff?: Handoff | null; tabOpen?: boolean; worker?: WorkerStatus }>(`/api/applications/${id}`)
      .then((d) => {
        setDetail(d.application);
        setHandoff(d.handoff ?? null);
        setTabOpen(Boolean(d.tabOpen));
        setWorker(d.worker ?? null);
        setError(null);
      })
      // Once the page has loaded, a failed refresh (the API restarting, say)
      // keeps what is on screen; only a first load with nothing to show errors.
      .catch((e) => setDetail((cur) => {
        if (!cur) setError(friendlyError(e, { title: "Couldn't load this application" }));
        return cur;
      })),
    [id],
  );

  useEffect(() => {
    let disposed = false;
    let es: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    // The page must not depend on the stream opening to show its data.
    void refresh();

    const markActivity = () => {
      lastSeenRef.current = Date.now();
    };

    // Rebuilt from scratch by the watchdog below, and by the browser itself
    // while it is in CONNECTING: EventSource retries on its own.
    const connect = () => {
      if (disposed) return;
      clearTimeout(retryTimer);
      es?.close();
      setConnection('connecting');
      const source = new EventSource(`${API}/api/applications/${id}/stream`, { withCredentials: true });
      es = source;
      source.onopen = () => {
        setConnection('live');
        markActivity();
        // Anything missed while disconnected is on the server; resync it.
        refresh();
      };
      source.onerror = () => {
        if (source.readyState === EventSource.CLOSED) {
          // The browser gave up (auth, CORS, a 4xx). Retry ourselves, slowly.
          setConnection('offline');
          clearTimeout(retryTimer);
          retryTimer = setTimeout(connect, 15_000);
        } else {
          // CONNECTING: the browser is already retrying.
          setConnection('reconnecting');
        }
      };
      // A named event, so it is visible here instead of being a comment.
      source.addEventListener('heartbeat', markActivity);
      source.onmessage = (m) => {
        markActivity();
        const evt = JSON.parse(m.data) as Evt;
        setEvents((prev) => (evt.id && prev.some((e) => e.id === evt.id) ? prev : [...prev, evt]));
        if (['STATUS', 'QUESTION_ASKED', 'BLOCKED', 'ERROR'].includes(evt.type)) refresh();
      };
    };

    // A half-open connection fires no error: the server goes away without the
    // socket closing. The heartbeat is the only proof of life, so if it stops
    // for three beats, rebuild the EventSource.
    const watchdog = setInterval(() => {
      if (es?.readyState === EventSource.OPEN && Date.now() - lastSeenRef.current > 45_000) {
        setConnection('reconnecting');
        connect();
      }
    }, 5_000);

    connect();
    return () => {
      disposed = true;
      es?.close();
      clearInterval(watchdog);
      clearTimeout(retryTimer);
    };
  }, [id, refresh]);

  // Worker health is not connection health: poll the lease while a run is in
  // progress so a stopped worker is noticed even when the stream is quiet.
  const runningStatus = detail && RUNNING.includes(detail.status) ? detail.status : null;
  useEffect(() => {
    if (!runningStatus) return;
    const timer = setInterval(() => { void refresh(); }, 20_000);
    return () => clearInterval(timer);
  }, [runningStatus, refresh]);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [events]);

  if (error && !detail) return <div className="panel"><div className="notice bad">{error}</div></div>;
  if (!detail) return <Loading />;

  const open = detail.pending.filter((q) => !q.answeredAt);
  const openKey = open.map((q) => q.id).join(',');

  // Determine if the application is actively running
  const isRunning = ['QUEUED', 'PREPARING', 'FILLING', 'SUBMITTING', 'NEEDS_INPUT', 'REVIEW'].includes(detail.status);
  const lastEvent = events[events.length - 1];
  const isSubmitted = detail.status === 'SUBMITTED';
  const canStart = ['FAILED', 'CANCELLED', 'QUEUED'].includes(detail.status) && !isSubmitted;
  // Only a queued run can be stopped from here without racing the worker; a
  // running one is stopped from its own prompt, and one in NEEDS_HUMAN has a
  // panel below with the actions that actually apply to it.
  const canCancel = detail.status === 'QUEUED';

  // Format salary if available
  const formatSalary = (min?: number | null, max?: number | null) => {
    if (!min && !max) return null;
    if (min && max && min === max) return `$${min.toLocaleString()}`;
    if (min && max) return `$${min.toLocaleString()} - $${max.toLocaleString()}`;
    if (min) return `$${min.toLocaleString()}+`;
    if (max) return `Up to $${max.toLocaleString()}`;
    return null;
  };

  const salary = formatSalary(detail.job.salaryMin, detail.job.salaryMax);

  // Format blocked reason to remove leaked internal state
  const formatBlockedReason = (reason: string | null): string | null => {
    if (!reason) return null;
    // Remove double periods
    let cleaned = reason.replace(/\.\.+/g, '.');
    // Remove leaked state machine strings like "running, submitted, or needs its submission outcome checked"
    cleaned = cleaned.replace(/running, submitted, or needs its submission outcome checked\.\.?/gi, 'The application status could not be verified.');
    // Remove other internal state mentions
    cleaned = cleaned.replace(/This application is running, submitted, or needs its submission outcome checked\.\.?/gi, 'The application status could not be verified.');
    return cleaned.trim();
  };

  return (
    <>
      {/* Back link */}
      <div style={{ marginBottom: '1rem' }}>
        <Link href="/runs" className="btn ghost" style={{ fontSize: '.9rem', padding: '.4rem .8rem' }}>
          ← Applications
        </Link>
      </div>

      <div className="panel">
        <div className="spread">
          <div style={{ flex: 1, minWidth: 0 }}>
            <h2 style={{ marginBottom: '.4rem' }}>
              {detail.job.title === 'pending' ? 'Reading the posting…' :
               isSubmitted ? `Applied to ${detail.job.title}` : detail.job.title}
            </h2>
            <p className="sub" style={{ margin: 0, marginBottom: '.6rem' }}>
              {detail.job.company}
              {detail.job.location && detail.job.ats !== 'generic' && ` · ${detail.job.ats}`}
              {detail.job.ats === 'generic' && detail.job.location && ` · ${detail.job.location}`}
              {detail.job.ats !== 'generic' && (
                <span> · <a href={detail.job.url} target="_blank" rel="noreferrer">View posting</a></span>
              )}
            </p>

            {/* Job details */}
            <div className="row" style={{ gap: '1rem', flexWrap: 'wrap', fontSize: '.85rem', color: 'var(--text-dim)' }}>
              {detail.job.location && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '.3rem' }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/>
                    <circle cx="12" cy="10" r="3"/>
                  </svg>
                  {detail.job.location}
                </span>
              )}
              {salary && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '.3rem' }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect x="2" y="6" width="20" height="12" rx="2"/>
                    <circle cx="12" cy="12" r="2"/>
                    <path d="M6 12h.01M18 12h.01"/>
                  </svg>
                  {salary}
                </span>
              )}
              {detail.job.workMode && (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '.3rem' }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
                    <polyline points="9 22 9 12 15 12 15 22"/>
                  </svg>
                  {detail.job.workMode.replace('_', ' ')}
                </span>
              )}
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '.3rem' }}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <circle cx="12" cy="12" r="10"/>
                  <polyline points="12 6 12 12 16 14"/>
                </svg>
                Posted {new Date(detail.job.discoveredAt).toLocaleDateString()}
              </span>
            </div>
          </div>

          <div className="row" style={{ gap: '.5rem', alignItems: 'center', flex: 'none' }}>
            {isSubmitted && detail.submittedAt ? (
              <div style={{ textAlign: 'right' }}>
                <span className={`pill ${detail.status}`} style={{ fontSize: '1rem', padding: '.5rem 1rem', fontWeight: 600 }}>
                  Submitted
                </span>
                <div className="small muted" style={{ marginTop: '.3rem' }}>
                  {new Date(detail.submittedAt).toLocaleString()}
                </div>
              </div>
            ) : (
              <span className={`pill ${detail.status}`}>{detail.status.replace('_', ' ')}</span>
            )}

            {/* Marking as submitted is reconciliation: the API only accepts it
                for a run parked in NEEDS_HUMAN. Everywhere else the panel below
                (or the run prompt) is the action that applies. */}
            {detail.status === 'NEEDS_HUMAN' && (
              <button
                className="primary"
                onClick={async () => {
                  if (!window.confirm(`Mark ${detail.job.company} as submitted?`)) return;
                  setActionError(null);
                  try {
                    await api(`/api/applications/${id}/outcome`, {
                      method: 'POST',
                      body: JSON.stringify({ submitted: true }),
                    });
                    await refresh();
                  } catch (e) {
                    setActionError(friendlyError(e, { title: 'Could not mark it as submitted' }));
                  }
                }}
                style={{ fontSize: '.9rem', padding: '.5rem 1rem' }}
              >
                Mark as submitted
              </button>
            )}

            {canStart && (
              <button
                className="primary"
                onClick={async () => {
                  try {
                    setActionError(null);
                    await api(`/api/applications/${id}/start`, { method: 'POST' });
                    await refresh();
                  } catch (e) {
                    setActionError(friendlyError(e, { title: 'Could not start this run' }));
                  }
                }}
                style={{ fontSize: '.9rem', padding: '.5rem 1rem' }}
              >
                {detail.status === 'QUEUED' ? 'Run now' : 'Resume'}
              </button>
            )}

            {canCancel && (
              <button
                className="ghost"
                onClick={async () => {
                  if (!window.confirm('Cancel this application?')) return;
                  try {
                    setActionError(null);
                    await api(`/api/applications/${id}/cancel`, {
                      method: 'POST',
                    });
                    await refresh();
                  } catch (e) {
                    setActionError(friendlyError(e, { title: 'Could not cancel this run' }));
                  }
                }}
                style={{ fontSize: '.9rem', padding: '.5rem 1rem' }}
              >
                Cancel
              </button>
            )}

            {(detail.status === 'FAILED' || detail.status === 'CANCELLED') && (
              <button
                className="ghost"
                onClick={async () => {
                  if (!window.confirm('Start over from the beginning? This run\'s answers and log are cleared.')) return;
                  try {
                    setActionError(null);
                    await api(`/api/applications/${id}/restart`, { method: 'POST' });
                    await refresh();
                  } catch (e) {
                    setActionError(friendlyError(e, { title: 'Could not restart this run' }));
                  }
                }}
                style={{ fontSize: '.9rem', padding: '.5rem 1rem' }}
                title="Start fresh from the beginning, clearing this run's progress"
              >
                Restart
              </button>
            )}
          </div>
        </div>

        {/* Live status indicator */}
        {isRunning && (
          <div className="row" style={{ gap: '.5rem', alignItems: 'center', marginTop: '.8rem', padding: '.6rem .8rem', background: 'var(--panel-2)', borderRadius: '8px' }}>
            <div className="spin" style={{ width: '16px', height: '16px', border: '2px solid var(--accent)', borderTopColor: 'transparent', borderRadius: '50%' }}></div>
            <span style={{ fontSize: '.9rem', color: 'var(--text-dim)' }}>
              {detail.status === 'QUEUED' && 'Waiting to start…'}
              {detail.status === 'PREPARING' && 'Preparing application…'}
              {detail.status === 'FILLING' && 'Filling in the form…'}
              {detail.status === 'SUBMITTING' && 'Submitting…'}
              {detail.status === 'NEEDS_INPUT' && `${open.length} question${open.length === 1 ? '' : 's'} waiting for your input`}
              {detail.status === 'REVIEW' && 'Ready for your review'}
            </span>
            {lastEvent && (
              <span className="small muted" style={{ marginLeft: 'auto' }}>
                Last update {new Date(lastEvent.at).toLocaleTimeString()}
              </span>
            )}
          </div>
        )}

        {/* Connection health (the SSE stream), separate from worker health. */}
        {connection !== 'live' && (
          <div className={`notice ${connection === 'offline' ? 'bad' : ''}`} style={{ marginTop: '.9rem' }}>
            {connection === 'connecting' && 'Connecting to the live run stream…'}
            {connection === 'reconnecting' && 'Lost the live connection. Reconnecting automatically…'}
            {connection === 'offline' && 'Live updates are disconnected. Retrying… Refresh the page if this persists.'}
          </div>
        )}

        {/* Worker health (its database lease), separate from the connection. */}
        {runningStatus && worker && !worker.active && (
          <div className="notice bad" style={{ marginTop: '.9rem' }}>
            The application worker is not running. Start it with <code>pnpm dev:server</code> (or{' '}
            <code>pnpm --filter @ja/server worker</code>) and this run will pick up automatically.
          </div>
        )}

        {actionError && <div className="notice bad" style={{ marginTop: '.9rem' }}>{actionError}</div>}
        {/* NEEDS_HUMAN explains itself in its own panel below; saying it twice is noise. */}
        {/* Don't show blockedReason for SUBMITTED status unless it's a genuine unconfirmed state */}
        {detail.blockedReason && detail.status !== 'NEEDS_HUMAN' && !isSubmitted && (
          <div
            className={`notice ${detail.status === 'FAILED' ? 'bad' : ''}`}
            style={{ marginTop: '.9rem' }}
          >
            {formatBlockedReason(detail.blockedReason)}
          </div>
        )}
      </div>

      {detail.status === 'NEEDS_HUMAN' &&
        (handoff === 'WALL' ? (
          <WallPanel applicationId={id} detail={detail} onDone={refresh} />
        ) : handoff === 'CAPTCHA_ON_SUBMIT' ? (
          <div className="panel" style={{ borderColor: 'var(--warn-border)', background: 'var(--warn-soft)' }}>
            <h2>Solve the captcha in the browser</h2>
            <p className="sub" style={{ maxWidth: '44rem' }}>{detail.blockedReason}</p>
          </div>
        ) : handoff === 'UNCONFIRMED' ? (
          <OutcomePanel applicationId={id} detail={detail} onDone={refresh} />
        ) : (
          <StoppedPanel applicationId={id} detail={detail} setAside={handoff === 'SET_ASIDE'} tabOpen={tabOpen} onDone={refresh} />
        ))}

      {/* Questions waiting on this application, also when the run ended in
          FAILED or NEEDS_HUMAN: they are still answerable from the queue. */}
      {open.length > 0 && !isSubmitted && detail.status !== 'CANCELLED' && (closedOn === openKey ? (
        <div className="panel spread" style={{ alignItems: 'center' }}>
          <p className="sub" style={{ margin: 0 }}>
            {open.length} question{open.length === 1 ? '' : 's'} waiting for you.
            {detail.status === 'NEEDS_INPUT' && ' The run is paused until they are answered.'}
          </p>
          <button className="primary" onClick={() => setClosedOn(null)}>Answer</button>
        </div>
      ) : (
        <QuestionModal
          applicationId={id}
          questions={open}
          onDone={refresh}
          onClose={() => setClosedOn(openKey)}
        />
      ))}

      {detail.status === 'REVIEW' && <ReviewPanel applicationId={id} detail={detail} onDone={refresh} />}

      {detail.fieldPlan && detail.status !== 'REVIEW' && <FieldPlan plan={detail.fieldPlan} />}

      {detail.coverLetter && (
        <div className="panel">
          <h2>Cover letter</h2>
          <p className="sub">Written for this role from your resume and the job description.</p>
          <textarea readOnly value={detail.coverLetter} style={{ minHeight: '12rem' }} />
        </div>
      )}

      <div className="panel">
        <h2>Run log</h2>
        <div className="log application-log" ref={logRef} style={{ minHeight: '400px', maxHeight: '600px' }}>
          {events.map((e, i) => (
            <div className="line" key={i}>
              <span className="t">{new Date(e.at).toLocaleTimeString()}</span>
              <span className={`log-${e.type.toLowerCase()}`}>{e.message}</span>
            </div>
          ))}
          {events.length === 0 && (
            <div style={{ padding: '2rem', textAlign: 'center', color: 'var(--muted)' }}>
              {isRunning ? (
                <>
                  <div className="spin" style={{ width: '24px', height: '24px', border: '3px solid var(--accent)', borderTopColor: 'transparent', borderRadius: '50%', margin: '0 auto 1rem' }}></div>
                  <p>Starting up…</p>
                </>
              ) : (
                <p>No log entries yet. The application will start soon.</p>
              )}
            </div>
          )}
        </div>
      </div>

    </>
  );
}

/**
 * The popup. This is what happens when the system will not guess: it asks,
 * and keeps the answer for every future application (policy questions are
 * the opt-in exception). Answers submit through the shared grouped queue,
 * so other applications blocked on the same question are filled too.
 */
function QuestionModal({
  applicationId,
  questions,
  onDone,
  onClose,
}: {
  applicationId: string;
  questions: PendingQuestion[];
  onDone: () => void;
  onClose: () => void;
}) {
  const [values, setValues] = useState<Record<string, string | string[]>>(() =>
    Object.fromEntries(questions.map((q) => [q.id, initialValue(q)])),
  );
  const [remember, setRemember] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(questions.map((q) => [q.id, initialRemember(q)])),
  );
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(`/api/applications/${applicationId}/answers`, {
        method: 'POST',
        body: JSON.stringify({
          answers: questions.map((q) => ({
            questionId: q.id,
            fieldId: q.fieldId,
            value: values[q.id] ?? '',
            // Standard save; policy questions keep their explicit opt-in.
            remember: q.reason === 'POLICY' ? (remember[q.id] ?? false) : true,
          })),
        }),
      });
      onDone();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop">
      <form className="modal" onSubmit={submit}>
        <h2 style={{ margin: '0 0 .2rem' }}>
          {questions.length} question{questions.length === 1 ? '' : 's'} for you
        </h2>
        <p className="sub">
          These could not be answered from your profile or resume, so nothing was guessed. Your
          answers are saved and reused automatically next time.
        </p>

        {questions.map((q) => (
          <QuestionField
            key={q.id}
            q={q}
            value={values[q.id]}
            remember={remember[q.id] ?? false}
            onValue={(v) => setValues((s) => ({ ...s, [q.id]: v }))}
            onRemember={(r) => setRemember((s) => ({ ...s, [q.id]: r }))}
          />
        ))}

        {err && <div className="notice bad" style={{ margin: '.8rem 0' }}>{err}</div>}
        <div className="row" style={{ marginTop: '1rem' }}>
          <button className="primary" disabled={busy}>{busy ? 'Saving…' : 'Continue'}</button>
          <button
            type="button"
            className="ghost"
            disabled={busy}
            onClick={onClose}
            style={{ marginLeft: '.5rem' }}
          >
            Close
          </button>
        </div>
      </form>
    </div>
  );
}

/**
 * The run is stopped at something only a person can clear.
 *
 * A sign-in, an account, an emailed code, a captcha. The browser is still open
 * on that exact page and the wizard is still half-filled behind it — so the
 * useful thing here is not an error message but a button that says "done,
 * keep going".
 */
function WallPanel({
  applicationId,
  detail,
  onDone,
}: {
  applicationId: string;
  detail: { blockedReason: string | null };
  onDone: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function send(carryOn: boolean) {
    setBusy(carryOn ? 'go' : 'stop');
    setError(null);
    try {
      await api(`/api/applications/${applicationId}/continue`, {
        method: 'POST',
        body: JSON.stringify({ carryOn }),
      });
      onDone();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      className="panel"
      style={{ borderColor: 'var(--warn-border)', background: 'var(--warn-soft)' }}
    >
      <h2>Waiting for you in the browser</h2>
      <p className="sub" style={{ maxWidth: '44rem' }}>
        {detail.blockedReason ?? 'Something on the page needs a person.'}
      </p>
      <p className="small muted" style={{ maxWidth: '44rem' }}>
        Deal with it in the browser window that is already open — do not close it. The application
        is filled in behind that page and picks up from exactly where it stopped. Signing in is
        remembered, so you should only have to do it once per site.
      </p>
      {error && <div className="notice bad">{error}</div>}
      <div className="row" style={{ gap: '.5rem', marginTop: '.6rem' }}>
        <button className="primary" disabled={busy !== null} onClick={() => send(true)}>
          {busy === 'go' ? 'Continuing…' : "Done — carry on"}
        </button>
        <button className="danger" disabled={busy !== null} onClick={() => send(false)}>
          Cancel this application
        </button>
      </div>
    </div>
  );
}

/**
 * The run is over and nobody could see whether the submit landed.
 *
 * "Carry on" means nothing here - there is no paused run to carry on. The
 * only useful thing is for you to look, and tell us which it was.
 */
function OutcomePanel({
  applicationId,
  detail,
  onDone,
}: {
  applicationId: string;
  detail: AppDetail;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState<'yes' | 'no' | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function record(submitted: boolean) {
    setBusy(submitted ? 'yes' : 'no');
    setError(null);
    try {
      await api(`/api/applications/${applicationId}/outcome`, {
        method: 'POST',
        body: JSON.stringify({ submitted }),
      });
      onDone();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  // Older runs stored the whole page's text here; show only the first sentence.
  const reason = (detail.blockedReason ?? '').startsWith('Could not confirm')
    ? 'Submit was pressed but no confirmation appeared.'
    : detail.blockedReason;

  return (
    <div className="panel" style={{ borderColor: 'var(--warn-border)', background: 'var(--warn-soft)' }}>
      <h2>Did this application go through?</h2>
      <p className="sub" style={{ maxWidth: '44rem' }}>
        {reason ?? 'We could not tell whether the submit worked.'}
      </p>
      <p className="small muted" style={{ maxWidth: '44rem' }}>
        Look at the browser window, or check your email for a confirmation from{' '}
        {detail.job.company}. Then tell us which it was.{' '}
        <a href={detail.job.url} target="_blank" rel="noreferrer">Open the job page</a>
      </p>
      {error && <div className="notice bad">{error}</div>}
      <div className="row" style={{ gap: '.5rem', marginTop: '.6rem' }}>
        <button className="primary" disabled={busy !== null} onClick={() => record(true)}>
          {busy === 'yes' ? 'Saving…' : 'Yes, it was submitted'}
        </button>
        <button className="ghost" disabled={busy !== null} onClick={() => record(false)}>
          {busy === 'no' ? 'Saving…' : 'No, it didn’t go through'}
        </button>
      </div>
    </div>
  );
}

/** First sentence of a long diagnosis, with the rest behind a disclosure. */
function Reason({ text }: { text: string | null }) {
  if (!text) return null;
  const first = /^.{20,220}?[.!?](\s|$)/.exec(text)?.[0]?.trim() ?? text.slice(0, 220);
  const rest = text.slice(first.length).trim();
  return (
    <>
      <p className="sub" style={{ maxWidth: '44rem' }}>{first}</p>
      {rest && (
        <details className="small muted" style={{ maxWidth: '44rem', marginBottom: '.6rem' }}>
          <summary>Details</summary>
          <p style={{ wordBreak: 'break-word' }}>{rest}</p>
        </details>
      )}
    </>
  );
}

/**
 * The run is over and nothing was sent. Either autopilot left a filled form in
 * a tab for you (set aside), or the run stopped short of the form.
 *
 * "Try again" alone was the wrong answer to a set-aside: it re-runs into the
 * same captcha and sets it aside again. When the form is sitting there filled,
 * finishing it by hand is the quick way, so that comes first.
 */
function StoppedPanel({
  applicationId,
  detail,
  setAside,
  tabOpen,
  onDone,
}: {
  applicationId: string;
  detail: AppDetail;
  setAside: boolean;
  tabOpen: boolean;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState<'retry' | 'done' | 'drop' | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(kind: 'retry' | 'done' | 'drop') {
    setBusy(kind);
    setError(null);
    try {
      if (kind === 'retry') await api(`/api/applications/${applicationId}/start`, { method: 'POST' });
      else
        await api(`/api/applications/${applicationId}/outcome`, {
          method: 'POST',
          body: JSON.stringify({ submitted: kind === 'done' }),
        });
      onDone();
    } catch (e) {
      setError(friendlyError(e));
    } finally {
      setBusy(null);
    }
  }

  const reason = detail.blockedReason
    ?.replace(/^UNKNOWN:\s*/, '')
    .replace(/\s*Autopilot moved on to the next job\.$/, '') ?? null;
  const finishByHand = setAside && tabOpen;

  return (
    <div className="panel" style={{ borderColor: 'var(--warn-border)', background: 'var(--warn-soft)' }}>
      <h2>{setAside ? 'Set aside for you to finish' : 'This application stopped before submitting'}</h2>
      <Reason text={reason} />
      <p className="small muted" style={{ maxWidth: '44rem' }}>
        Nothing has been sent to {detail.job.company} yet.{' '}
        {tabOpen
          ? 'The browser tab it was working in is still open: finish it there and tell us, or run it again (that replaces the tab).'
          : 'The browser tab it was working in has closed, so run it again to refill the form.'}{' '}
        <a href={detail.job.url} target="_blank" rel="noreferrer">Open the job page</a>
      </p>
      {error && <div className="notice bad">{error}</div>}
      <div className="row" style={{ gap: '.5rem', marginTop: '.6rem' }}>
        {finishByHand && (
          <button className="primary" disabled={busy !== null} onClick={() => act('done')}>
            {busy === 'done' ? 'Saving…' : 'I submitted it in the browser'}
          </button>
        )}
        <button className={finishByHand ? 'ghost' : 'primary'} disabled={busy !== null} onClick={() => act('retry')}>
          {busy === 'retry' ? 'Starting…' : 'Run it again'}
        </button>
        <button className="ghost" disabled={busy !== null} onClick={() => act('drop')}>
          {busy === 'drop' ? 'Saving…' : 'Leave it'}
        </button>
      </div>
    </div>
  );
}

function ReviewPanel({
  applicationId,
  detail,
  onDone,
}: {
  applicationId: string;
  detail: AppDetail;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function decide(approved: boolean) {
    setBusy(true);
    setErr(null);
    try {
      await api(`/api/applications/${applicationId}/review`, {
        method: 'POST',
        body: JSON.stringify({ approved }),
      });
      onDone();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="panel"
      style={{ borderColor: 'var(--warn-border)', background: 'var(--warn-soft)' }}
    >
      <h2>Ready to submit</h2>
      <p className="sub">
        The form is filled and open in the browser. Check the values, deal with any captcha there,
        then approve.
      </p>
      {detail.fieldPlan && <FieldPlan plan={detail.fieldPlan} bare />}
      {err && <div className="notice bad" style={{ margin: '.8rem 0' }}>{err}</div>}
      <div className="row" style={{ marginTop: '1rem' }}>
        <button className="primary" disabled={busy} onClick={() => decide(true)}>Submit application</button>
        <button className="danger" disabled={busy} onClick={() => decide(false)}>Cancel</button>
      </div>
    </div>
  );
}

function FieldPlan({ plan, bare = false }: { plan: PlanRow[]; bare?: boolean }) {
  // Group related fields (e.g., radio button options) under their parent question
  // and collapse repeated skipped optional fields
  const groupedPlan = groupRelatedFields(plan);
  const { filledRows, skippedCount } = collapseSkippedFields(groupedPlan);

  const body = (
    <table>
      <thead>
        <tr><th>Field</th><th>Value</th><th>Where it came from</th></tr>
      </thead>
      <tbody>
        {filledRows.map((item, i) => (
          <tr key={i}>
            <td>{item.label}</td>
            <td style={{ maxWidth: '22rem' }}>
              {item.value === null || item.value === ''
                ? <span className="muted">— left blank</span>
                : Array.isArray(item.value) ? item.value.join(', ') : String(item.value)}
              {item.error && <div className="small" style={{ color: 'var(--bad)' }}>{item.error}</div>}
            </td>
            <td>
              <span className={`src ${item.source}`}>{item.source.replace('_', ' ')}</span>
              {item.rationale && <div className="muted small">{item.rationale}</div>}
            </td>
          </tr>
        ))}
        {skippedCount > 0 && (
          <tr>
            <td colSpan={3}>
              <details className="small muted">
                <summary style={{ cursor: 'pointer', padding: '0.5rem 0' }}>
                  {skippedCount} optional field{skippedCount === 1 ? '' : 's'} left blank
                </summary>
                <div style={{ paddingLeft: '1rem', marginTop: '0.5rem', color: 'var(--text-dim)' }}>
                  Optional, and nothing in your profile answers them, so they are left blank.
                </div>
              </details>
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );
  if (bare) return body;
  return (
    <div className="panel">
      <h2>What was filled in</h2>
      <p className="sub">Every value, and where it came from. This is the audit trail.</p>
      {body}
    </div>
  );
}

/**
 * Groups related fields (e.g., radio button options like pronouns) under a parent label.
 * Detects consecutive rows that appear to be options of the same question.
 */
function groupRelatedFields(plan: PlanRow[]): PlanRow[] {
  if (!plan || plan.length === 0) return [];

  const result: PlanRow[] = [];
  let i = 0;

  while (i < plan.length) {
    const current = plan[i];
    if (!current) {
      i++;
      continue;
    }

    // Check if this looks like the start of an option group
    // Criteria: consecutive rows with RADIO/CHECKBOX kind and short labels
    const optionGroupStart = i;
    let j = i + 1;

    // Look for consecutive rows that might be options
    while (j < plan.length) {
      const nextRow = plan[j];
      if (!nextRow || !isOptionLike(nextRow) || nextRow.kind !== current.kind) {
        break;
      }
      j++;
    }

    const groupSize = j - optionGroupStart;

    // If we have a group of 3+ options, treat them as a single question
    if (groupSize >= 3 && isOptionLike(current)) {
      // Infer a parent label from the context or use a generic one
      const parentLabel = inferParentLabel(plan.slice(optionGroupStart, j));

      // Find if any option was selected (has a non-null value)
      const selectedOption = plan.slice(optionGroupStart, j).find(p => p.value !== null && p.value !== '');

      result.push({
        label: parentLabel,
        value: selectedOption ? selectedOption.value : null,
        source: selectedOption ? selectedOption.source : 'SKIPPED',
        confidence: selectedOption ? selectedOption.confidence : 0,
        rationale: selectedOption ? selectedOption.rationale : 'Optional, and nothing in your profile answers it, so it is left blank.',
        filled: !!selectedOption,
        error: undefined,
      });

      i = j;
    } else {
      // Not a group, add as-is
      result.push(current);
      i++;
    }
  }

  return result;
}

/**
 * Checks if a row looks like an option (e.g., "He/him", "She/her")
 */
function isOptionLike(row: PlanRow): boolean {
  // Options are typically short (under 30 chars) and don't contain colons or question marks
  const isShort = row.label.length < 30;
  const noQuestionWords = !/\?|what|how|why|please|enter|provide/i.test(row.label);
  const isRadioButton = row.kind ? ['RADIO', 'CHECKBOX'].includes(row.kind) : false;
  return isShort && noQuestionWords && isRadioButton;
}

/**
 * Infers a parent label for a group of options
 */
function inferParentLabel(options: PlanRow[]): string {
  // Check if these look like pronoun options
  const pronounKeywords = ['he/him', 'she/her', 'they/them', 'prefer not to say', 'other'];
  const hasPronounOptions = options.some(o =>
    pronounKeywords.some(k => o.label.toLowerCase().includes(k))
  );

  if (hasPronounOptions) {
    return 'Pronouns';
  }

  // For other option groups, use the first option's label or a generic label
  // This is a fallback - ideally the data would include the parent question label
  return options[0]?.label || 'Options';
}

/**
 * Collapses repeated skipped optional fields into a single disclosure.
 * Returns the filled rows and the count of skipped fields.
 */
function collapseSkippedFields(plan: PlanRow[]): { filledRows: PlanRow[]; skippedCount: number } {
  const filledRows: PlanRow[] = [];
  let skippedCount = 0;

  for (const row of plan) {
    const isSkippedOptional = !row.filled && !row.required && row.source === 'SKIPPED';
    if (isSkippedOptional) {
      skippedCount++;
    } else {
      filledRows.push(row);
    }
  }

  return { filledRows, skippedCount };
}
