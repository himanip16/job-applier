'use client';

import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import {
  QuestionField,
  initialRemember,
  initialValue,
  isAnswered,
  type AnswerValue,
  type PendingQuestion,
} from './QuestionField';

interface Group {
  applicationId: string;
  /** Still waiting on these answers; otherwise the run has ended and answering puts it back in the queue. */
  live: boolean;
  title: string;
  company: string;
  questions: PendingQuestion[];
}

/**
 * Every open question, from every run, in one place.
 *
 * Runs ask independently, and auto-apply sets each one aside and moves on, so
 * questions pile up across jobs. Answering them one run page at a time is the
 * babysitting this is meant to remove: here they are grouped under their job,
 * and one press sends every job whose required questions are answered. Jobs
 * left incomplete stay in the list for later.
 *
 * A run parked on its questions carries on once answered. One that has
 * already ended - set aside by auto-apply, or its tab closed - goes back in
 * the queue with the answers, and remembered ones go to the answer bank
 * either way.
 */
export function AllQuestions({
  onClose,
  auto = false,
}: {
  onClose: () => void;
  /** Opened by itself rather than by you: an empty list then closes instead of showing nothing. */
  auto?: boolean;
}) {
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [values, setValues] = useState<Record<string, AnswerValue>>({});
  const [remember, setRemember] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [failedJobs, setFailedJobs] = useState<Array<{ job: string; error: string; applicationId: string }>>([]);
  const [showCloseConfirm, setShowCloseConfirm] = useState(false);
  const [initialValues, setInitialValues] = useState<Record<string, AnswerValue>>({});
  const modalRef = useRef<HTMLDivElement>(null);
  const previousActiveElement = useRef<HTMLElement | null>(null);
  /** The job whose questions are showing; null shows every job as a card. */
  const [openId, setOpenId] = useState<string | null>(null);

  /** Returns how many jobs still have questions. */
  async function load(): Promise<number> {
    const { applications } = await api<{
      applications: { id: string; status: string; _count: { pending: number } }[];
    }>('/api/applications');
    // Not SUBMITTED or CANCELLED: questions there are history, not something to answer.
    const waiting = applications.filter((a) => a._count.pending > 0 && !['SUBMITTED', 'CANCELLED'].includes(a.status));
    const details = await Promise.all(
      waiting.map((a) =>
        api<{ application: { id: string; status: string; job: { title: string; company: string }; pending: PendingQuestion[] } }>(
          `/api/applications/${a.id}`,
        ).catch(() => null),
      ),
    );
    const next = details.flatMap((d) => {
      const open = d?.application.pending.filter((q) => !q.answeredAt) ?? [];
      return d && open.length
        ? [{
            applicationId: d.application.id,
            live: d.application.status === 'NEEDS_INPUT',
            title: d.application.job.title,
            company: d.application.job.company,
            questions: open,
          }]
        : [];
    });
    // Keep whatever was already typed; only fill in questions seen for the first time.
    const all = next.flatMap((g) => g.questions);
    setValues((v) => ({ ...Object.fromEntries(all.map((q) => [q.id, initialValue(q)])), ...v }));
    setRemember((r) => ({ ...Object.fromEntries(all.map((q) => [q.id, initialRemember(q)])), ...r }));
    setGroups(next);
    setOpenId((id) => (id && next.some((g) => g.applicationId === id) ? id : null));
    setInitialValues((v) => ({ ...Object.fromEntries(all.map((q) => [q.id, initialValue(q)])), ...v }));
    return next.length;
  }

  useEffect(() => {
    load()
      .then((n) => {
        // The questions that triggered it were answered elsewhere, or belong to
        // a run this account cannot open. An empty popup is just noise.
        if (auto && n === 0) onClose();
      })
      .catch((e) => setErr((e as Error).message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const complete = (g: Group) => g.questions.every((q) => !q.required || isAnswered(values[q.id]));

  const requiredLeft = (g: Group) => g.questions.filter((q) => q.required && !isAnswered(values[q.id])).length;

  /** Retry a single failed job */
  async function retryFailedJob(applicationId: string) {
    const job = groups?.find((g) => g.applicationId === applicationId);
    if (!job) return;
    setFailedJobs((prev) => prev.filter((f) => f.applicationId !== applicationId));
    await send([job]);
  }

  /** Check if there are unsaved answers */
  function hasUnsavedChanges(): boolean {
    if (!groups) return false;
    for (const g of groups) {
      for (const q of g.questions) {
        if (JSON.stringify(values[q.id]) !== JSON.stringify(initialValues[q.id])) return true;
      }
    }
    return false;
  }

  /** Handle close with confirmation if there are unsaved changes */
  function handleClose() {
    if (busy) return; // Prevent closing during submission
    if (hasUnsavedChanges()) {
      setShowCloseConfirm(true);
    } else {
      onClose();
    }
  }

  /** Sends every ready job in `pool`: all of them from the card grid, or just the open one. */
  async function send(pool: Group[]) {
    const ready = pool.filter(complete);
    if (!ready.length) {
      setErr(pool.length === 1
        ? 'Answer every required (*) question for this job first.'
        : 'Answer every required (*) question for at least one job first.');
      return;
    }
    setBusy(true);
    setErr(null);
    setNote(null);
    setFailedJobs([]);
    const failed: Array<{ job: string; error: string; applicationId: string }> = [];
    let requeued = 0;
    await Promise.all(
      ready.map((g) =>
        api<{ resumed?: 'elsewhere' | 'restarted' | 'waiting' }>(`/api/applications/${g.applicationId}/answers`, {
          method: 'POST',
          body: JSON.stringify({
            answers: g.questions.map((q) => ({
              questionId: q.id,
              fieldId: q.fieldId,
              value: values[q.id] ?? '',
              remember: remember[q.id] ?? false,
            })),
          }),
        })
          .then((r) => { if (r.resumed === 'restarted') requeued++; })
          .catch((e) => failed.push({ job: `${g.title} — ${g.company}`, error: (e as Error).message, applicationId: g.applicationId })),
      ),
    );
    const sentOk = ready.filter((g) => !failed.find((f) => f.job === `${g.title} — ${g.company}`));
    const resumed = sentOk.length - requeued;
    if (failed.length) {
      setFailedJobs(failed);
      setErr(`Could not send: ${failed.map((f) => f.job).join(', ')}.`);
    }
    const remaining = await load().catch(() => -1);
    const left = remaining === -1 ? groups!.length - ready.length : remaining;
    setNote(
      [
        resumed && `${resumed} job${resumed === 1 ? '' : 's'} carrying on with your answers.`,
        requeued && `${requeued} ended run${requeued === 1 ? '' : 's'} back in the queue with your answers.`,
        left && `${left} still need${left === 1 ? 's' : ''} answers.`,
      ].filter(Boolean).join(' '),
    );
    // Update initial values after successful send to avoid unsaved changes prompt
    setInitialValues(values);
    setBusy(false);
    // Everything answered: show what happened for a moment, then get out of the way.
    if (remaining === 0 && !failed.length) setTimeout(onClose, 2500);
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!groups) return;
    void send(open ? [open] : groups);
  }

  const total = groups?.reduce((n, g) => n + g.questions.length, 0) ?? 0;
  const open = groups?.find((g) => g.applicationId === openId) ?? null;
  const readyCount = groups?.filter(complete).length ?? 0;

  // Handle escape key and focus management
  useEffect(() => {
    // Save the previously focused element
    previousActiveElement.current = document.activeElement as HTMLElement;

    // Focus the modal when it opens
    if (modalRef.current) {
      modalRef.current.focus();
    }

    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        handleClose();
      }
    };

    // Focus trap within the modal
    const handleTab = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return;

      if (!modalRef.current) return;

      const focusableElements = modalRef.current.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
      );
      const firstElement = focusableElements[0] as HTMLElement;
      const lastElement = focusableElements[focusableElements.length - 1] as HTMLElement;

      if (e.shiftKey) {
        if (document.activeElement === firstElement) {
          e.preventDefault();
          lastElement.focus();
        }
      } else {
        if (document.activeElement === lastElement) {
          e.preventDefault();
          firstElement.focus();
        }
      }
    };

    window.addEventListener('keydown', handleEscape);
    window.addEventListener('keydown', handleTab);

    return () => {
      window.removeEventListener('keydown', handleEscape);
      window.removeEventListener('keydown', handleTab);
      // Restore focus when modal closes
      if (previousActiveElement.current) {
        previousActiveElement.current.focus();
      }
    };
  }, [values, initialValues, groups, busy]);

  return (
    <div className="modal-backdrop" onClick={handleClose}>
      <form className={`modal ${open ? '' : 'modal-wide'}`} onSubmit={submit} onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <h2 style={{ margin: '0 0 .2rem' }}>
          {groups === null
            ? 'Loading questions…'
            : total
              ? `${total} question${total === 1 ? '' : 's'} across ${groups.length} job${groups.length === 1 ? '' : 's'}`
              : note
                ? 'All answered'
                : 'No questions waiting'}
        </h2>
        {total > 0 && <p className="sub">
          These could not be answered from your profile or resume, so nothing was guessed. Answer what you
          can: open a job, fill in its questions, and send it on. Jobs left unanswered wait here.
        </p>}

        {note && <div className="notice good" style={{ margin: '.6rem 0' }}>{note}</div>}

        {failedJobs.length > 0 && (
          <div className="notice bad" style={{ margin: '.6rem 0' }}>
            <div style={{ marginBottom: '.4rem' }}>
              <strong>Failed to send answers for:</strong>
            </div>
            {failedJobs.map((f, i) => (
              <div key={i} style={{ marginBottom: '.4rem', padding: '.4rem', background: 'rgba(255,255,255,0.1)', borderRadius: '4px' }}>
                <div>{f.job}</div>
                <div className="small muted" style={{ marginTop: '.2rem' }}>{f.error}</div>
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => retryFailedJob(f.applicationId)}
                  style={{ marginTop: '.2rem' }}
                >
                  Retry
                </button>
              </div>
            ))}
            <button
              type="button"
              className="ghost small"
              onClick={() => { setFailedJobs([]); setErr(null); }}
              style={{ marginTop: '.4rem' }}
            >
              Dismiss
            </button>
          </div>
        )}

        {open ? (
          <section>
            <button type="button" className="ghost small" onClick={() => { setOpenId(null); setErr(null); }} style={{ marginBottom: '.6rem' }}>
              ← All jobs
            </button>
            <div className="spread" style={{ gap: '.6rem', marginBottom: '.2rem' }}>
              <div style={{ minWidth: 0 }}>
                <strong>{open.company}</strong>
                <div className="muted small">{open.title}</div>
              </div>
              <span className="row small" style={{ gap: '.6rem', flex: 'none' }}>
                <StatusChip g={open} left={requiredLeft(open)} />
                <a href={`/applications/${open.applicationId}`} className="muted">open run</a>
              </span>
            </div>
            {open.questions.map((q) => (
              <QuestionField
                key={q.id}
                q={q}
                value={values[q.id]}
                remember={remember[q.id] ?? false}
                onValue={(v) => setValues((s) => ({ ...s, [q.id]: v }))}
                onRemember={(r) => setRemember((s) => ({ ...s, [q.id]: r }))}
              />
            ))}
          </section>
        ) : (
          groups && groups.length > 0 && (
            <div className="qcards">
              {groups.map((g) => {
                const left = requiredLeft(g);
                return (
                  <button
                    type="button"
                    key={g.applicationId}
                    className={`qcard ${complete(g) ? 'ready' : ''}`}
                    onClick={() => { setOpenId(g.applicationId); setErr(null); }}
                  >
                    <span className="qcard-head">
                      <strong>{g.company}</strong>
                      <StatusChip g={g} left={left} />
                    </span>
                    <span className="qcard-title">{g.title}</span>
                    <span className="qcard-labels">
                      {g.questions.slice(0, 3).map((q) => (
                        <span key={q.id} className={isAnswered(values[q.id]) ? 'done' : ''}>{q.rawLabel}</span>
                      ))}
                      {g.questions.length > 3 && <span className="more">+{g.questions.length - 3} more</span>}
                    </span>
                    <span className="qcard-foot">
                      {g.questions.length} question{g.questions.length === 1 ? '' : 's'}
                      {!g.live && <span title="This run has ended. Answering puts it back in the queue."> · Paused – will restart</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          )
        )}

        {err && failedJobs.length === 0 && <div className="notice bad" style={{ margin: '.8rem 0' }}>{err}</div>}
        <div className="row" style={{ marginTop: '1rem' }}>
          {open ? (
            <>
              <button className="primary" disabled={busy || !complete(open)}>
                {busy ? 'Sending…' : 'Send answers for this job'}
              </button>
              <button type="button" className="ghost" disabled={busy} onClick={() => { setOpenId(null); setErr(null); }}>
                Back to all jobs
              </button>
            </>
          ) : (
            <>
              {total > 0 && (
                <button className="primary" disabled={busy || readyCount === 0}>
                  {busy ? 'Sending…' : `Send answers for ${readyCount} ready job${readyCount === 1 ? '' : 's'}`}
                </button>
              )}
              <button type="button" className="ghost" disabled={busy} onClick={handleClose}>
                {total ? 'Later' : 'Close'}
              </button>
            </>
          )}
        </div>
      </form>

      {showCloseConfirm && (
        <div className="modal-backdrop" onClick={() => setShowCloseConfirm(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
            <h3>Unsaved answers</h3>
            <p>You have unsaved answers. Are you sure you want to close?</p>
            <div className="row" style={{ marginTop: '1rem' }}>
              <button className="primary" onClick={() => { setShowCloseConfirm(false); onClose(); }}>
                Close anyway
              </button>
              <button type="button" className="ghost" onClick={() => setShowCloseConfirm(false)}>
                Keep editing
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function StatusChip({ g, left }: { g: Group; left: number }) {
  if (left === 0) {
    return <span className="qchip good">Ready to submit</span>;
  }
  return <span className="qchip">{left} answer{left === 1 ? '' : 's'} needed</span>;
}
