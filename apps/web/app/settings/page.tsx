'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api';
import s from './settings.module.css';
import { AiKeySettings } from './components/AiKeySettings';
import { SecretSettingCard } from './components/SecretSettingCard';
import { SavedSignIn, SignInProvider } from './components/SignInSettings';
import type { Effect, KeyRow, SettingsResponse, SignInCopy } from './types';
import { activeKeyRow, keyRows } from './utils';

const APPLE_COPY: SignInCopy = {
  title: 'Apple Account',
  body: <>Apple Careers sends every application through an Apple Account sign-in. The run fills in this Apple ID and password, then stops for the six-digit code Apple sends to your iPhone or Mac: type it in the open window and choose <strong>Trust</strong>, and later Apple applications skip the sign-in altogether.</>,
  idLabel: 'Apple ID', passwordLabel: 'Apple Account password',
  saved: 'Saved. Apple sign-ins are filled in automatically from now on.',
  removeConfirm: 'Remove the Apple Account password? Apple sign-ins will wait for you again.',
};

const MICROSOFT_COPY: SignInCopy = {
  title: 'Microsoft account',
  body: <>Microsoft Careers asks you to sign in before every application. The run picks <strong>Sign in using Microsoft</strong>, fills in this account and password, and answers <strong>Stay signed in</strong> with Yes, so later Microsoft applications skip the sign-in. If Microsoft asks for a code or an Authenticator approval, the run waits for you in the open window.</>,
  idLabel: 'Microsoft account email', passwordLabel: 'Microsoft account password',
  saved: 'Saved. Microsoft Careers sign-ins are filled in automatically from now on.',
  removeConfirm: 'Remove the Microsoft account password? Microsoft Careers sign-ins will wait for you again.',
};

export default function SettingsPage() {
  const [data, setData] = useState<SettingsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => setData(await api<SettingsResponse>('/api/settings')), []);

  useEffect(() => { load().catch((reason) => setError((reason as Error).message)); }, [load]);

  if (!data) return <div className={s.page}><Header />{error ? <div className="notice bad">{error}</div> : <div className="muted small">Loading…</div>}</div>;

  const byKey = new Map(data.settings.map((setting) => [setting.key, setting]));
  const rows = keyRows(data, byKey);
  const inUse = activeKeyRow(data, rows);
  return (
    <div className={s.page}>
      <Header />
      <WhatWorks effect={data.effect} inUse={inUse} />
      <AiKeySettings data={data} rows={rows} inUse={inUse} onChange={load} />
      {byKey.get('FIRECRAWL_API_KEY') && (
        <SecretSettingCard
          setting={byKey.get('FIRECRAWL_API_KEY')!} title="Job search key" inputLabel="Firecrawl API key"
          placeholder="Paste your Firecrawl key (fc-…)" autoComplete="off" savedName="Firecrawl" savedValue={byKey.get('FIRECRAWL_API_KEY')!.preview}
          connectedLabel="Connected" saveLabel="Save and check" busyLabel="Checking…" verify
          removeConfirm={'Remove the Firecrawl key? "Find jobs for me" stops working until you add one.'} onChange={load}
          description={<>Lets <strong>Find jobs for me</strong> search the web without you naming companies. Checked with one real search when you save it (about two Firecrawl credits).</>}
          emptyHint={<>Get one at <a href="https://firecrawl.dev" target="_blank" rel="noreferrer">firecrawl.dev</a> — the free tier is enough for a personal job hunt.</>}
        />
      )}
      {byKey.get('JOB_SITE_PASSWORD') && (
        <SecretSettingCard
          setting={byKey.get('JOB_SITE_PASSWORD')!} title="Job site accounts" inputLabel="Job site account password" placeholder="Password for job site accounts" autoComplete="new-password" savedName="Password"
          removeConfirm="Remove the job site password? Account walls will wait for you again." onChange={load}
          description={<>When an application asks you to <strong>Create Account</strong> or <strong>Sign In</strong> (Workday and similar), it is filled with your profile email and this password. If the account already exists it signs in instead. Google, Microsoft and Okta sign-ins still wait for you.</>}
          emptyHint={<>Most sites want 8+ characters with upper and lower case, a number and a symbol.</>}
        />
      )}
      {byKey.get('EMAIL_APP_PASSWORD') && (
        <SecretSettingCard
          setting={byKey.get('EMAIL_APP_PASSWORD')!} title="Email verification codes" inputLabel="Gmail app password" placeholder="xxxx xxxx xxxx xxxx" autoComplete="off" savedName="Gmail app password" busyLabel="Checking…"
          removeConfirm="Remove the Gmail app password? Emailed codes will wait for you again." onChange={load}
          description={<>When a job site emails you a code or a verify link, the run reads it from your Gmail (the email on your profile) and puts it in. It only looks at mail from the last few minutes that is from that company or its job board, and never marks anything read. If no clear code arrives within two minutes it waits for you as before.</>}
          emptyHint={<>Not your Gmail password. Turn on 2-Step Verification, then make one at <a href="https://myaccount.google.com/apppasswords" target="_blank" rel="noreferrer">myaccount.google.com/apppasswords</a>. It can only read mail, and you can revoke it there any time.</>}
        />
      )}
      {byKey.get('SSO_PROVIDER') && <SignInProvider setting={byKey.get('SSO_PROVIDER')!} onChange={load} />}
      {byKey.get('APPLE_ID_PASSWORD') && <SavedSignIn copy={APPLE_COPY} accountId={byKey.get('APPLE_ID')} password={byKey.get('APPLE_ID_PASSWORD')!} onChange={load} />}
      {byKey.get('MICROSOFT_ACCOUNT_PASSWORD') && <SavedSignIn copy={MICROSOFT_COPY} accountId={byKey.get('MICROSOFT_ACCOUNT')} password={byKey.get('MICROSOFT_ACCOUNT_PASSWORD')!} onChange={load} />}
      <p className={s.foot}>Keys are stored in plain text in the <code>settings</code> table of your own Postgres database — the same protection as the <code>.env</code> file they replace. This page only ever shows the first and last four characters. A key still set in <code>.env</code> keeps working and is labelled as coming from there.</p>
    </div>
  );
}

function Header() {
  return <header className={s.header}><h1>Keys and settings</h1><p>Paste a key and it is used straight away — no restart, no editing files. One AI key is in use at a time; switch whenever one runs out of free quota.</p></header>;
}

function WhatWorks({ effect, inUse }: { effect: Effect; inUse?: KeyRow }) {
  return <section className={s.status} aria-label="What works right now">
    <Tile on={effect.modelReady} title="Writing and judging" detail={effect.modelReady && inUse ? `${inUse.name} · ${effect.writing}` : 'Add an AI key below'} />
    <Tile on={effect.searchReady} title="Find jobs for me" detail={effect.searchReady ? 'Firecrawl connected' : 'Add a Firecrawl key below'} />
    <Tile on title="Form filling and tracking" detail="Always on — no key needed" />
  </section>;
}

function Tile({ on, title, detail }: { on: boolean; title: string; detail: string }) {
  return <div className={s.tile}><span className={`${s.dot} ${on ? s.dotOn : ''}`} aria-hidden /><div><div className={s.tileTitle}>{title}</div><div className={s.tileDetail}><span className="sr-only">{on ? 'On. ' : 'Off. '}</span>{detail}</div></div></div>;
}
