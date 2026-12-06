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

  async function testKey(row: KeyRow) {
    // For testing, we need the actual key value which isn't available in the row
    // For now, show a message that this requires the key to be re-entered
    setMessage({ ok: false, text: 'To test this key, remove it and add it again with test-on-paste validation.' });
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
      <p className={s.storageHint}>Keys are stored only on this device, in your own database.</p>

      <div className={s.list}>
        {rows.length === 0 && !adding && <div className={s.empty}>No AI key yet. Gemini has a free tier — add one to get started.</div>}
        {rows.map((row) => {
          const active = inUse?.id === row.id && inUse.provider === row.provider;
          const statusLabel = active ? 'Active' : row.status === 'quota_reached' ? 'Quota reached' : row.status === 'invalid' ? 'Invalid key' : row.status === 'not_tested' ? 'Not tested' : '';
          return (
            <div key={`${row.provider}:${row.id}`} className={`${s.row} ${active ? s.rowActive : ''}`}>
              <span className={`${s.dot} ${row.provider === 'gemini' ? s.dotGemini : s.dotAnthropic}`} aria-hidden />
              <div className={s.rowMain}>
                <span className={s.rowName}>{row.name}</span>
                <span className={s.rowMeta}>{PROVIDER_NAME[row.provider]} · <code>{row.masked}</code>{row.fromEnv && ' · from .env'}</span>
                {row.lastUsed && <span className={s.rowHint}>Last used {formatLastUsed(row.lastUsed)}</span>}
              </div>
              {active ? <span className={s.inUse}><CheckIcon /> Active</span> : statusLabel && <span className={s.rowStatus}>{statusLabel}</span>}
              {!active && (
                <div className={s.actions}>
                  <button className={s.pill} disabled={busy !== null} onClick={() => run(`use:${row.id}`, () => activate(row), `Now using ${row.name}.`)}>
                    {busy === `use:${row.id}` ? 'Switching…' : 'Make active'}
                  </button>
                  {!row.fromEnv && (
                    <button className={s.pill} disabled={busy !== null} onClick={() => run(`test:${row.id}`, () => testKey(row))}>
                      {busy === `test:${row.id}` ? 'Testing…' : 'Test'}
                    </button>
                  )}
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

function formatLastUsed(lastUsed: string): string {
  const date = new Date(lastUsed);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins} min ago`;
  if (diffHours < 24) return `${diffHours} hour${diffHours > 1 ? 's' : ''} ago`;
  if (diffDays < 7) return `${diffDays} day${diffDays > 1 ? 's' : ''} ago`;
  return date.toLocaleDateString();
}

function AddKey({ existing, onCancel, onSaved }: { existing: KeyRow[]; onCancel: () => void; onSaved: (row: KeyRow) => Promise<void> }) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [chosen, setChosen] = useState<Provider>('gemini');
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [validation, setValidation] = useState<{ valid: boolean; reason?: string } | null>(null);
  const detected = detectProvider(value);
  const provider = detected ?? chosen;
  const fallbackName = `${PROVIDER_NAME[provider]} key ${existing.filter((row) => row.provider === provider).length + 1}`;

  async function testKey() {
    if (!value.trim()) return;
    setTesting(true);
    setValidation(null);
    try {
      const result = await api<{ valid: boolean; reason?: string }>('/api/settings/keys/test', {
        method: 'POST',
        body: JSON.stringify({ provider, value: value.trim() }),
      });
      setValidation(result);
    } catch (reason) {
      setValidation({ valid: false, reason: (reason as Error).message });
    } finally {
      setTesting(false);
    }
  }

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
      await onSaved({ id: result.key.id, provider, name: finalName, masked: maskSecret(value.trim()), fromEnv: false, status: validation?.valid ? 'active' : 'not_tested' });
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  // Auto-test when value changes and looks like a complete key
  const handleValueChange = (newValue: string) => {
    setValue(newValue);
    setValidation(null);
    // Auto-test if it looks like a complete key (long enough)
    if (newValue.trim().length > 20 && detectProvider(newValue.trim())) {
      void testKey();
    }
  };

  return (
    <form className={s.add} onSubmit={save}>
      <div className={s.fields}>
        <label>Name<input placeholder={fallbackName} value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" /></label>
        <label>API key<input type="password" placeholder="Paste your key" value={value} onChange={(event) => handleValueChange(event.target.value)} autoComplete="off" spellCheck={false} autoFocus /></label>
      </div>
      {testing && (
        <div className="notice">
          <span className={s.spinner} /> Testing key...
        </div>
      )}
      {validation && !testing && (
        <div className={`notice ${validation.valid ? 'good' : 'bad'}`}>
          {validation.valid ? 'Valid ✓' : `This key doesn't work: ${validation.reason}`}
        </div>
      )}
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
