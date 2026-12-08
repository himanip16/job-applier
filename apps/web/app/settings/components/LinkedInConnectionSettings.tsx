'use client';

import { useState, useEffect } from 'react';
import { api } from '../../../lib/api';
import s from '../settings.module.css';
import { CheckIcon } from './CheckIcon';

type ConnectionStatus = 'NOT_CONNECTED' | 'WAITING_FOR_SIGN_IN' | 'CONNECTED' | 'CHALLENGE_REQUIRED' | 'REAUTH_REQUIRED';

export function LinkedInConnectionSettings() {
  const [status, setStatus] = useState<ConnectionStatus>('NOT_CONNECTED');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  // Poll connection status when waiting for sign-in
  useEffect(() => {
    if (status !== 'WAITING_FOR_SIGN_IN') return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    const startedAt = Date.now();
    const MAX_WAIT_MS = 5 * 60_000;
    const MAX_FAILURES = 5;

    const tick = async () => {
      try {
        const r = await api<{ status: ConnectionStatus }>('/api/linkedin/connection-status');
        if (cancelled) return;
        failures = 0;
        if (r.status !== 'WAITING_FOR_SIGN_IN') {
          setStatus(r.status);
          if (r.status === 'CONNECTED') setError(null);
          return; // stop polling
        }
      } catch (err) {
        if (cancelled) return;
        if (++failures >= MAX_FAILURES) {
          setError(`Cannot check status: ${(err as Error).message}`);
          setStatus('NOT_CONNECTED');
          return;
        }
      }
      if (Date.now() - startedAt > MAX_WAIT_MS) {
        setError('Sign-in timed out. Try again.');
        setStatus('NOT_CONNECTED');
        return;
      }
      timer = setTimeout(tick, 2000);
    };

    timer = setTimeout(tick, 2000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [status]);

  async function loadStatus() {
    try {
      const response = await api<{ status: ConnectionStatus }>('/api/linkedin/connection-status');
      setStatus(response.status);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoaded(true);
    }
  }

  useEffect(() => {
    loadStatus();
  }, []);

  async function connect() {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ status: ConnectionStatus; message: string }>('/api/linkedin/connect', { method: 'POST' });
      setStatus(r.status);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    if (!confirm('Disconnect LinkedIn? The app will no longer be able to perform actions on your behalf.')) return;
    setBusy(true);
    setError(null);
    try {
      await api('/api/linkedin/connection-status', { method: 'DELETE' });
      setStatus('NOT_CONNECTED');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const isConnected = status === 'CONNECTED';
  const isWaiting = status === 'WAITING_FOR_SIGN_IN';

  return (
    <section className={s.card}>
      <div className={s.cardHead}>
        <div>
          <h2>LinkedIn connection</h2>
          <p>
            Connect your LinkedIn account to let the app perform actions on your behalf, such as sending messages and syncing connections.
            The app uses a browser-based sign-in flow and never handles your password.
          </p>
        </div>
      </div>

      {isConnected ? (
        <div className={`${s.row} ${s.rowActive}`}>
          <span className={`${s.dot} ${s.dotFirecrawl}`} aria-hidden />
          <div className={s.rowMain}>
            <span className={s.rowName}>LinkedIn</span>
            <span className={s.rowMeta}>Connected</span>
          </div>
          <span className={s.inUse}>
            <CheckIcon /> Connected
          </span>
          <button className={s.pill} disabled={busy} onClick={disconnect}>
            Disconnect
          </button>
        </div>
      ) : isWaiting ? (
        <div className={`${s.row} ${s.rowActive}`}>
          <span className={`${s.dot} ${s.dotFirecrawl}`} aria-hidden />
          <div className={s.rowMain}>
            <span className={s.rowName}>LinkedIn</span>
            <span className={s.rowMeta}>Waiting for sign-in...</span>
          </div>
          <span className={s.inUse}>
            <span className={s.spinner} aria-hidden="true" />
            Waiting
          </span>
          <button className={s.pill} disabled>
            Signing in...
          </button>
        </div>
      ) : loaded ? (
        <button className={`primary ${s.pill}`} disabled={busy} onClick={connect}>
          {busy ? 'Connecting...' : 'Connect LinkedIn'}
        </button>
      ) : null}

      {error && <div className="notice bad" style={{ marginTop: '.5rem' }}>{error}</div>}

      {status === 'CHALLENGE_REQUIRED' && (
        <div className="notice bad" style={{ marginTop: '.5rem' }}>
          LinkedIn asked for an extra check (captcha or code). Finish it in LinkedIn, then press Connect again.
        </div>
      )}

      {status === 'REAUTH_REQUIRED' && (
        <div className="notice bad" style={{ marginTop: '.5rem' }}>
          LinkedIn session expired. Press Connect to sign in again.
        </div>
      )}

      {isWaiting && (
        <div className="notice good" style={{ marginTop: '.5rem' }}>
          A browser window has opened. Please sign in to LinkedIn. The app will detect when you're done.
        </div>
      )}
    </section>
  );
}
