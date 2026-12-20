'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../../../lib/api';
import { friendlyError } from '../../../lib/errors';
import s from '../settings.module.css';
import type { Setting } from '../types';
import { CheckIcon } from './CheckIcon';

interface SecretSettingCardProps {
  setting: Setting;
  title: string;
  description: ReactNode;
  inputLabel: string;
  placeholder: string;
  autoComplete: string;
  savedName: string;
  savedValue?: string;
  /** Extra verifiable detail shown beside the masked value, e.g. "12 characters". */
  savedDetail?: string;
  connectedLabel?: string;
  saveLabel?: string;
  busyLabel?: string;
  verify?: boolean;
  emptyHint?: ReactNode;
  removeConfirm: string;
  onChange: () => Promise<void>;
}

/**
 * The ordinary one-secret settings share the same lifecycle: edit, save,
 * optionally validate, replace, and remove. Keeping that interaction here
 * prevents those cards gradually drifting apart.
 */
export function SecretSettingCard({
  setting,
  title,
  description,
  inputLabel,
  placeholder,
  autoComplete,
  savedName,
  savedValue = '••••••••',
  savedDetail,
  connectedLabel = 'Saved',
  saveLabel = 'Save',
  busyLabel = 'Saving…',
  verify,
  emptyHint,
  removeConfirm,
  onChange,
}: SecretSettingCardProps) {
  const [value, setValue] = useState('');
  const [showValue, setShowValue] = useState(false);
  const [editing, setEditing] = useState(!setting.set);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; detail: string } | null>(null);

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setResult(null);
    try {
      const body = { key: setting.key, value, ...(verify === undefined ? {} : { verify }) };
      const response = await api<{ check: { ok: boolean; detail: string } | null }>('/api/settings', {
        method: 'PUT', body: JSON.stringify(body),
      });
      setValue('');
      setShowValue(false);
      setEditing(false);
      setResult(response.check ?? { ok: true, detail: 'Saved.' });
      await onChange();
    } catch (error) {
      setResult({ ok: false, detail: friendlyError(error, { title: "Couldn't save that setting" }) });
    } finally {
      setBusy(false);
    }
  }

  async function clear() {
    if (!confirm(removeConfirm)) return;
    setBusy(true);
    setResult(null);
    try {
      await api(`/api/settings/${setting.key}`, { method: 'DELETE' });
      await onChange();
      setEditing(true);
    } catch (error) {
      setResult({ ok: false, detail: friendlyError(error, { title: "Couldn't remove that setting" }) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={s.card}>
      <div className={s.cardHead}><div><h2>{title}</h2><p>{description}</p></div></div>
      {setting.set && !editing ? (
        <div className={`${s.row} ${s.rowActive}`}>
          <span className={`${s.dot} ${s.dotFirecrawl}`} aria-hidden />
          <div className={s.rowMain}>
            <span className={s.rowName}>{savedName}</span>
            <span className={s.rowMeta}><code>{savedValue}</code>{savedDetail && ` · ${savedDetail}`}{setting.origin === 'env' && ' · from .env'}</span>
          </div>
          <span className={s.inUse}><CheckIcon /> {connectedLabel}</span>
          <button className={s.pill} disabled={busy} onClick={() => { setShowValue(false); setEditing(true); }}>Replace</button>
          {setting.origin === 'saved' && <button className={s.quiet} disabled={busy} onClick={clear}>Remove</button>}
        </div>
      ) : (
        <form className={s.inline} onSubmit={save}>
          <input type={showValue ? 'text' : 'password'} placeholder={placeholder} value={value} onChange={(event) => setValue(event.target.value)} autoComplete={autoComplete} spellCheck={false} aria-label={inputLabel} />
          <button type="button" className={`ghost ${s.pill}`} onClick={() => setShowValue((shown) => !shown)} disabled={busy || !value} aria-pressed={showValue}>{showValue ? 'Hide' : 'Show'}</button>
          {setting.set && <button type="button" className={`ghost ${s.pill}`} onClick={() => { setShowValue(false); setEditing(false); }} disabled={busy}>Cancel</button>}
          <button type="submit" className={`primary ${s.pill}`} disabled={busy || !value.trim()}>{busy ? busyLabel : saveLabel}</button>
        </form>
      )}
      {!setting.set && emptyHint && <p className={s.hint} style={{ marginTop: '.5rem' }}>{emptyHint}</p>}
      {result && <div className={`notice ${result.ok ? 'good' : 'bad'} ${s.message}`} role="status">{result.detail}</div>}
    </section>
  );
}
