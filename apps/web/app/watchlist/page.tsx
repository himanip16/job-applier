'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { CompanyManager } from '../discover/components/CompanyManager';
import type { Company } from '../discover/types';

/**
 * The companies "Search my watch list" reads.
 *
 * "Search top companies" adds every company it reads here, and you can add
 * more by hand. This page is the only place the list is shown.
 */
export default function WatchlistPage() {
  const [companies, setCompanies] = useState<Company[]>([]);
  const [sources, setSources] = useState<{ id: string; handleHint: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [name, setName] = useState('');
  const [officialUrl, setOfficialUrl] = useState('');
  const run = async (path: string, body?: object) => {
    setBusy(true); setError(null); setResult('');
    try {
      const response = await api<{ newVerified?: number; report?: { newVerified?: number; refreshed?: number; running?: boolean; errors?: string[] } }>(path, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });
      const r = response.report;
      setResult(r?.running ? 'This job is already running.' : response.newVerified !== undefined || r?.newVerified !== undefined
        ? `${response.newVerified ?? r?.newVerified ?? 0} newly verified employer boards.`
        : `${r?.refreshed ?? 0} source scopes refreshed.`);
      if (r?.errors?.length) setError(`${r.errors.length} sources could not be completed. ${r.errors[0]}`);
      await load();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  const load = useCallback(async () => {
    try {
      const c = await api<{ companies: Company[] }>('/api/companies');
      setCompanies(c.companies);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
    api<{ sources: { id: string; handleHint: string }[] }>('/api/sources')
      .then((d) => setSources(d.sources))
      .catch(() => {});
  }, [load]);

  const failing = companies.filter((c) => c.lastCrawlNote?.startsWith('failed')).length;

  return (
    <div>
      <span className="section-title">Find work</span>
      <h1>Watch list</h1>
      <p className="sub" style={{ maxWidth: '46rem' }}>
        {companies.length} compan{companies.length === 1 ? 'y' : 'ies'}
        {failing ? ` · ${failing} failed on the last read` : ''}. &ldquo;Search my watch list&rdquo; on Find work re-reads
        all of these for new jobs.
      </p>
      {error && <div className="notice bad" style={{ marginBottom: '.9rem' }}>{error}</div>}
      <section style={{ marginBottom: 24 }}>
        <h2>Discover and verify employers</h2>
        <p>Discovery saves career boards even when there are no suitable openings. Verified boards are refreshed independently of your searches.</p>
        <button disabled={busy} onClick={() => void run('/api/discovery/employers')}>Discover employers</button>{' '}
        <button disabled={busy} onClick={() => void run('/api/discovery/refresh-postings')}>Refresh verified boards</button>
        <form onSubmit={event => { event.preventDefault(); void run('/api/discovery/verify-employer', { name, officialUrl }); }} style={{ marginTop: 16 }}>
          <label>Employer name <input required value={name} onChange={e => setName(e.target.value)} /></label>{' '}
          <label>Official website <input type="url" required placeholder="https://company.com" value={officialUrl} onChange={e => setOfficialUrl(e.target.value)} /></label>{' '}
          <button disabled={busy}>Verify careers link</button>
        </form>
        {busy && <p role="status">Reading employer sources… This can take a few minutes.</p>}
        {result && <p role="status">{result}</p>}
      </section>
      <CompanyManager companies={companies} sources={sources} onChange={load} />
    </div>
  );
}
