'use client';

import { useState } from 'react';
import { api } from '../../../lib/api';
import { friendlyError } from '../../../lib/errors';

type Status = 'ALL' | 'NEW' | 'SHORTLISTED' | 'REJECTED' | 'APPLIED' | 'EXPIRED';
type AppStatus = 'ALL' | 'QUEUED' | 'PREPARING' | 'FILLING' | 'NEEDS_INPUT' | 'NEEDS_HUMAN' | 'REVIEW' | 'SUBMITTING' | 'SUBMITTED' | 'FAILED' | 'CANCELLED';

interface LeadOutcome {
  deleted: number;
  byStatus: Record<string, number>;
  samples: string[];
}

interface JobOutcome {
  checked: number;
  closed: number;
  deleted: number;
  unknown: number;
  errors: number;
  closedJobs: Array<{
    jobId: string;
    url: string;
    company: string;
    title: string;
    reason: string;
  }>;
  errorMessages: string[];
}

type CleanupMode = 'leads' | 'jobs';

/**
 * Delete old or low-scoring jobs, or remove jobs that are 404/closed.
 *
 * Always previews first: the delete button only appears once you have seen
 * how many would go and a few of their titles, and it deletes exactly what
 * the preview counted.
 */
export function CleanupDialog({ onClose, onDone }: { onClose: () => void; onDone: (message: string) => void }) {
  const [mode, setMode] = useState<CleanupMode>('leads');
  const [olderThanDays, setOlderThanDays] = useState(20);
  const [status, setStatus] = useState<Status>('ALL');
  const [appStatus, setAppStatus] = useState<AppStatus>('ALL');
  const [maxScore, setMaxScore] = useState(40);
  const [quickScoreOnly, setQuickScoreOnly] = useState(false);
  const [limit, setLimit] = useState(100);
  const [leadPreview, setLeadPreview] = useState<LeadOutcome | null>(null);
  const [jobPreview, setJobPreview] = useState<JobOutcome | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Any change to the criteria makes the old preview a lie.
  const edit = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setLeadPreview(null);
    setJobPreview(null);
  };

  async function send(dryRun: boolean) {
    setBusy(true);
    setError(null);
    try {
      if (mode === 'leads') {
        const result = await api<LeadOutcome>('/api/leads/cleanup', {
          method: 'POST',
          body: JSON.stringify({ olderThanDays, status, maxScore, quickScoreOnly, dryRun }),
        });
        if (dryRun) setLeadPreview(result);
        else onDone(`Deleted ${result.deleted} lead${result.deleted === 1 ? '' : 's'}.`);
      } else {
        const result = await api<JobOutcome>('/api/cleanup/jobs', {
          method: 'POST',
          body: JSON.stringify({ olderThanDays, applicationStatus: appStatus, limit, dryRun }),
        });
        if (dryRun) setJobPreview(result);
        else onDone(`Deleted ${result.deleted} job${result.deleted === 1 ? '' : 's'}.`);
      }
    } catch (e) {
      setError(friendlyError(e, { title: "Couldn't clean up" }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2 style={{ margin: '0 0 .2rem' }}>Clean up</h2>
        <p className="sub">
          {mode === 'leads'
            ? 'Delete leads that are both older and lower-scoring than you choose. You see the count before anything goes.'
            : 'Check job URLs and remove jobs that are 404, closed, or expired. You see the count before anything goes.'}
        </p>

        {/* Mode tabs */}
        <div className="row" style={{ marginBottom: '.8rem', gap: '.3rem' }}>
          <button
            className={mode === 'leads' ? 'primary' : ''}
            onClick={() => {
              setMode('leads');
              setLeadPreview(null);
              setJobPreview(null);
            }}
          >
            Old leads
          </button>
          <button
            className={mode === 'jobs' ? 'primary' : ''}
            onClick={() => {
              setMode('jobs');
              setLeadPreview(null);
              setJobPreview(null);
            }}
          >
            404/Closed jobs
          </button>
        </div>

        <label className="field">
          <span>Older than (days)</span>
          <input
            type="number"
            min={1}
            max={365}
            value={olderThanDays}
            onChange={(e) => edit(setOlderThanDays)(Number(e.target.value) || 1)}
          />
        </label>

        {mode === 'leads' ? (
          <>
            <label className="field">
              <span>Status</span>
              <select value={status} onChange={(e) => edit(setStatus)(e.target.value as Status)}>
                <option value="ALL">All statuses</option>
                <option value="NEW">New</option>
                <option value="SHORTLISTED">Saved</option>
                <option value="REJECTED">Dismissed</option>
                <option value="APPLIED">Applied</option>
                <option value="EXPIRED">Expired</option>
              </select>
            </label>
            <label className="field">
              <span>Match below</span>
              <input
                type="number"
                min={0}
                max={100}
                value={maxScore}
                onChange={(e) => edit(setMaxScore)(Number(e.target.value) || 0)}
              />
            </label>
            <label className="row small muted" style={{ gap: '.35rem', marginBottom: '.8rem' }}>
              <input type="checkbox" checked={quickScoreOnly} onChange={(e) => edit(setQuickScoreOnly)(e.target.checked)} />
              Only jobs that were never read in full
            </label>
          </>
        ) : (
          <>
            <label className="field">
              <span>Application status</span>
              <select value={appStatus} onChange={(e) => edit(setAppStatus)(e.target.value as AppStatus)}>
                <option value="ALL">All statuses</option>
                <option value="QUEUED">Queued</option>
                <option value="PREPARING">Preparing</option>
                <option value="FILLING">Filling</option>
                <option value="NEEDS_INPUT">Needs input</option>
                <option value="NEEDS_HUMAN">Needs human</option>
                <option value="REVIEW">Review</option>
                <option value="SUBMITTING">Submitting</option>
                <option value="SUBMITTED">Submitted</option>
                <option value="FAILED">Failed</option>
                <option value="CANCELLED">Cancelled</option>
              </select>
            </label>
            <label className="field">
              <span>Max jobs to check</span>
              <input
                type="number"
                min={1}
                max={1000}
                value={limit}
                onChange={(e) => edit(setLimit)(Number(e.target.value) || 1)}
              />
            </label>
          </>
        )}

        {mode === 'leads' && leadPreview && (
          <div className="notice" style={{ marginBottom: '.8rem' }}>
            <strong>{leadPreview.deleted} lead{leadPreview.deleted === 1 ? '' : 's'} would be deleted.</strong>
            {Object.keys(leadPreview.byStatus).length > 0 && (
              <div className="small muted">
                {Object.entries(leadPreview.byStatus).map(([s, c]) => `${s}: ${c}`).join(', ')}
              </div>
            )}
            {leadPreview.samples.length > 0 && (
              <ul className="small muted" style={{ margin: '.3rem 0 0 1.2rem' }}>
                {leadPreview.samples.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {mode === 'jobs' && jobPreview && (
          <div className="notice" style={{ marginBottom: '.8rem' }}>
            <strong>{jobPreview.closed} job{jobPreview.closed === 1 ? '' : 's'} are closed (404 or expired).</strong>
            <div className="small muted">
              Checked: {jobPreview.checked} | Unknown: {jobPreview.unknown} | Errors: {jobPreview.errors}
            </div>
            {jobPreview.closedJobs.length > 0 && (
              <ul className="small muted" style={{ margin: '.3rem 0 0 1.2rem' }}>
                {jobPreview.closedJobs.slice(0, 5).map((job, i) => (
                  <li key={i}>
                    {job.company}: {job.title}
                  </li>
                ))}
                {jobPreview.closedJobs.length > 5 && <li>... and {jobPreview.closedJobs.length - 5} more</li>}
              </ul>
            )}
          </div>
        )}

        {error && <div className="notice bad" style={{ marginBottom: '.8rem' }}>{error}</div>}

        <div className="row">
          {mode === 'leads' && leadPreview && leadPreview.deleted > 0 ? (
            <button className="primary" disabled={busy} onClick={() => send(false)}>
              {busy ? 'Deleting…' : `Delete ${leadPreview.deleted}`}
            </button>
          ) : mode === 'jobs' && jobPreview && jobPreview.closed > 0 ? (
            <button className="primary" disabled={busy} onClick={() => send(false)}>
              {busy ? 'Deleting…' : `Delete ${jobPreview.closed}`}
            </button>
          ) : (
            <button className="primary" disabled={busy} onClick={() => send(true)}>
              {busy ? 'Checking…' : 'Preview'}
            </button>
          )}
          <button onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}
