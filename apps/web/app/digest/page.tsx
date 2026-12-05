'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '../../lib/api';
import { Icon } from '../../components/Icon';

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
  const hasDigests = data?.digests.length ?? 0 > 0;
  const canPrepare = !busy && (m?.checked ?? 0) > 0;

  return <main className="page" style={{ maxWidth: 1000, margin: '0 auto', padding: 24 }}>
    {error && <div role="alert" style={{ padding: '12px 16px', background: 'var(--bad-soft)', border: '1px solid var(--bad-border)', borderRadius: 'var(--radius-sm)', color: 'var(--bad)', marginBottom: 24 }}>{error}</div>}

    {!data && !error && (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: 200 }}>
        <div style={{ color: 'var(--muted)' }}>
          <Icon name="clock" size={24} className="spin" />
        </div>
      </div>
    )}

    {data && data.digests.length === 0 && (
      <div className="empty-state">
        <div style={{ marginBottom: 24, color: 'var(--accent)' }}>
          <Icon name="sparkles" size={64} />
        </div>
        <h1 style={{ fontSize: 'var(--fs-2xl)', fontWeight: 600, marginBottom: 12, color: 'var(--text)' }}>Your digest is not ready yet</h1>
        <p style={{ fontSize: 'var(--fs-md)', color: 'var(--text-dim)', marginBottom: 32, maxWidth: 400 }}>You need 1 verified employer and 1 strong match.</p>

        <div style={{ background: 'var(--panel)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: 24, marginBottom: 32, minWidth: 300 }}>
          <div className="checklist-item">
            <div style={{ color: 'var(--good)' }}>
              <Icon name="check" size={20} />
            </div>
            <span style={{ color: 'var(--text)', fontSize: 'var(--fs-md)' }}>Verified employer added</span>
          </div>
          <div className="checklist-item">
            <div className="checklist-checkbox" />
            <span style={{ color: 'var(--text-dim)', fontSize: 'var(--fs-md)' }}>Strong match assessed</span>
          </div>
          <div className="checklist-item">
            <div className="checklist-checkbox" />
            <span style={{ color: 'var(--text-dim)', fontSize: 'var(--fs-md)' }}>Application link confirmed</span>
          </div>
        </div>

        <Link href="/discover" className="btn primary" style={{ fontSize: 'var(--fs-md)', padding: '0.6rem 1.2rem' }}>
          Find jobs
        </Link>
        <div style={{ marginTop: 24 }}>
          <Link href="/watchlist" style={{ fontSize: 'var(--fs-sm)', color: 'var(--muted)', textDecoration: 'none' }}>Manage employers</Link>
        </div>
      </div>
    )}

    {data && data.digests.length > 0 && (
      <>
        <div style={{ marginBottom: 32 }}>
          <h1 style={{ fontSize: 'var(--fs-2xl)', fontWeight: 600, marginBottom: 8, color: 'var(--text)' }}>Your daily matches</h1>
          <p style={{ fontSize: 'var(--fs-md)', color: 'var(--text-dim)', marginBottom: 24 }}>New recommendations with a concrete reason to consider each role.</p>

          <div style={{ display: 'flex', gap: 12, marginBottom: 24, flexWrap: 'wrap' }}>
            <button onClick={prepare} disabled={!canPrepare} className="btn primary" style={{ fontSize: 'var(--fs-md)', padding: '0.6rem 1.2rem' }}>
              {busy ? (
                <>
                  <Icon name="refresh" size={16} className="spin" />
                  Preparing digest…
                </>
              ) : (
                <>
                  <Icon name="sparkles" size={16} />
                  Prepare today's digest
                </>
              )}
            </button>
            <Link href="/discover" className="btn" style={{ fontSize: 'var(--fs-md)', padding: '0.6rem 1.2rem' }}>
              Review all matches
            </Link>
          </div>

          {!canPrepare && (
            <p style={{ fontSize: 'var(--fs-sm)', color: 'var(--muted)', marginTop: 8 }}>
              Find jobs first to prepare your digest
            </p>
          )}

          <div style={{ marginTop: 24 }}>
            <Link href="/watchlist" style={{ fontSize: 'var(--fs-sm)', color: 'var(--muted)', textDecoration: 'none' }}>Manage employers</Link>
          </div>
        </div>

        {m && (
          <section aria-label="Recommendation quality" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 16, marginBottom: 32 }}>
            <StatCard
              value={m.checked ? `${Math.round((m.open ?? 0) / m.checked * 100)}%` : '0%'}
              label="Links confirmed open"
            />
            <StatCard
              value={m.repeatsSuppressed ?? 0}
              label="Previously seen skipped"
            />
            <StatCard
              value={m.delivered ? `${Math.round(m.shortlisted / m.delivered * 100)}%` : '0%'}
              label="Delivered matches saved/applied"
            />
          </section>
        )}

        {data.digests.map(digest => (
          <section key={digest.id} style={{ marginTop: 32 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
              <h2 style={{ fontSize: 'var(--fs-xl)', fontWeight: 600, color: 'var(--text)' }}>{digest.day}</h2>
              <span className="digest-badge">
                {digest.items.length}
              </span>
            </div>

            {!digest.items.length && (
              <div style={{ padding: 32, textAlign: 'center', color: 'var(--text-dim)', background: 'var(--panel)', border: '1px solid var(--border)', borderRadius: 'var(--radius)' }}>
                No new matches passed verification for this digest.
              </div>
            )}

            {digest.items.map(item => (
              <MatchCard key={item.id} item={item} />
            ))}
          </section>
        ))}
      </>
    )}
  </main>;
}

function StatCard({ value, label }: { value: string | number; label: string }) {
  return (
    <div className="stat-card">
      <div className="stat-value">
        {value}
      </div>
      <div className="stat-label">
        {label}
      </div>
    </div>
  );
}

function MatchCard({ item }: { item: Digest['items'][number] }) {
  return (
    <article className="match-card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12 }}>
        <div style={{ flex: 1 }}>
          <h3 style={{ fontSize: 'var(--fs-lg)', fontWeight: 600, marginBottom: 4, color: 'var(--text)' }}>
            {item.leadId ? (
              <Link href={`/jobs/${item.leadId}`} style={{ color: 'inherit', textDecoration: 'none' }}>
                {item.posting.title}
              </Link>
            ) : (
              item.posting.title
            )}
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <div style={{ color: 'var(--muted)' }}>
              <Icon name="building" size={14} />
            </div>
            <span style={{ fontSize: 'var(--fs-md)', color: 'var(--text-dim)' }}>
              {item.posting.company.name}
            </span>
            {item.posting.location && (
              <>
                <span style={{ color: 'var(--border)' }}>·</span>
                <div style={{ color: 'var(--muted)' }}>
                  <Icon name="pin" size={14} />
                </div>
                <span style={{ fontSize: 'var(--fs-md)', color: 'var(--text-dim)' }}>
                  {item.posting.location}
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      <p style={{ fontSize: 'var(--fs-md)', color: 'var(--text-dim)', marginBottom: 16, lineHeight: 1.5 }}>
        {item.reason}
      </p>

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        {item.posting.availability === 'closed' ? (
          <span style={{ fontSize: 'var(--fs-sm)', color: 'var(--bad)' }}>This posting has since closed</span>
        ) : (
          <a
            href={item.posting.applyUrl}
            target="_blank"
            rel="noreferrer"
            className="btn primary"
            style={{ fontSize: 'var(--fs-sm)', padding: '0.4rem 0.8rem' }}
          >
            <Icon name="external" size={14} />
            Open application
          </a>
        )}
        {item.leadId && (
          <Link
            href={`/jobs/${item.leadId}`}
            className="btn"
            style={{ fontSize: 'var(--fs-sm)', padding: '0.4rem 0.8rem' }}
          >
            <Icon name="bookmark" size={14} />
            Save
          </Link>
        )}
        <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--muted)', marginLeft: 'auto' }}>
          Link verified {date(item.verifiedAt)}
        </span>
      </div>

      {(['sponsorship', 'relocation'] as const).map(key => {
        const claim = item.posting.evidence[key];
        if (!claim || claim.state === 'unknown') return null;
        return (
          <div key={key} style={{ marginTop: 12, fontSize: 'var(--fs-sm)', color: 'var(--muted)' }}>
            <span style={{ color: 'var(--text-dim)' }}>
              {key === 'sponsorship' ? 'Visa sponsorship' : 'Relocation support'}:
            </span>{' '}
            {claim.state === 'yes' ? (
              <span style={{ color: 'var(--good)' }}>stated in posting</span>
            ) : (
              <span style={{ color: 'var(--bad)' }}>explicitly unavailable</span>
            )}
            {claim.quote && <>, <q style={{ fontStyle: 'italic' }}>{claim.quote}</q></>}
          </div>
        );
      })}
    </article>
  );
}
