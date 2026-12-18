'use client';

import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import { Icon } from '../../components/Icon';
import s from './profile.module.css';

interface Fact { id: string; key: string; label: string; value: string }

const FIELDS = [
  {
    key: 'preference.primary_role',
    label: 'Primary role',
    placeholder: 'e.g. Backend Engineer',
    hint: 'The role to look for first.',
  },
  {
    key: 'preference.secondary_role',
    label: 'Also consider',
    placeholder: 'e.g. Platform Engineer',
    hint: 'A second direction worth including.',
  },
  {
    key: 'preference.target_skills',
    label: 'Skills or focus areas',
    placeholder: 'e.g. distributed systems, Go, payments',
    hint: 'Comma-separated topics you want more of.',
  },
] as const;

type PreferenceKey = (typeof FIELDS)[number]['key'];
type Values = Record<PreferenceKey, string>;

const emptyValues = (): Values => ({
  'preference.primary_role': '',
  'preference.secondary_role': '',
  'preference.target_skills': '',
});

function valuesFrom(facts: Fact[]): Values {
  const next = emptyValues();
  for (const field of FIELDS) next[field.key] = facts.find((fact) => fact.key === field.key)?.value ?? '';
  return next;
}

/**
 * The preferences that determine what enters the discovery queue. They are
 * stored as ordinary profile facts so the search planner, scorer and resume
 * context all see exactly the same candidate-owned information.
 */
export function JobSearchFocus({ facts, onError }: { facts: Fact[]; onError: (message: string) => void }) {
  const [values, setValues] = useState<Values>(() => valuesFrom(facts));
  const [saved, setSaved] = useState<Values>(() => valuesFrom(facts));
  const [factIds, setFactIds] = useState(() => new Map(facts.map((fact) => [fact.key, fact.id])));
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    const next = valuesFrom(facts);
    setValues(next);
    setSaved(next);
    setFactIds(new Map(facts.map((fact) => [fact.key, fact.id])));
  }, [facts]);

  const dirty = FIELDS.some((field) => values[field.key] !== saved[field.key]);

  async function persist() {
    if (!dirty || saving) return;
    setSaving(true);
    setStatus(null);
    try {
      const nextIds = new Map(factIds);
      await Promise.all(
        FIELDS.map(async (field) => {
          const value = values[field.key].trim();
          const id = nextIds.get(field.key);
          if (!value) {
            if (id) {
              await api(`/api/facts/${id}`, { method: 'DELETE' });
              nextIds.delete(field.key);
            }
            return;
          }
          const response = await api<{ fact: Fact }>('/api/facts', {
            method: 'POST',
            body: JSON.stringify({ key: field.key, label: field.label, value, kind: 'TEXT' }),
          });
          nextIds.set(field.key, response.fact.id);
        }),
      );
      setFactIds(nextIds);
      const next = { ...values };
      setSaved(next);
      setStatus('Saved — your next search will use this focus.');
    } catch (error) {
      onError(friendlyError(error, { title: "Couldn't save your job-search focus" }));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className={s.contentSection}>
      <div className={s.sectionHeader}>
        <h2>Job-search focus</h2>
        <p>Tell us what you want before the first search. These choices steer the searches, ranking and AI job reads; later saves and rejections refine them further.</p>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: 'var(--space-4)' }}>
        <button type="button" className={s.ghostBtn} disabled={!dirty || saving} onClick={() => void persist()}>
          <Icon name={saving ? 'refresh' : 'check'} size={14} className={saving ? 'spin' : undefined} />
          {saving ? 'Saving…' : 'Save focus'}
        </button>
      </div>

      <div className={s.focusFields}>
        {FIELDS.map((field) => (
          <label className={s.field} key={field.key}>
            <span>{field.label}</span>
            <input
              value={values[field.key]}
              placeholder={field.placeholder}
              onChange={(event) => setValues((current) => ({ ...current, [field.key]: event.target.value }))}
              onBlur={() => void persist()}
            />
            <small>{field.hint}</small>
          </label>
        ))}
      </div>
      {status && <div className={s.focusStatus} role="status"><Icon name="check" size={13} /> {status}</div>}
    </section>
  );
}
