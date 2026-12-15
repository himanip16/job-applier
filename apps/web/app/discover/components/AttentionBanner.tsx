'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Icon } from '../../../components/Icon';
import type { useSetupStatus, SetupStep } from '../../../lib/setup';
import styles from '../discover.module.css';

/** The needs-you count the banner was dismissed at; a new count brings it back. */
const DISMISS_KEY = 'discover.needsYouDismissed';

/**
 * The one slim banner above the tabs, carrying whatever needs attention.
 * Setup wins while it is incomplete; after that, runs waiting on answers.
 * Everything else - processing, applied, saved - is already a tab count.
 */
export function AttentionBanner({
  setup,
  needsInput,
}: {
  setup: ReturnType<typeof useSetupStatus>;
  needsInput: number;
}) {
  const [setupOpen, setSetupOpen] = useState(false);
  const [dismissedCount, setDismissedCount] = useState<number | null>(() => {
    try {
      const raw = window.localStorage.getItem(DISMISS_KEY);
      return raw === null ? null : Number(raw);
    } catch {
      return null;
    }
  });

  // Wait for the first overview; an error or an empty setup list fails open
  // rather than nagging about a checklist that may already be done.
  if (setup.loading || setup.items.length === 0) return null;

  if (!setup.complete) {
    return (
      <>
        <div className={`notice warn ${styles.attention}`} role="status">
          <span className={styles.attentionText}>
            <Icon name="sparkles" size={15} /> Finish setting up · {setup.doneCount} of {setup.total} done
          </span>
          <button type="button" className="btn" onClick={() => setSetupOpen(true)}>
            Continue
          </button>
        </div>
        {setupOpen && <SetupDialog items={setup.items} onClose={() => setSetupOpen(false)} />}
      </>
    );
  }

  if (needsInput > 0 && needsInput !== dismissedCount) {
    const dismiss = () => {
      setDismissedCount(needsInput);
      try {
        window.localStorage.setItem(DISMISS_KEY, String(needsInput));
      } catch {
        // Blocked storage: it may reappear next visit, which is the lesser problem.
      }
    };
    return (
      <div className={`notice warn ${styles.attention}`} role="alert">
        <span className={styles.attentionText}>
          <Icon name="alert" size={15} />
          {needsInput} application{needsInput === 1 ? ' is' : 's are'} waiting for your answer
        </span>
        <span className={styles.attentionActions}>
          <Link href="/questions" className="btn primary">
            Answer now
          </Link>
          <button type="button" className="ghost" onClick={dismiss} title="Hide until the count changes">
            Later
          </button>
        </span>
      </div>
    );
  }

  return null;
}

/** The full checklist, opened from the banner rather than occupying the page. */
function SetupDialog({ items, onClose }: { items: SetupStep[]; onClose: () => void }) {
  const todo = items.filter((s) => !s.done);
  const done = items.filter((s) => s.done);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="setup-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="setup-title" style={{ margin: '0 0 .2rem' }}>
          Finish setting up
        </h2>
        <p className="sub">
          {todo.length} step{todo.length === 1 ? '' : 's'} left. Each one removes work later.
        </p>

        <div className={styles.setupList}>
          {todo.map((s) => (
            <div key={s.id} className={styles.setupItem}>
              <div className={styles.setupItemContent}>
                <div className={styles.setupDot} aria-hidden="true" />
                <div>
                  <div className={styles.setupLabel}>{s.label}</div>
                  <div className={styles.setupDetail}>{s.detail}</div>
                </div>
              </div>
              {s.href && s.cta ? (
                <Link href={s.href} className={`btn ${s.primary ? 'primary' : ''}`}>
                  {s.cta}
                </Link>
              ) : (
                <span className="small muted">Nothing to click here yet.</span>
              )}
            </div>
          ))}
        </div>

        {done.length > 0 && (
          <div className={styles.setupDone}>
            {done.map((s) => (
              <span key={s.id} className={styles.setupDoneItem} title={s.detail}>
                <Icon name="check" size={14} />
                {s.label}
              </span>
            ))}
          </div>
        )}

        <div className="row" style={{ marginTop: '1rem', justifyContent: 'flex-end' }}>
          <button type="button" className="primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
