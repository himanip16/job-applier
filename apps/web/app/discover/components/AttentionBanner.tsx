'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Icon } from '../../../components/Icon';
import type { useSetupStatus, SetupStep } from '../../../lib/setup';
import styles from '../discover.module.css';

/**
 * The one slim banner above the tabs, carrying whatever needs attention.
 * Setup wins while it is incomplete; runs waiting on answers are already the
 * nav's "Answer now" pill, so they do not get a second banner here.
 */
export function AttentionBanner({
  setup,
}: {
  setup: ReturnType<typeof useSetupStatus>;
}) {
  const [setupOpen, setSetupOpen] = useState(false);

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
          <button type="button" className="btn small" onClick={() => setSetupOpen(true)}>
            Continue
          </button>
        </div>
        {setupOpen && <SetupDialog items={setup.items} onClose={() => setSetupOpen(false)} />}
      </>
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
