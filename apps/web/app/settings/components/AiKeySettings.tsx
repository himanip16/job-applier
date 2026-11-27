'use client';

import { useState, type FormEvent } from 'react';
import { api } from '../../../lib/api';
import s from '../settings.module.css';
import type { KeyRow, Provider, SettingsResponse } from '../types';
import { detectProvider, maskSecret, PROVIDER_NAME } from '../utils';
import { CheckIcon } from './CheckIcon';

export function AiKeySettings({
  data,
  rows,
  inUse,
  onChange,
}: {
  data: SettingsResponse;
  rows: KeyRow[];
  inUse?: KeyRow;
  onChange: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [adding, setAdding] = useState(false);

  async function run(label: string, work: () => Promise<void>, done?: string) {
    setBusy(label);
    setMessage(null);
    try {
      await work();
      await onChange();
      if (done) setMessage({ ok: true, text: done });
    } catch (error) {
      setMessage({ ok: false, text: (error as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function activate(row: Pick<KeyRow, 'id' | 'provider' | 'fromEnv'>) {
    if (!row.fromEnv) {
      await api(`/api/settings/keys/${row.provider}/active`, {
        method: 'PUT',
        body: JSON.stringify({ id: row.id }),
      });
    }
    await api('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ key: 'LLM_PROVIDER', value: row.provider }),
    });
  }

  async function remove(row: KeyRow) {
    await api(`/api/settings/keys/${row.provider}/${row.id}`, { method: 'DELETE' });
    if (inUse?.id !== row.id) return;
    const next = rows.find((candidate) => candidate.id !== row.id && candidate.provider === row.provider) ??
      rows.find((candidate) => candidate.id !== row.id);
    if (next) await activate(next);
    else await api('/api/settings/LLM_PROVIDER', { method: 'DELETE' });
  }

  return (
    <section className={s.card}>
      <div className={s.cardHead}>
        <div>
          <h2>AI key</h2>
          <p>Writes answers and cover letters, scores jobs, and tailors your resume. Keep a few and switch when one hits its limit — only the one marked <strong>In use</strong> is called.</p>
        </div>
        {!adding && <button className={`primary ${s.pill}`} onClick={() => setAdding(true)}>Add a key</button>}
      </div>

      <div className={s.list}>
        {rows.length === 0 && !adding && <div className={s.empty}>No AI key yet. Gemini has a free tier — add one to get started.</div>}
        {rows.map((row) => {
          const active = inUse?.id === row.id && inUse.provider === row.provider;
          return (
            <div key={`${row.provider}:${row.id}`} className={`${s.row} ${active ? s.rowActive : ''}`}>
              <span className={`${s.dot} ${row.provider === 'gemini' ? s.dotGemini : s.dotAnthropic}`} aria-hidden />
              <div className={s.rowMain}>
                <span className={s.rowName}>{row.name}</span>
                <span className={s.rowMeta}>{PROVIDER_NAME[row.provider]} · <code>{row.masked}</code>{row.fromEnv && ' · from .env'}</span>
              </div>
              {active ? <span className={s.inUse}><CheckIcon /> In use</span> : (
                <div className={s.actions}>
                  <button className={s.pill} disabled={busy !== null} onClick={() => run(`use:${row.id}`, () => activate(row), `Now using ${row.name}.`)}>
                    {busy === `use:${row.id}` ? 'Switching…' : 'Use this key'}
                  </button>
                </div>
              )}
              {!row.fromEnv && (
                <button className={s.quiet} disabled={busy !== null} aria-label={`Remove ${row.name}`} title="Remove this key" onClick={() => {
                  if (confirm(`Remove "${row.name}"? This cannot be undone.`)) void run(`rm:${row.id}`, () => remove(row), `Removed ${row.name}.`);
                }}>Remove</button>
              )}
            </div>
          );
        })}
      </div>

      {adding && <AddKey existing={rows} onCancel={() => setAdding(false)} onSaved={async (row) => {
        await activate(row);
        await onChange();
        setAdding(false);
        setMessage({ ok: true, text: `Saved ${row.name} and switched to it.` });
      }} />}
      {message && <div className={`notice ${message.ok ? 'good' : 'bad'} ${s.message}`} role="status">{message.text}</div>}
      {data.effect.modelReady && !inUse && <div className={`notice ${s.message}`}>A key is working but is not in the list above. It may come from an older setting.</div>}
    </section>
  );
}

function AddKey({ existing, onCancel, onSaved }: { existing: KeyRow[]; onCancel: () => void; onSaved: (row: KeyRow) => Promise<void> }) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [chosen, setChosen] = useState<Provider>('gemini');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const detected = detectProvider(value);
  const provider = detected ?? chosen;
  const fallbackName = `${PROVIDER_NAME[provider]} key ${existing.filter((row) => row.provider === provider).length + 1}`;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!value.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const finalName = name.trim() || fallbackName;
      const result = await api<{ key: { id: string } }>(`/api/settings/keys/${provider}`, {
        method: 'POST', body: JSON.stringify({ name: finalName, value: value.trim() }),
      });
      await onSaved({ id: result.key.id, provider, name: finalName, masked: maskSecret(value.trim()), fromEnv: false });
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={s.add} onSubmit={save}>
      <div className={s.fields}>
        <label>Name<input placeholder={fallbackName} value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" /></label>
        <label>API key<input type="password" placeholder="Paste your key" value={value} onChange={(event) => setValue(event.target.value)} autoComplete="off" spellCheck={false} autoFocus /></label>
      </div>
      <div className={s.addFoot}>
        <span className={s.hint}>
          {detected ? <>Looks like a {PROVIDER_NAME[detected]} key.</> : <span className={s.inline}>Provider<select value={chosen} onChange={(event) => setChosen(event.target.value as Provider)}><option value="gemini">Gemini (free tier)</option><option value="anthropic">Anthropic</option></select></span>}{' '}
          Get one at <a href={provider === 'gemini' ? 'https://aistudio.google.com/apikey' : 'https://console.anthropic.com/settings/keys'} target="_blank" rel="noreferrer">{provider === 'gemini' ? 'aistudio.google.com' : 'console.anthropic.com'}</a>.
        </span>
        <div className={s.inline}><button type="button" className={`ghost ${s.pill}`} onClick={onCancel} disabled={busy}>Cancel</button><button type="submit" className={`primary ${s.pill}`} disabled={busy || !value.trim()}>{busy ? 'Saving…' : 'Save and use'}</button></div>
      </div>
      {error && <div className="notice bad">{error}</div>}
    </form>
  );
}
