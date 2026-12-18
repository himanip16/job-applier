'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { api } from '../../lib/api';
import { describeError, friendlyError, rawError } from '../../lib/errors';
import { Icon } from '../../components/Icon';
import { ErrorNotice } from '../../components/ErrorNotice';
import type { Company } from '../discover/types';
import s from './watchlist.module.css';

type AddCompanyModalProps = {
  isOpen: boolean;
  onClose: () => void;
  onAdd: () => void;
  sources: { id: string; handleHint: string }[];
};

function AddCompanyModal({ isOpen, onClose, onAdd, sources }: AddCompanyModalProps) {
  const [tab, setTab] = useState<'website' | 'slug'>('website');
  const [name, setName] = useState('');
  const [officialUrl, setOfficialUrl] = useState('');
  const [source, setSource] = useState('greenhouse');
  const [handle, setHandle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hint = sources.find((s) => s.id === source)?.handleHint ?? '';

  useEffect(() => {
    if (isOpen) {
      setName('');
      setOfficialUrl('');
      setHandle('');
      setError(null);
    }
  }, [isOpen]);

  const handleAddByWebsite = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/api/discovery/verify-employer', {
        method: 'POST',
        body: JSON.stringify({ name, officialUrl }),
      });
      setName('');
      setOfficialUrl('');
      onAdd();
      onClose();
    } catch (err) {
      setError(friendlyError(err, { title: "Couldn't add that company" }));
    } finally {
      setBusy(false);
    }
  };

  const handleAddBySlug = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/api/companies', {
        method: 'POST',
        body: JSON.stringify({ name, source, handle }),
      });
      setName('');
      setHandle('');
      onAdd();
      onClose();
    } catch (err) {
      setError(friendlyError(err, { title: "Couldn't add that company" }));
    } finally {
      setBusy(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Add company</h2>
        <p className="muted">
          Add a company to your watch list to track their job postings.
        </p>

        <div className="modal-tabs">
          <button
            className={`modal-tab ${tab === 'website' ? 'active' : ''}`}
            onClick={() => setTab('website')}
          >
            By website
          </button>
          <button
            className={`modal-tab ${tab === 'slug' ? 'active' : ''}`}
            onClick={() => setTab('slug')}
          >
            By board slug
          </button>
        </div>

        {tab === 'website' && (
          <form onSubmit={handleAddByWebsite}>
            <div className="modal-form-group">
              <label htmlFor="company-name">Company name</label>
              <input
                id="company-name"
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Acme Corporation"
                disabled={busy}
              />
            </div>
            <div className="modal-form-group">
              <label htmlFor="official-url">Official website</label>
              <input
                id="official-url"
                type="url"
                required
                value={officialUrl}
                onChange={(e) => setOfficialUrl(e.target.value)}
                placeholder="https://acme.com"
                disabled={busy}
              />
            </div>
            <div className="modal-actions">
              <button type="button" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button type="submit" className="btn primary" disabled={busy}>
                {busy ? 'Verifying…' : 'Verify careers link'}
              </button>
            </div>
          </form>
        )}

        {tab === 'slug' && (
          <form onSubmit={handleAddBySlug}>
            <div className="modal-form-group">
              <label htmlFor="slug-name">Company name</label>
              <input
                id="slug-name"
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Acme Corporation"
                disabled={busy}
              />
            </div>
            <div className="modal-form-group">
              <label htmlFor="source-platform">Platform</label>
              <select
                id="source-platform"
                value={source}
                onChange={(e) => setSource(e.target.value)}
                disabled={busy}
              >
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.id}
                  </option>
                ))}
              </select>
            </div>
            <div className="modal-form-group">
              <label htmlFor="company-handle">Company slug</label>
              <input
                id="company-handle"
                type="text"
                required
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                placeholder={hint}
                disabled={busy}
              />
              <div className="modal-form-hint">{hint}</div>
            </div>
            <div className="modal-actions">
              <button type="button" onClick={onClose} disabled={busy}>
                Cancel
              </button>
              <button type="submit" className="btn primary" disabled={busy}>
                {busy ? 'Adding…' : 'Add company'}
              </button>
            </div>
          </form>
        )}

        {error && (
          <div className="notice bad">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}

export default function WatchlistPage() {
  const [companies, setCompanies] = useState<Company[]>([]);
  const [sources, setSources] = useState<{ id: string; handleHint: string }[]>([]);
  const [error, setError] = useState<{
    title: string;
    detail?: string;
    raw: string;
    retry?: () => void;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [discoverBusy, setDiscoverBusy] = useState(false);
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [lastDiscovered, setLastDiscovered] = useState<string | null>(null);
  const [lastRefreshed, setLastRefreshed] = useState<string | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'working' | 'never' | 'partial' | 'failed' | 'rate-limited' | 'needs-page' | 'needs-adapter'>('all');
  const [sourceFilter, setSourceFilter] = useState('all');
  const [sortBy, setSortBy] = useState<'name' | 'lastChecked' | 'status'>('name');

  // Ref for the More menu to close it on item click
  const moreRef = useRef<HTMLDetailsElement>(null);

  // The menu closes on outside click and Escape, like the Find work menu.
  useEffect(() => {
    const close = () => moreRef.current?.removeAttribute('open');
    const onDown = (e: PointerEvent) => {
      if (moreRef.current?.hasAttribute('open') && !moreRef.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  const load = useCallback(async () => {
    const fetchCompanies = () => api<{ companies: Company[] }>('/api/companies');
    try {
      const c = await fetchCompanies();
      setCompanies(c.companies);
    } catch {
      // The dev server reloads on save; one retry covers that before we
      // bother the user with an error.
      try {
        const c = await fetchCompanies();
        setCompanies(c.companies);
      } catch (e) {
        setError({
          title: "Couldn't load your watchlist",
          detail: 'Showing your last list. Check your connection and try again.',
          raw: rawError(e) ?? 'No further details.',
          retry: load,
        });
      }
    }
  }, []);

  useEffect(() => {
    load();
    api<{ sources: { id: string; handleHint: string }[] }>('/api/sources')
      .then((d) => setSources(d.sources))
      .catch(() => {});
  }, [load]);

  const runDiscover = async () => {
    setDiscoverBusy(true);
    setError(null);
    setResult('');
    try {
      const response = await api<{ newVerified?: number; report?: { newVerified?: number; refreshed?: number; running?: boolean; errors?: string[] } }>('/api/discovery/employers', { method: 'POST' });
      const r = response.report;
      setResult(r?.running ? 'This job is already running.' : `${response.newVerified ?? r?.newVerified ?? 0} newly verified employer boards.`);
      if (r?.errors?.length) {
        setError({
          title: `${r.errors.length} source${r.errors.length === 1 ? '' : 's'} could not be completed`,
          detail: 'Some company boards did not answer. They will be retried next time.',
          raw: r.errors.join('\n'),
        });
      }
      setLastDiscovered(new Date().toISOString());
      await load();
    } catch (e) {
      const described = describeError(e);
      setError({
        title: "Couldn't discover employers",
        detail: `${described.detail} Your watchlist is unchanged.`,
        raw: described.raw ?? 'No further details.',
        retry: runDiscover,
      });
    } finally {
      setDiscoverBusy(false);
    }
  };

  const runRefresh = async () => {
    setRefreshBusy(true);
    setError(null);
    setResult('');
    try {
      const response = await api<{ newVerified?: number; report?: { newVerified?: number; refreshed?: number; running?: boolean; errors?: string[] } }>('/api/discovery/refresh-postings', { method: 'POST' });
      const r = response.report;
      setResult(`${r?.refreshed ?? 0} source scopes refreshed.`);
      if (r?.errors?.length) {
        setError({
          title: `${r.errors.length} source${r.errors.length === 1 ? '' : 's'} could not be completed`,
          detail: 'Some company boards did not answer. They will be retried next time.',
          raw: r.errors.join('\n'),
        });
      }
      setLastRefreshed(new Date().toISOString());
      await load();
    } catch (e) {
      const described = describeError(e);
      setError({
        title: "Couldn't refresh boards",
        detail: `${described.detail} Showing your last list.`,
        raw: described.raw ?? 'No further details.',
        retry: runRefresh,
      });
    } finally {
      setRefreshBusy(false);
    }
  };

  const getStatus = (company: Company) => {
    if (!company.lastCrawledAt) return 'never';
    if (company.lastCrawlNote?.startsWith('failed')) return 'failed';
    if (company.lastCrawlNote?.startsWith('rate limited')) return 'rate-limited';
    if (company.lastCrawlNote?.startsWith('needs a real adapter')) return 'needs-adapter';
    if (company.lastCrawlNote?.startsWith('needs a page')) return 'needs-page';
    if (company.lastCrawlNote?.includes('partial')) return 'partial';
    return 'working';
  };

  const getInitials = (name: string) => {
    return name
      .split(' ')
      .map((word) => word[0])
      .join('')
      .toUpperCase()
      .slice(0, 2);
  };

  const getAvatarColor = (name: string) => {
    const colors = ['#3b6fe0', '#1a9a58', '#d33b3e', '#b9791a', '#6b21a8', '#0891b2'];
    const index = name.charCodeAt(0) % colors.length;
    return colors[index];
  };

  const filteredCompanies = companies
    .filter((c) => {
      const matchesSearch = c.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        c.source.toLowerCase().includes(searchQuery.toLowerCase()) ||
        c.handle.toLowerCase().includes(searchQuery.toLowerCase());
      const matchesStatus = statusFilter === 'all' || getStatus(c) === statusFilter;
      const matchesSource = sourceFilter === 'all' || c.source === sourceFilter;
      return matchesSearch && matchesStatus && matchesSource;
    })
    .sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (sortBy === 'lastChecked') {
        const aDate = a.lastCrawledAt ? new Date(a.lastCrawledAt).getTime() : 0;
        const bDate = b.lastCrawledAt ? new Date(b.lastCrawledAt).getTime() : 0;
        return bDate - aDate;
      }
      if (sortBy === 'status') {
        const statusOrder = { working: 0, partial: 1, 'needs-adapter': 2, 'needs-page': 3, 'rate-limited': 4, failed: 5, never: 6 };
        return statusOrder[getStatus(a) as keyof typeof statusOrder] - statusOrder[getStatus(b) as keyof typeof statusOrder];
      }
      return 0;
    });

  const formatRelativeTime = (dateString: string | null) => {
    if (!dateString) return 'Never';
    const date = new Date(dateString);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffHours < 24) return `${diffHours}h ago`;
    return `${diffDays}d ago`;
  };

  const total = companies.length;
  const working = companies.filter((c) => getStatus(c) === 'working').length;
  const never = companies.filter((c) => getStatus(c) === 'never').length;
  const needsPage = companies.filter((c) => getStatus(c) === 'needs-page').length;
  const needsAdapter = companies.filter((c) => getStatus(c) === 'needs-adapter').length;
  const rateLimited = companies.filter((c) => getStatus(c) === 'rate-limited').length;
  const other = total - working - never - needsPage - needsAdapter - rateLimited;

  const sourceOptions = [...new Set(companies.map((c) => c.source))].sort();

  return (
    <div className={s.container}>
      {/* Header */}
      <div className={s.header}>
        <h1 className={s.title}>Watchlist</h1>
        <div className={s.actionButtons}>
          <button
            className={`${s.actionButton} ${s.primary}`}
            onClick={(e) => {
              setShowAddModal(true);
              e.currentTarget.blur();
            }}
          >
            <Icon name="plus" size={16} />
            Add company
          </button>
          <details ref={moreRef} className={s.menu}>
            <summary onClick={(e) => e.currentTarget.blur()}>
              More <Icon name="chevron" size={14} />
            </summary>
          <div
            className={s.menuBody}
            onClick={(e) => {
              if ((e.target as HTMLElement).closest('button')) {
                moreRef.current?.removeAttribute('open');
              }
            }}
          >
            <button type="button" disabled={refreshBusy} onClick={runRefresh}>
              <Icon name="refresh" size={16} className={refreshBusy ? s.spin : undefined} />
              <span>
                {refreshBusy ? 'Refreshing…' : 'Refresh boards'}
                <span className={s.menuHint}>Re-read every company on your watch list for new jobs</span>
              </span>
            </button>
            <button type="button" disabled={discoverBusy} onClick={runDiscover}>
              <Icon name="sparkles" size={16} className={discoverBusy ? s.spin : undefined} />
              <span>
                {discoverBusy ? 'Discovering…' : 'Discover employers'}
                <span className={s.menuHint}>Find and verify new companies to add to the watch list</span>
              </span>
            </button>
          </div>
          </details>
        </div>
      </div>

      {/* Coverage Summary */}
      <div className={s.summaryBar}>
        <span className={s.summaryItem}>
          <span className={`${s.summaryCount} ${s.toneWorking}`}>{working}</span> working
        </span>
        <span className={s.summarySep} aria-hidden>·</span>
        <span className={s.summaryItem}>
          <span className={`${s.summaryCount} ${s.toneNever}`}>{never}</span> never checked
        </span>
        {needsPage > 0 && (
          <>
            <span className={s.summarySep} aria-hidden>·</span>
            <span className={s.summaryItem}>
              <span className={`${s.summaryCount} ${s.toneNeedsPage}`}>{needsPage}</span> need a page
            </span>
          </>
        )}
        {needsAdapter > 0 && (
          <>
            <span className={s.summarySep} aria-hidden>·</span>
            <span className={s.summaryItem}>
              <span className={`${s.summaryCount} ${s.toneNeedsAdapter}`}>{needsAdapter}</span> need an adapter
            </span>
          </>
        )}
        {rateLimited > 0 && (
          <>
            <span className={s.summarySep} aria-hidden>·</span>
            <span className={s.summaryItem}>
              <span className={`${s.summaryCount} ${s.toneRateLimited}`}>{rateLimited}</span> rate limited
            </span>
          </>
        )}
        <span className={s.summarySep} aria-hidden>·</span>
        <span className={s.summaryItem}>
          <span className={`${s.summaryCount} ${s.toneOther}`}>{other}</span> partial or failed
        </span>
        {never > 0 && (
          <button
            className={s.showNever}
            onClick={(e) => {
              setStatusFilter('never');
              e.currentTarget.blur();
            }}
          >
            Show {never}
          </button>
        )}
      </div>

      {error && (
        <ErrorNotice
          title={error.title}
          detail={error.detail}
          raw={error.raw}
          onRetry={error.retry}
          onDismiss={() => setError(null)}
        />
      )}
      {result && <div className="notice good">{result}</div>}

      {/* Search and Filter Bar */}
      <div className={s.filterBar}>
        <div className={s.searchBox}>
          <span className={s.searchIcon}>
            <Icon name="search" size={16} />
          </span>
          <input
            type="text"
            placeholder="Search companies"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className={s.searchInput}
          />
        </div>
        <div className={s.filterButtons}>
          <select
            className={s.filterSelect}
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
            aria-label="Filter by status"
          >
            <option value="all">All statuses</option>
            <option value="working">Working</option>
            <option value="partial">Partial</option>
            <option value="needs-page">Needs a page</option>
            <option value="needs-adapter">Needs a real adapter</option>
            <option value="rate-limited">Rate limited</option>
            <option value="failed">Failed</option>
            <option value="never">Never checked</option>
          </select>
          <select
            className={s.filterSelect}
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
            aria-label="Filter by source"
          >
            <option value="all">All sources</option>
            {sourceOptions.map((src) => (
              <option key={src} value={src}>{src}</option>
            ))}
          </select>
          <select
            className={s.filterSelect}
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
            aria-label="Sort companies"
          >
            <option value="name">Name A to Z</option>
            <option value="lastChecked">Recently checked</option>
            <option value="status">Status</option>
          </select>
          {(searchQuery !== '' || statusFilter !== 'all' || sourceFilter !== 'all') && (
            <div className={s.filterMeta}>
              <span className={s.filterCount}>
                {filteredCompanies.length} of {companies.length}
              </span>
              <button
                type="button"
                className={s.clearFilters}
                onClick={() => {
                  setSearchQuery('');
                  setStatusFilter('all');
                  setSourceFilter('all');
                }}
              >
                Clear
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Company Table */}
      {companies.length === 0 ? (
        <div className={s.emptyState}>
          <div className={s.emptyIcon}>
            <Icon name="building" size={48} />
          </div>
          <div className={s.emptyTitle}>No companies yet</div>
          <div className={s.emptyDescription}>
            Add companies to your watch list to track their job postings.
          </div>
          <button className={`${s.actionButton} ${s.primary}`} onClick={(e) => { setShowAddModal(true); e.currentTarget.blur(); }}>
            <Icon name="plus" size={16} />
            Add company
          </button>
        </div>
      ) : filteredCompanies.length === 0 ? (
        <div className={s.emptyState}>
          <div className={s.emptyIcon}>
            <Icon name="search" size={48} />
          </div>
          <div className={s.emptyTitle}>No match</div>
          <div className={s.emptyDescription}>
            Clear filters to see all companies.
          </div>
          <button className={s.actionButton} onClick={() => { setSearchQuery(''); setStatusFilter('all'); setSourceFilter('all'); }}>
            Clear filters
          </button>
        </div>
      ) : (
        <div className={s.tableContainer}>
          <table className={s.companyTable}>
            <thead>
              <tr>
                <th className={s.columnHeader}>COMPANY</th>
                <th className={s.columnHeader}>STATUS</th>
                <th className={s.columnHeader}>CHECKED</th>
              </tr>
            </thead>
            <tbody>
              {filteredCompanies.map((c) => {
                const status = getStatus(c);
                return (
                  <tr key={c.id} className={s.tableRow}>
                    <td className={s.tableCell}>
                      <div className={s.companyCell}>
                        <div
                          className={s.companyAvatar}
                          style={{ backgroundColor: getAvatarColor(c.name) }}
                        >
                          {getInitials(c.name)}
                        </div>
                        <div className={s.companyText}>
                          <Link
                            href={`/discover?company=${encodeURIComponent(c.name)}`}
                            className={s.companyName}
                          >
                            {c.name}
                          </Link>
                          <span className={s.companySource}>{c.source}</span>
                        </div>
                      </div>
                    </td>
                    <td className={s.tableCell}>
                      <div className={s.statusCell}>
                        <span
                          className={`${s.statusDot} ${
                            status === 'working' ? s.statusWorking :
                            status === 'never' ? s.statusNever :
                            status === 'partial' ? s.statusPartial :
                            status === 'needs-page' ? s.statusNeedsPage :
                            status === 'needs-adapter' ? s.statusNeedsAdapter :
                            status === 'rate-limited' ? s.statusRateLimited :
                            s.statusFailed
                          }`}
                        />
                        <span className={s.statusText}>
                          {status === 'working' ? 'Working' :
                           status === 'never' ? 'Never checked' :
                           status === 'partial' ? 'Partial' :
                           status === 'needs-page' ? 'Needs a page' :
                           status === 'needs-adapter' ? 'Needs a real adapter' :
                           status === 'rate-limited' ? 'Rate limited' :
                           'Failed'}
                        </span>
                      </div>
                    </td>
                    <td className={s.tableCell}>
                      {status !== 'never' && (
                        <span className={s.checkedTime}>{formatRelativeTime(c.lastCrawledAt)}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <AddCompanyModal
        isOpen={showAddModal}
        onClose={() => setShowAddModal(false)}
        onAdd={load}
        sources={sources}
      />
    </div>
  );
}
