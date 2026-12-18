'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../../../lib/api';
import { friendlyError } from '../../../lib/errors';
import s from '../settings.module.css';
import type { KeyRow, Provider, SettingsResponse } from '../types';
import { detectProvider, PROVIDERS } from '../utils';
import { CheckIcon } from './CheckIcon';

const maskSecret = (value: string) =>
  value.length <= 8 ? '••••' : `${value.slice(0, 4)}••••${value.slice(-4)}`;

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
      if (done) setMessage({ ok: true, text: done });
      await onChange();
    } catch (error) {
      setMessage({ ok: false, text: friendlyError(error, { title: "Couldn't update the key" }) });
    } finally {
      setBusy(null);
    }
  }

  async function activate(row: Pick<KeyRow, 'id' | 'provider' | 'fromEnv'>) {
    const fullRow = rows.find((r) => r.id === row.id && r.provider === row.provider);
    if (fullRow && (fullRow.status === 'invalid' || fullRow.status === 'quota_reached')) {
      if (!confirm(`This key is marked as "${fullRow.status}". Activate it anyway?`)) {
        return;
      }
    }
    if (!row.fromEnv) {
      await api(`/api/settings/keys/${row.provider}/active`, {
        method: 'PUT',
        body: JSON.stringify({ id: row.id }),
      });
    } else {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ key: 'LLM_PROVIDER', value: row.provider }),
      });
    }
  }

  async function testKey(row: KeyRow) {
    setBusy(`test:${row.id}`);
    setMessage(null);
    try {
      const result = await api<{ valid: boolean; reason?: string }>(`/api/settings/keys/${row.provider}/${row.id}/test`, {
        method: 'POST',
      });
      await onChange();
      if (result.valid) {
        setMessage({ ok: true, text: `${row.name} is valid and active.` });
      } else {
        setMessage({ ok: false, text: `${row.name} failed: ${result.reason}` });
      }
    } catch (error) {
      setMessage({ ok: false, text: friendlyError(error, { title: `Couldn't test ${row.name}` }) });
    } finally {
      setBusy(null);
    }
  }

  async function remove(row: KeyRow) {
    await api(`/api/settings/keys/${row.provider}/${row.id}`, { method: 'DELETE' });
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
          const statusLabel = row.status === 'quota_reached' ? 'Quota reached' : row.status === 'invalid' ? 'Invalid key' : row.status === 'not_tested' ? 'Not tested' : '';
          const hasProblem = row.status === 'quota_reached' || row.status === 'invalid';
          return (
            <div key={`${row.provider}:${row.id}`} className={`${s.row} ${active ? s.rowActive : ''}`}>
              <span
                className={`${s.dot} ${row.provider === 'gemini' ? s.dotGemini : row.provider === 'subq' ? s.dotSubq : s.dotAnthropic}`}
                aria-hidden
              />
              <div className={s.rowMain}>
                <span className={s.rowName}>{row.name}</span>
                <span className={s.rowMeta}>{PROVIDERS[row.provider].name} · <code>{row.masked}</code>{row.fromEnv && ' · from .env'}</span>
                {row.lastUsed && <span className={s.rowHint}>Last used {formatLastUsed(row.lastUsed)}</span>}
              </div>
              {active ? (
                <span className={s.inUse}>
                  <CheckIcon /> Active{hasProblem && ` · ${statusLabel}`}
                </span>
              ) : statusLabel && <span className={s.rowStatus}>{statusLabel}</span>}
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
                  const nextKey = rows.find((candidate) => candidate.id !== row.id && candidate.provider === row.provider) ?? rows.find((candidate) => candidate.id !== row.id);
                  const confirmMsg = active
                    ? `This key is in use. The app will switch to ${nextKey ? nextKey.name : 'no key'}. Remove "${row.name}"?`
                    : `Remove "${row.name}"? This cannot be undone.`;
                  if (confirm(confirmMsg)) void run(`rm:${row.id}`, () => remove(row), `Removed ${row.name}.`);
                }}>Remove</button>
              )}
            </div>
          );
        })}
      </div>

      {adding && <AddKey existing={rows} onCancel={() => {
        setAdding(false);
        setMessage(null);
      }} onSaved={async (row) => {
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
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const testSeq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const detected = detectProvider(value);
  const provider = detected ?? chosen;
  const fallbackName = `${PROVIDERS[provider].name} key ${existing.filter((row) => row.provider === provider && !row.fromEnv).length + 1}`;

  async function runTest(raw: string, prov: Provider) {
    const seq = ++testSeq.current;
    setTesting(true);
    try {
      const result = await api<{ valid: boolean; reason?: string }>('/api/settings/keys/test', {
        method: 'POST',
        body: JSON.stringify({ provider: prov, value: raw }),
      });
      if (seq === testSeq.current) setValidation(result);
    } catch (reason) {
      if (seq === testSeq.current) setValidation({ valid: false, reason: friendlyError(reason, { title: "Couldn't test that key" }) });
    } finally {
      if (seq === testSeq.current) setTesting(false);
    }
  }

  async function testKey() {
    if (!value.trim()) return;
    await runTest(value.trim(), provider);
  }

  useEffect(() => () => {
    clearTimeout(timer.current);
    testSeq.current++;
  }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!value.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const finalName = name.trim() || fallbackName;
      // Only auto-activate if validation passed or no validation was run
      const shouldActivate = !validation || validation.valid;
      const result = await api<{ key: { id: string } }>(`/api/settings/keys/${provider}`, {
        method: 'POST', body: JSON.stringify({ name: finalName, value: value.trim(), activate: shouldActivate }),
      });
      await onSaved({ id: result.key.id, provider, name: finalName, masked: maskSecret(value.trim()), fromEnv: false, status: validation?.valid ? 'active' : 'not_tested' });
      if (!shouldActivate) {
        setMessage({ ok: false, text: 'Key saved but not activated. It failed validation. Activate another key or delete and re-add this one.' });
      }
    } catch (reason) {
      setError(friendlyError(reason, { title: "Couldn't save that key" }));
    } finally {
      setBusy(false);
    }
  }

  // Auto-test when value changes and looks like a complete key
  const handleValueChange = (next: string) => {
    setValue(next);
    setValidation(null);
    setTesting(false);
    testSeq.current++;            // old in-flight result will be ignored
    clearTimeout(timer.current);  // debounce

    const trimmed = next.trim();
    const prov = detectProvider(trimmed);
    if (trimmed.length > 20 && prov) {
      timer.current = setTimeout(() => void runTest(trimmed, prov), 500);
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
          {detected ? <>Looks like a {PROVIDERS[detected].name} key.</> : <span className={s.inline}>Provider<select value={chosen} onChange={(event) => setChosen(event.target.value as Provider)}>{Object.entries(PROVIDERS).map(([key, config]) => <option key={key} value={key}>{config.name}</option>)}</select></span>}{' '}
          Get one at <a href={PROVIDERS[provider].keyUrl} target="_blank" rel="noreferrer">{PROVIDERS[provider].domain}</a>.
        </span>
        <div className={s.inline}>
          <button type="button" className={`ghost ${s.pill}`} onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="button" className={`ghost ${s.pill}`} onClick={() => void testKey()} disabled={busy || testing || !value.trim()}>{testing ? 'Testing…' : 'Test'}</button>
          <button type="submit" className={`primary ${s.pill}`} disabled={busy || testing || !value.trim()}>{busy ? 'Saving…' : 'Save and use'}</button>
        </div>
      </div>
      {error && <div className="notice bad" role="alert">{error}</div>}
      {message && <div className={`notice ${message.ok ? 'good' : 'bad'}`} role="status">{message.text}</div>}
    </form>
  );
}
