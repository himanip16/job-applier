'use client';

import { useState } from 'react';
import { api } from '../../../lib/api';
import { friendlyError } from '../../../lib/errors';
import { Icon } from '../../../components/Icon';
import type { Lead } from '../types';

/**
 * The reject dialog.
 *
 * The reason is optional and says so. Forcing one gets you "n/a", and "n/a"
 * actively poisons the learner — worse than no answer at all. The category
 * chips exist because one tap is cheap and still carries real signal.
 */
export function RejectDialog({
  lead,
  categories,
  onClose,
  onDone,
}: {
  lead: Lead;
  categories: string[];
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [selectedCategories, setSelectedCategories] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function toggleCategory(category: string) {
    setError(null);
    setSelectedCategories(prev =>
      prev.includes(category)
        ? prev.filter(c => c !== category)
        : [...prev, category]
    );
  }

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const rRaw = await api(`/api/leads/${lead.id}/reject`, {
        method: 'POST',
        body: JSON.stringify({ category: selectedCategories[0] ?? undefined, reason: reason.trim() || undefined }),
      });
      const r = rRaw as { message: string };
      onDone(r.message);
    } catch (e) {
      console.error('Reject failed:', e);
      setError(friendlyError(e, { title: "Couldn't dismiss that job" }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2 style={{ margin: '0 0 .2rem' }}>Not for you</h2>
        <p className="sub">
          {lead.title} at {lead.companyName}. Why isn't this a fit? Optional, but it helps improve your matches.
        </p>

        <div className="row" style={{ marginBottom: '.8rem', display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '.5rem' }}>
          {categories.map((c) => (
            <button
              type="button"
              key={c}
              onClick={() => toggleCategory(c)}
              style={selectedCategories.includes(c) ? { background: 'var(--accent-soft)', borderColor: 'var(--accent-border)', color: 'var(--accent)' } : undefined}
            >
              {selectedCategories.includes(c) && <span style={{ marginRight: '.3rem', display: 'inline-flex', alignItems: 'center' }}><Icon name="check" size={14} /></span>}
              {c}
            </button>
          ))}
        </div>

        <label className="field">
          <span>Anything else? (optional)</span>
          <textarea
            value={reason}
            placeholder="Anything else we should know?"
            onChange={(e) => {
              setError(null);
              setReason(e.target.value);
            }}
          />
        </label>

        {error && <div className="notice bad" style={{ marginBottom: '.8rem' }}>{error}</div>}

        <div className="row">
          <button type="button" className="primary" disabled={busy} onClick={submit}>
            {busy ? 'Saving…' : 'Save reason'}
          </button>
          <button type="button" onClick={onClose}>Skip</button>
          <span className="muted small">Skipping the reason is fine.</span>
        </div>
      </div>
    </div>
  );
}
