'use client';

import type { ReactNode } from 'react';

/**
 * Everything you can do with the ticked rows, and the honest state of the
 * selection: how many, how many are actually eligible, what a filter is
 * hiding, and whether the queue cap will cut it.
 *
 * The page's header checkbox owns select-all-on-page; this bar only appears
 * once something is selected.
 */
export function SelectionBar({
  pickedCount,
  eligibleCount,
  eligibilityExact,
  max,
  cap,
  busy,
  onClear,
  onRescore,
  rescoreDisabledReason,
  applying,
  onAutoApply,
  autoApplyDisabledReason,
  applyPreferences,
  matchingTotal,
  allPicked,
  allMatchingSelected,
  pageCount,
  onSelectAllMatching,
  selectingAll,
  hiddenCount,
  hiddenExact,
  onClearHidden,
}: {
  pickedCount: number;
  /** How many of the selected can be queued for a run, as far as we know. */
  eligibleCount: number;
  /** False while some selected rows have no known status yet. */
  eligibilityExact: boolean;
  max: number;
  /** The most one bulk apply queues. */
  cap: number;
  busy: boolean;
  onClear: () => void;
  onRescore: () => void;
  /** Why Rescore is off (no model key yet); undefined when it works. */
  rescoreDisabledReason?: string;
  /** "Queuing 12 jobs…", while a batch is being queued; null otherwise. */
  applying: string | null;
  onAutoApply: () => void;
  /** Why Auto-apply is off (setup not finished); undefined when it works. */
  autoApplyDisabledReason?: string;
  /** The settings behind Apply, shown next to the button they change. */
  applyPreferences?: ReactNode;
  /** How many jobs match the current filter in total. */
  matchingTotal: number;
  /** Whether every row on the page is ticked. */
  allPicked: boolean;
  /** Whether every id behind the filter (up to the cap) is already ticked. */
  allMatchingSelected: boolean;
  pageCount: number;
  /** Fetch the ids behind the filter and add them all to the selection. */
  onSelectAllMatching: () => void;
  selectingAll: boolean;
  /** Selected ids the current filter hides. */
  hiddenCount: number;
  /** Whether the hidden count is exact (it is not when the cap truncated ids). */
  hiddenExact: boolean;
  /** Drop the selected ids the filter hides; only offered when exact. */
  onClearHidden?: () => void;
}) {
  if (pickedCount === 0) return null;
  const overCap = pickedCount > cap;
  const canSelectAllMatching = allPicked && pageCount > 0 && pickedCount < matchingTotal && !allMatchingSelected;

  return (
    <div
      className="row discover-selection"
      style={{
        gap: '.6rem',
        alignItems: 'center',
        marginTop: '.6rem',
        paddingBottom: '.2rem',
        flexWrap: 'wrap',
      }}
    >
      <span className="small">
        <strong>{pickedCount} selected</strong>
        {', '}
        {eligibilityExact ? '' : '~'}
        {eligibleCount} eligible
      </span>

      {canSelectAllMatching && (
        <button type="button" onClick={onSelectAllMatching} disabled={selectingAll || busy}>
          {selectingAll ? 'Selecting…' : `Select all ${matchingTotal} matching this filter`}
        </button>
      )}

      {hiddenCount > 0 && (
        <span className="muted small">
          {hiddenCount} selected {hiddenExact ? 'are' : 'may be'} hidden by the filter
          {onClearHidden && (
            <>
              {' · '}
              <button type="button" onClick={onClearHidden}>clear hidden</button>
            </>
          )}
        </span>
      )}

      {overCap && (
        <span className="small" style={{ color: '#b45309' }}>
          Only the first {cap} will be queued.
        </span>
      )}

      <button
        type="button"
        className="primary"
        disabled={busy || !!rescoreDisabledReason}
        onClick={onRescore}
        title={rescoreDisabledReason ?? 'Send the ticked postings to the model to be read properly'}
      >
        {busy ? 'Reading…' : `Rescore selected (${Math.min(pickedCount, max)})`}
      </button>

      <button
        type="button"
        className="primary"
        disabled={busy || applying !== null || !!autoApplyDisabledReason || eligibleCount === 0}
        onClick={onAutoApply}
        title={
          autoApplyDisabledReason ??
          (eligibleCount === 0
            ? 'None of the selected jobs can be queued - they are applied to, running, or need you.'
            : 'Apply to every ticked job and submit each one without asking. Anything that needs you is set aside and the rest carry on.')
        }
      >
        {applying ?? `Auto-apply to ${Math.min(pickedCount, cap)}`}
      </button>

      {applyPreferences}

      <button type="button" onClick={onClear} disabled={busy || applying !== null}>
        clear selection
      </button>
    </div>
  );
}
