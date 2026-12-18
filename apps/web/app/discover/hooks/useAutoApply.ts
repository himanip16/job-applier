'use client';

import { useState } from 'react';
import { api, ApiError } from '../../../lib/api';
import type { ApplyPrefs } from '../components/ApplyPreferences';
import type { NoticeData } from '../components/Notice';
import type { ApplyBulkFailure, Lead } from '../types';
import { queryString, type View } from '../view';

/** The match score, in percent, that "Auto-apply" treats as good enough. */
export const AUTO_APPLY_MIN_MATCH = 70;

/**
 * One click must never queue an unbounded number of unattended submissions.
 * 50 is a batch a person can still plausibly mean, and the confirm dialog
 * names the exact count before anything is queued.
 */
export const BULK_APPLY_CAP = 50;

export interface ConfirmAutoApply {
  ids: string[];
  /** What the dialog titles itself with: "12 ticked jobs", "34 jobs at 70%+ match". */
  which: string;
  leads?: Lead[];
}

/**
 * Failures that re-ticking would not fix: the job already has a run, or it
 * needs a human. Everything else stays ticked so a retry is one click away.
 * The server sends a code for each failure; the wording is free to change.
 */
const NON_RETRYABLE = new Set(['ALREADY_APPLIED', 'IN_PROGRESS', 'NEEDS_HUMAN']);

export interface AutoApplyDeps {
  prefs: ApplyPrefs;
  /** Why auto-apply is off (setup not finished); undefined when it works. */
  applyBlock?: string;
  /** The list's current view; the good-matches scan applies its filters. */
  view: View;
  setNotice: (notice: NoticeData | null) => void;
  setLeadErrors: (errors: Record<string, string>) => void;
  setPicked: (ids: string[]) => void;
  reload: () => Promise<void>;
  setBusyAction: (action: string | null) => void;
}

export interface AutoApply {
  /** "Queuing 12 jobs…", while a batch is being queued; null otherwise. */
  applying: string | null;
  confirmAuto: ConfirmAutoApply | null;
  /** Fetch the ticked jobs and ask before queueing them. */
  askPicked: (ids: string[]) => void;
  /** Collect every 70%+ match in For you and ask before queueing. */
  askGoodMatches: () => Promise<void>;
  /** The dialog's confirm: queue the ids it was opened with. */
  confirm: () => void;
  cancel: () => void;
}

/**
 * Autopilot: collect the jobs to apply to, confirm in the page, then queue
 * them all for unattended submission.
 *
 * The server queues the lot in one request and works through them a few at
 * a time, so nothing here has to stay open once it returns.
 */
export function useAutoApply({
  prefs,
  applyBlock,
  view,
  setNotice,
  setLeadErrors,
  setPicked,
  reload,
  setBusyAction,
}: AutoApplyDeps): AutoApply {
  const [applying, setApplying] = useState<string | null>(null);
  const [confirmAuto, setConfirmAuto] = useState<ConfirmAutoApply | null>(null);

  function blocked(): boolean {
    if (!applyBlock) return false;
    setNotice({ type: 'bad', text: applyBlock });
    return true;
  }

  /** Read the ticked postings properly - exactly those, not the whole queue. */
  function askPicked(ids: string[]) {
    if (blocked()) return;
    const batch = ids.slice(0, BULK_APPLY_CAP);
    if (!batch.length) return;
    setBusyAction('collect');
    setNotice(null);
    // Fetch all picked leads from the server (not just current page)
    api<{ leads: Lead[] }>('/api/leads/by-ids', {
      method: 'POST',
      body: JSON.stringify({ ids: batch }),
    })
      .then((r) => {
        const allIds = r.leads.map((l) => l.id);
        const which =
          ids.length > BULK_APPLY_CAP
            ? `the first ${allIds.length} of ${ids.length} ticked jobs`
            : `${allIds.length} ticked job${allIds.length === 1 ? '' : 's'}`;
        setConfirmAuto({ ids: allIds, which, leads: r.leads });
      })
      .catch((e) => {
        const err = e as Error & { requestId?: string };
        const raw = err.requestId
          ? `Request ID: ${err.requestId}\n${err.message}`
          : err.message;
        setNotice({ type: 'bad', text: err.message, raw });
      })
      .finally(() => setBusyAction(null));
  }

  /**
   * Autopilot over the whole list: every job you have not acted on (For you)
   * whose match is at least AUTO_APPLY_MIN_MATCH, across all pages.
   *
   * The same eligibility rules shown in the list are applied.
   */
  async function askGoodMatches() {
    if (blocked()) return;
    setBusyAction('collect');
    setNotice(null);
    let leadsToApply: Lead[] = [];
    // The server's count of everything matching, so the cap note can say
    // "of N" rather than "of 50" when the slice hides the real total.
    let matchTotal = 0;
    const counted = new Set<string>();
    try {
      for (const status of ['NEW']) {
        for (let p = 1; ; p++) {
          // Apply the same filters as the list: excludeSenior, country, etc.
          const filterParams = queryString(
            { ...view, status, sort: 'score', dir: 'desc', minScore: String(AUTO_APPLY_MIN_MATCH), limit: 100 },
            p,
          );
          const r = await api<{ leads: Lead[]; pages: number; total: number }>(`/api/leads?${filterParams}`);
          if (p === 1) {
            matchTotal += r.total;
            counted.add(status);
          }
          leadsToApply.push(...r.leads);
          if (p >= r.pages) break;
          if (leadsToApply.length >= BULK_APPLY_CAP) break;
        }
        if (leadsToApply.length >= BULK_APPLY_CAP) break;
      }
      // A cap can stop the scan before a status reports its total; ask each
      // missing one for its count with a one-row page.
      for (const status of ['NEW']) {
        if (counted.has(status)) continue;
        const r = await api<{ total: number }>(
          `/api/leads?${queryString({ ...view, status, sort: 'score', dir: 'desc', minScore: String(AUTO_APPLY_MIN_MATCH), limit: 1 }, 1)}`,
        );
        matchTotal += r.total;
      }
      // Deduplicate by id to handle pagination over changing scores
      const uniqueLeads = new Map<string, Lead>();
      for (const lead of leadsToApply) {
        uniqueLeads.set(lead.id, lead);
      }
      leadsToApply = Array.from(uniqueLeads.values()).slice(0, BULK_APPLY_CAP);
    } catch (e) {
      setBusyAction(null);
      const err = e as Error & { requestId?: string };
      const raw = err.requestId
        ? `Request ID: ${err.requestId}\n${err.message}`
        : err.message;
      setNotice({ type: 'bad', text: err.message, raw });
      return;
    }
    setBusyAction(null);
    if (!leadsToApply.length) {
      setNotice({ type: 'info', text: `No jobs at ${AUTO_APPLY_MIN_MATCH}%+ match waiting to be applied to.` });
      return;
    }
    const ids = leadsToApply.map((l) => l.id);
    if (matchTotal > leadsToApply.length) {
      setNotice({
        type: 'info',
        text:
          `Applying to the first ${leadsToApply.length} of ${matchTotal} jobs at ` +
          `${AUTO_APPLY_MIN_MATCH}%+ match. Narrow your filters or search country to see more.`,
      });
    }
    setConfirmAuto({
      ids,
      which: `${ids.length} job${ids.length === 1 ? '' : 's'} at ${AUTO_APPLY_MIN_MATCH}%+ match`,
      leads: leadsToApply,
    });
  }

  /**
   * Ask first, in the page. window.confirm is not used: embedded browsers and
   * "block dialogs from this page" make it return false without showing
   * anything, and the button then silently does nothing.
   */
  function confirm() {
    const c = confirmAuto;
    if (!c) return;
    setConfirmAuto(null);
    void submit(c.ids);
  }

  function cancel() {
    setConfirmAuto(null);
  }

  async function submit(ids: string[]) {
    setNotice(null);
    setLeadErrors({});
    const options = {
      requiresReview: false,
      writeCoverLetter: prefs.writeCoverLetter,
      autoTailorResume: prefs.tailorResume,
    };
    let failed: Record<string, ApplyBulkFailure> = {};
    let atOnce: number | null = null;
    let alreadyInProgress = 0;
    setApplying(`Queuing ${ids.length} job${ids.length === 1 ? '' : 's'}…`);
    try {
      const r = await api<{ failed: ApplyBulkFailure[]; concurrency: number; waiting: number }>(
        '/api/leads/apply-bulk',
        { method: 'POST', body: JSON.stringify({ ...options, ids }) },
      );
      failed = Object.fromEntries(r.failed.map((f) => [f.id, f]));
      atOnce = r.concurrency;
      alreadyInProgress = r.waiting;
    } catch (e) {
      setApplying(null);
      const err = e as Error & { requestId?: string };
      const raw = err.requestId
        ? `Request ID: ${err.requestId}\n${err.message}`
        : err.message;
      setNotice({
        type: 'bad',
        text:
          e instanceof ApiError && e.status === 404
            ? 'Bulk apply endpoint not available. Please update the server.'
            : err.message,
        raw,
      });
      return;
    }
    setApplying(null);
    const failedIds = Object.keys(failed);
    setLeadErrors(Object.fromEntries(failedIds.map((id) => [id, failed[id]?.error ?? 'Could not queue it.'])));
    // Keep only genuinely retryable failures selected: the ones that need a
    // human, are already running, or were already submitted would just fail
    // the same way again.
    const retryableIds = failedIds.filter((id) => !NON_RETRYABLE.has(failed[id]?.code ?? ''));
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
    setNotice({ type: 'good', text: parts.join(' ') });
    try {
      await reload();
    } catch (e) {
      const err = e as Error & { requestId?: string };
      const raw = err.requestId
        ? `Request ID: ${err.requestId}\n${err.message}`
        : err.message;
      setNotice({ type: 'bad', title: 'Queued, but the list could not refresh', text: err.message, raw });
    }
  }

  return { applying, confirmAuto, askPicked, askGoodMatches, confirm, cancel };
}
