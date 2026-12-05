'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '../../lib/api';

type Claim = { state: 'yes' | 'no' | 'unknown'; quote?: string | null; sourceUrl?: string };
type Digest = { id: string; day: string; items: Array<{
  id: string; leadId: string | null; reason: string; verifiedAt: string;
  posting: { title: string; applyUrl: string; location: string | null; availability: string; postedAt: string | null; firstSeenAt: string; lastPublishedAt: string | null; company: { name: string }; evidence: { sponsorship?: Claim; relocation?: Claim; requiresExistingAuthorization?: Claim } };
}> };
type Data = { digests: Digest[]; metrics: { checked: number | null; open: number | null; unknown: number | null; closed: number | null; repeatsSuppressed: number | null; delivered: number; shortlisted: number } };
const date = (value: string) => new Date(value).toLocaleDateString();

export default function DigestPage() {
  const [data, setData] = useState<Data>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const reload = async () => setData(await api<Data>('/api/discovery/digests'));
  useEffect(() => { void reload().catch(e => setError(e.message)); }, []);
  const prepare = async () => {
    setBusy(true); setError('');
    try { await api('/api/discovery/digest', { method: 'POST' }); await reload(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const m = data?.metrics;
  return <main className="page" style={{ maxWidth: 1000, margin: '0 auto', padding: 24 }}>
    <h1>Your daily matches</h1>
    <p>New recommendations with a concrete reason to consider each role. Jobs you have viewed or received in an earlier digest are left out.</p>
    <p><Link href="/discover">Review all matches</Link> · <Link href="/watchlist">Manage employers</Link></p>
    <button onClick={prepare} disabled={busy}>{busy ? 'Checking application links…' : 'Prepare today’s digest'}</button>
    <p>Uses your existing assessed matches. <Link href="/discover">Find jobs</Link> first if your queue is empty.</p>
    {error && <p role="alert">{error}</p>}
    {m && <section aria-label="Recommendation quality" style={{ display: 'flex', gap: 32, flexWrap: 'wrap', margin: '24px 0' }}>
      <div><strong>{m.checked ? `${Math.round((m.open ?? 0) / m.checked * 100)}%` : '—'}</strong><p>Links confirmed open before delivery</p></div>
      <div><strong>{m.repeatsSuppressed ?? 0}</strong><p>Previously seen recommendations skipped</p></div>
      <div><strong>{m.delivered ? `${Math.round(m.shortlisted / m.delivered * 100)}%` : '—'}</strong><p>Delivered matches saved or applied to</p></div>
    </section>}
    {!data && !error && <p>Loading digests…</p>}
    {data?.digests.length === 0 && <p>No digest yet. Recommendations need a verified employer, a strong assessed match, and a confirmed application link.</p>}
    {data?.digests.map(digest => <section key={digest.id} style={{ marginTop: 32 }}>
      <h2>{digest.day}</h2>
      {!digest.items.length && <p>No new matches passed verification for this digest.</p>}
      {digest.items.map(item => <article key={item.id} className="jc" style={{ marginBottom: 16, padding: 20 }}>
        <h3>{item.leadId ? <Link href={`/jobs/${item.leadId}`}>{item.posting.title}</Link> : item.posting.title}</h3>
        <p>{item.posting.company.name} · {item.posting.location ?? 'Location unconfirmed'}</p>
        <p>{item.reason}</p>
        <p>{item.posting.postedAt ? `Posted ${date(item.posting.postedAt)}` : 'Original posting date unknown'} · First found {date(item.posting.firstSeenAt)} · Link verified {date(item.verifiedAt)}</p>
        {item.posting.lastPublishedAt && <p>Last published by employer: {date(item.posting.lastPublishedAt)}</p>}
        {(['sponsorship', 'relocation'] as const).map(key => {
          const claim = item.posting.evidence[key];
          return <p key={key}>{key === 'sponsorship' ? 'Role visa sponsorship' : 'Relocation support'}: {claim?.state === 'yes' ? 'stated in posting' : claim?.state === 'no' ? 'explicitly unavailable' : 'unconfirmed'}{claim?.quote && <> — <q>{claim.quote}</q></>}</p>;
        })}
        {item.posting.availability === 'closed' ? <p>This posting has since closed.</p> : <a href={item.posting.applyUrl} target="_blank" rel="noreferrer">Open application</a>}
      </article>)}
    </section>)}
  </main>;
}
