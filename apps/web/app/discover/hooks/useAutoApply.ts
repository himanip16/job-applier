'use client';

import { useState, type Dispatch, type SetStateAction } from 'react';
import { api, ApiError } from '../../../lib/api';
import { describeError } from '../../../lib/errors';
import type { ApplyPrefs } from '../components/ApplyPreferences';
import type { NoticeData } from '../components/Notice';
import type { ApplyBulkFailure, Lead } from '../types';
import { queryString, type View } from '../view';

/** The match score, in percent, that "Auto-apply" treats as good enough. */
export const AUTO_APPLY_MIN_MATCH = 70;

/**
 * The most one bulk apply queues - the server's own cap on
 * /api/leads/apply-bulk. Selecting more is allowed; the bar and the confirm
 * dialog say that only the first `cap` go out and the rest stay selected.
 */
export const BULK_APPLY_CAP = 500;

/** /api/leads/by-ids takes at most this many ids per request. */
const BY_IDS_CHUNK = 200;

export interface ConfirmAutoApply {
  ids: string[];
  /** What the dialog titles itself with: "12 ticked jobs", "34 jobs at 70%+ match". */
  which: string;
  leads?: Lead[];
  /** How many ticked jobs the cap leaves out; they stay selected after. */
  overCap?: number;
}

export interface AutoApplyDeps {
  prefs: ApplyPrefs;
  /** Why auto-apply is off (setup not finished); undefined when it works. */
  applyBlock?: string;
  /** The list's current view; the good-matches scan applies its filters. */
  view: View;
  setNotice: (notice: NoticeData | null) => void;
  setLeadErrors: (errors: Record<string, string>) => void;
  setPicked: Dispatch<SetStateAction<Set<string>>>;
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
    // by-ids has its own, smaller cap: fetch the batch in chunks.
    const chunks: string[][] = [];
    for (let i = 0; i < batch.length; i += BY_IDS_CHUNK) chunks.push(batch.slice(i, i + BY_IDS_CHUNK));
    Promise.all(
      chunks.map((chunk) =>
        api<{ leads: Lead[] }>('/api/leads/by-ids', {
          method: 'POST',
          body: JSON.stringify({ ids: chunk }),
        }),
      ),
    )
      .then((pages) => {
        const leads = pages.flatMap((r) => r.leads);
        const allIds = leads.map((l) => l.id);
        const which =
          ids.length > BULK_APPLY_CAP
            ? `the first ${allIds.length} of ${ids.length} ticked jobs`
            : `${allIds.length} ticked job${allIds.length === 1 ? '' : 's'}`;
        setConfirmAuto({
          ids: allIds,
          which,
          leads,
          overCap: Math.max(0, ids.length - allIds.length) || undefined,
        });
      })
      .catch((e) => {
        const described = describeError(e);
        setNotice({ type: 'bad', title: described.title, text: described.detail, raw: described.raw });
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
      const described = describeError(e);
      setNotice({ type: 'bad', title: described.title, text: described.detail, raw: described.raw });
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
    let queuedIds = new Set<string>();
    let atOnce: number | null = null;
    setApplying(`Queuing ${ids.length} job${ids.length === 1 ? '' : 's'}…`);
    try {
      const r = await api<{
        queued: { id: string; applicationId: string }[];
        failed: ApplyBulkFailure[];
        concurrency: number;
        waiting: number;
      }>('/api/leads/apply-bulk', { method: 'POST', body: JSON.stringify({ ...options, ids }) });
      failed = Object.fromEntries(r.failed.map((f) => [f.id, f]));
      queuedIds = new Set(r.queued.map((q) => q.id));
      atOnce = r.concurrency;
    } catch (e) {
      setApplying(null);
      const described = describeError(e);
      setNotice({
        type: 'bad',
        title: described.title,
        text:
          e instanceof ApiError && e.status === 404
            ? 'Bulk apply is not available on this server. Update it and try again.'
            : described.detail,
        raw: described.raw,
      });
      return;
    }
    setApplying(null);
    const failedIds = Object.keys(failed);
    setLeadErrors(Object.fromEntries(failedIds.map((id) => [id, failed[id]?.error ?? 'Could not queue it.'])));
    // Clear what was queued; keep what was skipped or failed ticked, so a
    // retry is one click. Ids the cap left out were never sent and stay too.
    setPicked((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.delete(id);
      for (const id of ids) if (!queuedIds.has(id)) next.add(id);
      return next;
    });
    const ok = queuedIds.size;
    const skipped = ids.length - ok - failedIds.length;
    // Build the message from actual counts
    const parts: string[] = [];
    if (ok > 0) {
      parts.push(`Queued ${ok} job${ok === 1 ? '' : 's'} for auto-apply.`);
      if (atOnce) parts.push(`${atOnce} run at a time.`);
      parts.push('You can leave this page. Follow along on Runs.');
    }
    if (skipped > 0) {
      parts.push(`${skipped} already in progress or skipped.`);
    }
    if (failedIds.length > 0) {
      // Some of these rows may be off-page or gone entirely, so the reasons
      // are also summarized here, not only shown on the rows.
      const reasons = [...new Set(failedIds.map((id) => failed[id]?.error).filter(Boolean))].slice(0, 3);
      parts.push(
        `${failedIds.length} could not be queued${reasons.length ? ` (${reasons.join('; ')})` : ''} — they stay selected.`,
      );
    }
    setNotice({ type: 'good', text: parts.join(' ') });
    try {
      await reload();
    } catch (e) {
      const described = describeError(e);
      setNotice({ type: 'bad', title: 'Queued, but the list could not refresh', text: described.detail, raw: described.raw });
    }
  }

  return { applying, confirmAuto, askPicked, askGoodMatches, confirm, cancel };
}
