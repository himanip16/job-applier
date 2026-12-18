'use client';

import { useState, type FormEvent } from 'react';
import { api } from '../../../lib/api';
import { friendlyError } from '../../../lib/errors';
import s from '../settings.module.css';
import type { Setting, SignInCopy } from '../types';
import { CheckIcon } from './CheckIcon';

const SSO_CHOICES = [
  ['google', 'Google'], ['microsoft', 'Microsoft'], ['linkedin', 'LinkedIn'], ['facebook', 'Facebook'], ['apple', 'Apple'],
] as const;

export function SignInProvider({ setting, onChange }: { setting: Setting; onChange: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function choose(value: string) {
    setBusy(true); setError(null);
    try {
      if (value) await api('/api/settings', { method: 'PUT', body: JSON.stringify({ key: setting.key, value, verify: false }) });
      else await api(`/api/settings/${setting.key}`, { method: 'DELETE' });
      await onChange();
    } catch (reason) {
      setError(friendlyError(reason, { title: "Couldn't save that sign-in choice" }));
    } finally { setBusy(false); }
  }
  return (
    <section className={s.card}>
      <div className={s.cardHead}><div><h2>Sign in with another account</h2><p>Some sites (Microsoft Careers) only offer <strong>Sign in using Google / Microsoft / LinkedIn</strong>. The run presses the one chosen here and picks your profile email on its account list. Sign in to that provider once in the run browser; it is remembered.</p></div></div>
      <select value={setting.preview} disabled={busy} onChange={(event) => choose(event.target.value)} aria-label="Sign-in provider for job sites">
        <option value="">Ask me the first time</option>
        {SSO_CHOICES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      {error && <div className="notice bad" style={{ marginTop: '.5rem' }}>{error}</div>}
    </section>
  );
}

/** One paired login for a careers site identity provider. */
export function SavedSignIn({ copy, accountId, password, onChange }: { copy: SignInCopy; accountId?: Setting; password: Setting; onChange: () => Promise<void> }) {
  const [id, setId] = useState(accountId?.preview ?? '');
  const [value, setValue] = useState('');
  const [editing, setEditing] = useState(!password.set);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; detail: string } | null>(null);
  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true); setResult(null);
    try {
      if (accountId) await api('/api/settings', { method: 'PUT', body: JSON.stringify({ key: accountId.key, value: id, verify: false }) });
      await api('/api/settings', { method: 'PUT', body: JSON.stringify({ key: password.key, value, verify: false }) });
      setValue(''); setEditing(false); setResult({ ok: true, detail: copy.saved }); await onChange();
    } catch (error) { setResult({ ok: false, detail: friendlyError(error, { title: "Couldn't save that sign-in" }) }); }
    finally { setBusy(false); }
  }
  async function clear() {
    if (!confirm(copy.removeConfirm)) return;
    setBusy(true); setResult(null);
    try {
      await api(`/api/settings/${password.key}`, { method: 'DELETE' });
      if (accountId?.origin === 'saved') await api(`/api/settings/${accountId.key}`, { method: 'DELETE' });
      setId(''); await onChange(); setEditing(true);
    } catch (error) { setResult({ ok: false, detail: friendlyError(error, { title: "Couldn't remove that sign-in" }) }); }
    finally { setBusy(false); }
  }
  return (
    <section className={s.card}>
      <div className={s.cardHead}><div><h2>{copy.title}</h2><p>{copy.body}</p></div></div>
      {password.set && !editing ? (
        <div className={`${s.row} ${s.rowActive}`}><span className={`${s.dot} ${s.dotFirecrawl}`} aria-hidden />
          <div className={s.rowMain}><span className={s.rowName}>{accountId?.preview || 'Profile email'}</span><span className={s.rowMeta}><code>••••••••</code>{password.origin === 'env' && ' · from .env'}</span></div>
          <span className={s.inUse}><CheckIcon /> Saved</span><button className={s.pill} disabled={busy} onClick={() => setEditing(true)}>Replace</button>
          {password.origin === 'saved' && <button className={s.quiet} disabled={busy} onClick={clear}>Remove</button>}
        </div>
      ) : (
        <form className={s.inline} onSubmit={save}>
          {accountId && <input type="email" placeholder={`${copy.idLabel} (blank: profile email)`} value={id} onChange={(event) => setId(event.target.value)} autoComplete="off" spellCheck={false} aria-label={copy.idLabel} />}
          <input type="password" placeholder={copy.passwordLabel} value={value} onChange={(event) => setValue(event.target.value)} autoComplete="new-password" spellCheck={false} aria-label={copy.passwordLabel} />
          {password.set && <button type="button" className={`ghost ${s.pill}`} onClick={() => setEditing(false)} disabled={busy}>Cancel</button>}
          <button type="submit" className={`primary ${s.pill}`} disabled={busy || !value.trim()}>{busy ? 'Saving…' : 'Save'}</button>
        </form>
      )}
      {result && <div className={`notice ${result.ok ? 'good' : 'bad'} ${s.message}`} role="status">{result.detail}</div>}
    </section>
  );
}
