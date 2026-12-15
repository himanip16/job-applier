'use client';

import type { ReactNode } from 'react';

/**
 * "Keywords only" is the state this bar exists for.
 *
 * A crawl reads the top slice properly and ranks the rest on word counts, so
 * most of the queue carries a score nobody stands behind. Ticking the ones
 * that look interesting and pressing this reads exactly those.
 */
export function SelectionBar({
  picked,
  pickedHere,
  max,
  allPicked,
  pageCount,
  busy,
  onToggleAll,
  onClear,
  onRescore,
  rescoreDisabledReason,
  applying,
  onAutoApply,
  autoApplyDisabledReason,
  currentStatus,
  applyPreferences,
}: {
  picked: string[];
  /** How many of `picked` are on the page currently shown. */
  pickedHere: number;
  max: number;
  allPicked: boolean;
  pageCount: number;
  busy: boolean;
  onToggleAll: () => void;
  onClear: () => void;
  onRescore: () => void;
  /** Why Rescore is off (no model key yet); undefined when it works. */
  rescoreDisabledReason?: string;
  /** "applied 3 of 8", while a batch is being queued; null otherwise. */
  applying: string | null;
  onAutoApply: () => void;
  /** Why Auto-apply is off (setup not finished); undefined when it works. */
  autoApplyDisabledReason?: string;
  /** Current tab status - auto-apply only works on NEW and SHORTLISTED */
  currentStatus: string;
  /** The settings behind Apply, shown next to the button they change. */
  applyPreferences?: ReactNode;
}) {
  const over = picked.length > max;
  const eligibleStatus = currentStatus === 'NEW' || currentStatus === 'SHORTLISTED';
  if (picked.length === 0) return null;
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
      <label className="row small muted" style={{ gap: '.35rem' }}>
        <input
          type="checkbox"
          ref={(el) => {
            if (el) el.indeterminate = !allPicked && pickedHere > 0;
          }}
          checked={allPicked}
          disabled={pageCount === 0 || !eligibleStatus}
          onChange={onToggleAll}
        />
        select this page
      </label>

      {picked.length > 0 && <button
        type="button"
        className="primary"
        disabled={picked.length === 0 || busy || !!rescoreDisabledReason}
        onClick={onRescore}
        title={rescoreDisabledReason ?? "Send the ticked postings to the model to be read properly"}
      >
        {busy
          ? 'Reading…'
          : `Rescore selected${picked.length ? ` (${Math.min(picked.length, max)})` : ''}`}
      </button>}

      {picked.length > 0 && eligibleStatus && (
        <button
          type="button"
          className="primary"
          disabled={busy || applying !== null || !!autoApplyDisabledReason}
          onClick={onAutoApply}
          title={autoApplyDisabledReason ?? "Apply to every ticked job and submit each one without asking. Anything that needs you is set aside and the rest carry on."}
        >
          {applying ?? `Auto-apply to ${picked.length}`}
        </button>
      )}

      {picked.length > 0 && eligibleStatus && applyPreferences}

      {picked.length > 0 && (
        <button type="button" onClick={onClear} disabled={busy || applying !== null}>
          clear selection
        </button>
      )}

      {picked.length > 0 && (
        <span className="muted small">
          {over
            ? `${picked.length} ticked; the first ${max} will be read. Run it again for the rest.`
            : pickedHere === 0
              ? `${picked.length} selected on another page — none ticked here.`
              : pickedHere === picked.length
                ? `${picked.length} ticked on this page.`
                : `${picked.length} ticked — ${pickedHere} here, ${picked.length - pickedHere} on other pages.`}
        </span>
      )}
    </div>
  );
}
