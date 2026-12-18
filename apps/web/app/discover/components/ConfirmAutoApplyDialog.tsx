'use client';

import { useEffect, useRef } from 'react';
import { countryFromText } from '@ja/shared/countries';
import type { ConfirmAutoApply } from '../hooks/useAutoApply';
import styles from '../discover.module.css';

const LIST_PREVIEW = 20;

/**
 * The last stop before unattended submissions: what will be queued, how many,
 * and which of them sit outside your country. Confirming queues everything;
 * anything that needs a human is set aside by the run itself.
 *
 * Escape closes, Tab stays inside - the page behind is inert while this is
 * up, so focus must not wander onto it.
 */
export function ConfirmAutoApplyDialog({
  confirm,
  profileCode,
  onConfirm,
  onCancel,
}: {
  confirm: ConfirmAutoApply;
  profileCode?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const modalRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const handlers = useRef({ onConfirm, onCancel });
  handlers.current = { onConfirm, onCancel };

  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        handlers.current.onCancel();
        return;
      }
      if (e.key !== 'Tab') return;
      const root = modalRef.current;
      if (!root) return;
      const items = Array.from(
        root.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]'),
      ).filter((el) => !el.hasAttribute('disabled') && el.tabIndex !== -1);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      if (!root.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const count = confirm.ids.length;
  const leads = confirm.leads ?? [];

  return (
    <div className="modal-backdrop" onClick={() => handlers.current.onCancel()}>
      <div
        ref={modalRef}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="auto-apply-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="auto-apply-title" style={{ margin: '0 0 .2rem' }}>
          Auto-apply to {confirm.which}?
        </h2>
        <p className="sub">
          Each one is filled in and submitted without asking you first. These are submitted unattended and cannot be recalled. Anything that needs you — a
          question it cannot answer from your profile, a captcha, a sign-in — is set aside and the rest
          carry on.
        </p>
        {confirm.overCap ? (
          <p className="small" style={{ margin: '0 0 .4rem', color: '#b45309' }}>
            Only the first {count} will be queued; the other {confirm.overCap} stay selected.
          </p>
        ) : null}
        {leads.length > 0 && (
          <div className={styles.modalList}>
            <p className="muted" style={{ margin: '0 0 0.5rem' }}>
              {count} job{count === 1 ? '' : 's'} will be submitted a few at a time.
            </p>
            <ul style={{ margin: 0, paddingLeft: '1.2rem' }}>
              {leads.slice(0, LIST_PREVIEW).map((lead) => {
                const leadCode = countryFromText(lead.location)?.code;
                const outside = !!profileCode && !!leadCode && profileCode !== leadCode;
                return (
                  <li key={lead.id} className={styles.modalListItem}>
                    <strong>{lead.companyName}</strong> · {lead.title}
                    {lead.location && ` · ${lead.location}`}
                    {outside && (
                      <span className={styles.countryWarning}>⚠️ Outside your country</span>
                    )}
                  </li>
                );
              })}
              {leads.length > LIST_PREVIEW && (
                <li className="muted">… and {leads.length - LIST_PREVIEW} more</li>
              )}
            </ul>
          </div>
        )}
        <div className="row">
          <button type="button" className="primary" onClick={() => handlers.current.onConfirm()}>
            Submit {count} application{count === 1 ? '' : 's'}
          </button>
          <button type="button" ref={cancelRef} onClick={() => handlers.current.onCancel()}>Cancel</button>
        </div>
      </div>
    </div>
  );
}
