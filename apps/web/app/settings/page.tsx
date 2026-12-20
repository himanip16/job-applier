'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import s from './settings.module.css';
import { AiKeySettings } from './components/AiKeySettings';
import { SecretSettingCard } from './components/SecretSettingCard';
import { SavedSignIn, SignInProvider } from './components/SignInSettings';
import type { Effect, KeyRow, SettingsResponse } from './types';
import { activeKeyRow, keyRows } from './utils';
import { APPLE_COPY, FOOTER_COPY, MICROSOFT_COPY } from './copy';

interface SecretCardConfig {
  key: string;
  title: string;
  inputLabel: string;
  placeholder: string;
  autoComplete: string;
  savedName: string;
  savedValue?: string;
  connectedLabel?: string;
  saveLabel?: string;
  busyLabel?: string;
  verify?: boolean;
  removeConfirm: string;
  description: React.ReactNode;
  emptyHint: React.ReactNode;
}

const SECRET_CARDS: SecretCardConfig[] = [
  {
    key: 'FIRECRAWL_API_KEY',
    title: 'Job search key',
    inputLabel: 'Firecrawl API key',
    placeholder: 'Paste your Firecrawl key (fc-…)',
    autoComplete: 'off',
    savedName: 'Firecrawl',
    connectedLabel: 'Connected',
    saveLabel: 'Save and check',
    busyLabel: 'Checking…',
    verify: true,
    removeConfirm: 'Remove the Firecrawl key? "Find jobs for me" stops working until you add one.',
    description: <>Lets <strong>Find jobs for me</strong> search the web without you naming companies. Checked with one real search when you save it (about two Firecrawl credits).</>,
    emptyHint: <>Get one at <a href="https://firecrawl.dev" target="_blank" rel="noreferrer">firecrawl.dev</a> — the free tier is enough for a personal job hunt.</>,
  },
  {
    key: 'GITHUB_API_KEY',
    title: 'Company research',
    inputLabel: 'GitHub personal access token',
    placeholder: 'Paste your GitHub token (ghp_… or github_pat_…)',
    autoComplete: 'off',
    savedName: 'GitHub',
    removeConfirm: 'Remove the GitHub token? Company research will not fetch GitHub repositories.',
    description: <>Lets the system fetch <strong>company GitHub repositories</strong> for research before applications. Used to find open-source projects, engineering blogs, and specific things the company built.</>,
    emptyHint: <>Create a personal access token at <a href="https://github.com/settings/tokens" target="_blank" rel="noreferrer">github.com/settings/tokens</a> — no special permissions needed for public repos.</>,
  },
  {
    key: 'JOB_SITE_PASSWORD',
    title: 'Job site accounts',
    inputLabel: 'Job site account password',
    placeholder: 'Password for job site accounts',
    autoComplete: 'new-password',
    savedName: 'Password',
    removeConfirm: 'Remove the job site password? Account walls will wait for you again.',
    description: <>When an application asks you to <strong>Create Account</strong> or <strong>Sign In</strong> (Workday and similar), it is filled with your profile email and this password. If the account already exists it signs in instead. Google, Microsoft and Okta sign-ins still wait for you.</>,
    emptyHint: <>Most sites want 8+ characters with upper and lower case, a number and a symbol.</>,
  },
  {
    key: 'EMAIL_APP_PASSWORD',
    title: 'Email verification codes',
    inputLabel: 'Gmail app password',
    placeholder: 'xxxx xxxx xxxx xxxx',
    autoComplete: 'off',
    savedName: 'Gmail app password',
    busyLabel: 'Checking…',
    verify: true,
    removeConfirm: 'Remove the Gmail app password? Emailed codes will wait for you again.',
    description: <>When a job site emails you a code or a verify link, the run reads it from your Gmail (the email on your profile) and puts it in. It only looks at mail from the last few minutes that is from that company or its job board, and never marks anything read. If no clear code arrives within two minutes it waits for you as before.</>,
    emptyHint: <>Not your Gmail password. Turn on 2-Step Verification, then make one at <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">myaccount.google.com/apppasswords</a>. This gives the app full mail access. You can revoke it at any time from the same link.</>,
  },
];

export default function SettingsPage() {
  const [data, setData] = useState<SettingsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const load = useCallback(async () => {
    const id = ++seq.current;
    try {
      const next = await api<SettingsResponse>('/api/settings');
      if (id !== seq.current) return;
      setData(next);
      setError(null);
    } catch (err) {
      if (id !== seq.current) return;
      if (err instanceof ApiError && err.kind === 'auth') {
        setError('You need to sign in to access settings.');
      } else {
        setError(friendlyError(err, { title: "Couldn't load settings" }));
      }
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  if (!data) return <div className={s.page}><Header />{error ? <div className="notice bad">{error} <button onClick={load} className={s.retryBtn}>Retry</button></div> : <div className="muted small">Loading…</div>}</div>;

  const byKey = new Map(data.settings.map((setting) => [setting.key, setting]));
  const rows = keyRows(data, byKey);
  const inUse = activeKeyRow(data, rows);
  return (
    <div className={s.page}>
      <Header />
      {error && <div className="notice bad">Could not refresh settings: {error}</div>}
      <WhatWorks effect={data.effect} inUse={inUse} rows={rows} />
      <AiKeySettings data={data} rows={rows} inUse={inUse} onChange={load} />
      {SECRET_CARDS.map((config) => {
        const setting = byKey.get(config.key);
        if (!setting) {
          if (process.env.NODE_ENV !== 'production') console.warn(`Missing setting: ${config.key}`);
          return null;
        }
        // The job-site password is filled in together with the profile
        // email, so name that email here and show the saved length below:
        // the two things needed to verify what was stored.
        const isJobSitePassword = config.key === 'JOB_SITE_PASSWORD';
        return (
          <SecretSettingCard
            key={config.key}
            setting={setting}
            title={config.title}
            inputLabel={config.inputLabel}
            placeholder={config.placeholder}
            autoComplete={config.autoComplete}
            savedName={config.savedName}
            savedValue={config.savedValue ?? setting.preview}
            savedDetail={isJobSitePassword && setting.set && setting.valueLength ? `${setting.valueLength} characters` : undefined}
            connectedLabel={config.connectedLabel}
            saveLabel={config.saveLabel}
            busyLabel={config.busyLabel}
            verify={config.verify}
            removeConfirm={config.removeConfirm}
            onChange={load}
            description={isJobSitePassword && data.profileEmail ? <>When an application asks you to <strong>Create Account</strong> or <strong>Sign In</strong> (Workday and similar), it is filled with <strong>{data.profileEmail}</strong> and this password. If the account already exists it signs in instead. Google, Microsoft and Okta sign-ins still wait for you.</> : config.description}
            emptyHint={config.emptyHint}
          />
        );
      })}
      {byKey.get('SSO_PROVIDER') && <SignInProvider setting={byKey.get('SSO_PROVIDER')!} onChange={load} />}
      {byKey.get('APPLE_ID_PASSWORD') && <SavedSignIn copy={APPLE_COPY} accountId={byKey.get('APPLE_ID')} password={byKey.get('APPLE_ID_PASSWORD')!} onChange={load} />}
      {byKey.get('MICROSOFT_ACCOUNT_PASSWORD') && <SavedSignIn copy={MICROSOFT_COPY} accountId={byKey.get('MICROSOFT_ACCOUNT')} password={byKey.get('MICROSOFT_ACCOUNT_PASSWORD')!} onChange={load} />}
      <p className={s.foot}>{FOOTER_COPY}</p>
    </div>
  );
}

function Header() {
  return <header className={s.header}><h1>Keys and settings</h1><p>Paste a key and it is used straight away — no restart, no editing files. One AI key is in use at a time; switch whenever one runs out of free quota.</p></header>;
}

function WhatWorks({ effect, inUse, rows }: { effect: Effect; inUse?: KeyRow; rows: KeyRow[] }) {
  const hasKeys = rows.length > 0;
  const aiDetail = !effect.modelReady
    ? hasKeys
      ? inUse?.status === 'quota_reached'
        ? 'The selected key reached its quota. Switch below.'
        : inUse?.status === 'invalid'
          ? 'The selected key is invalid. Check below.'
          : 'The selected key does not work. Check below.'
      : 'Add an AI key below'
    : inUse ? `${inUse.name} · ${effect.writing}` : String(effect.writing);

  return <section className={s.status} aria-label="What works right now">
    <Tile on={effect.modelReady} title="Writing and judging" detail={aiDetail} />
    <Tile on={effect.searchReady} title="Find jobs for me" detail={effect.searchReady ? 'Firecrawl key saved' : 'Add a Firecrawl key below'} />
    <Tile on title="Form filling and tracking" detail="Always on — no key needed" />
  </section>;
}

function Tile({ on, title, detail }: { on: boolean; title: string; detail: string }) {
  return <div className={s.tile}><span className={`${s.dot} ${on ? s.dotOn : ''}`} aria-hidden /><div><div className={s.tileTitle}>{title}</div><div className={s.tileDetail}><span className="sr-only">{on ? 'On. ' : 'Off. '}</span>{detail}</div></div></div>;
}
