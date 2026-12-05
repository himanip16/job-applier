'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '../../lib/api';
import { Icon } from '../../components/Icon';
import type { Company } from '../discover/types';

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
      setError((err as Error).message);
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
      setError((err as Error).message);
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
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [discoverBusy, setDiscoverBusy] = useState(false);
  const [refreshBusy, setRefreshBusy] = useState(false);
  const [lastDiscovered, setLastDiscovered] = useState<string | null>(null);
  const [lastRefreshed, setLastRefreshed] = useState<string | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'working' | 'never' | 'partial' | 'failed'>('all');
  const [sourceFilter, setSourceFilter] = useState('all');
  const [sortBy, setSortBy] = useState<'name' | 'lastChecked' | 'status'>('name');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [currentPage, setCurrentPage] = useState(1);
  const itemsPerPage = 20;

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

  const runDiscover = async () => {
    setDiscoverBusy(true);
    setError(null);
    setResult('');
    try {
      const response = await api<{ newVerified?: number; report?: { newVerified?: number; refreshed?: number; running?: boolean; errors?: string[] } }>('/api/discovery/employers', { method: 'POST' });
      const r = response.report;
      setResult(r?.running ? 'This job is already running.' : `${response.newVerified ?? r?.newVerified ?? 0} newly verified employer boards.`);
      if (r?.errors?.length) setError(`${r.errors.length} sources could not be completed. ${r.errors[0]}`);
      setLastDiscovered(new Date().toISOString());
      await load();
    } catch (e) {
      setError((e as Error).message);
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
      if (r?.errors?.length) setError(`${r.errors.length} sources could not be completed. ${r.errors[0]}`);
      setLastRefreshed(new Date().toISOString());
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRefreshBusy(false);
    }
  };

  const handleRemove = async (id: string) => {
    if (!confirm('Are you sure you want to remove this company?')) return;
    try {
      await api(`/api/companies/${id}`, { method: 'DELETE' });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleBulkRemove = async () => {
    if (selectedIds.size === 0) return;
    if (!confirm(`Are you sure you want to remove ${selectedIds.size} companies?`)) return;
    try {
      for (const id of selectedIds) {
        await api(`/api/companies/${id}`, { method: 'DELETE' });
      }
      setSelectedIds(new Set());
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleRetryCrawl = async (id: string) => {
    try {
      await api(`/api/companies/${id}/retry`, { method: 'POST' });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleBulkRetry = async () => {
    if (selectedIds.size === 0) return;
    try {
      for (const id of selectedIds) {
        await api(`/api/companies/${id}/retry`, { method: 'POST' });
      }
      setSelectedIds(new Set());
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const getStatus = (company: Company) => {
    if (!company.lastCrawledAt) return 'never';
    if (company.lastCrawlNote?.startsWith('failed')) return 'failed';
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
        const statusOrder = { working: 0, partial: 1, failed: 2, never: 3 };
        return statusOrder[getStatus(a) as keyof typeof statusOrder] - statusOrder[getStatus(b) as keyof typeof statusOrder];
      }
      return 0;
    });

  const totalPages = Math.ceil(filteredCompanies.length / itemsPerPage);
  const paginatedCompanies = filteredCompanies.slice(
    (currentPage - 1) * itemsPerPage,
    currentPage * itemsPerPage
  );

  const total = companies.length;
  const working = companies.filter((c) => getStatus(c) === 'working').length;
  const never = companies.filter((c) => getStatus(c) === 'never').length;
  const neverCrawledCount = never;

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

  const uniqueSources = Array.from(new Set(companies.map((c) => c.source))).sort();

  return (
    <div className="page">
      <div className="watchlist-header">
        <h1 className="watchlist-title">Company Watchlist</h1>
        <p className="watchlist-subtitle">
          {total} compan{total === 1 ? 'y' : 'ies'}. We check them for new jobs.
        </p>
      </div>

      <div className="stat-cards">
        <div className="stat-card">
          <div className="stat-value">{total}</div>
          <div className="stat-label">Total</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{working}</div>
          <div className="stat-label">Working</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{never}</div>
          <div className="stat-label">Never crawled</div>
        </div>
      </div>

      {neverCrawledCount > 10 && (
        <div className="banner">
          <div className="banner-icon">
            <Icon name="alert" size={20} />
          </div>
          <div className="banner-content">
            {neverCrawledCount} companies can't be crawled. Add their career page to get jobs.
          </div>
          <button className="btn primary banner-button" onClick={() => setShowAddModal(true)}>
            Fix now
          </button>
        </div>
      )}

      <div className="action-buttons">
        <div className="action-button-group">
          <button
            className="btn primary"
            onClick={runDiscover}
            disabled={discoverBusy}
          >
            {discoverBusy ? (
              <>
                <Icon name="refresh" size={16} className="spin" />
                Discovering…
              </>
            ) : (
              <>
                <Icon name="sparkles" size={16} />
                Discover employers
              </>
            )}
          </button>
          <div className="action-description">
            Find new companies that fit your profile
          </div>
        </div>
        <div className="action-button-group">
          <button
            className="btn"
            onClick={runRefresh}
            disabled={refreshBusy}
          >
            {refreshBusy ? (
              <>
                <Icon name="refresh" size={16} className="spin" />
                Refreshing…
              </>
            ) : (
              <>
                <Icon name="refresh" size={16} />
                Refresh boards
              </>
            )}
          </button>
          <div className="action-description">
            Check saved companies for new jobs
          </div>
        </div>
        <div className="action-button-group">
          <button
            className="btn primary"
            onClick={() => setShowAddModal(true)}
          >
            <Icon name="plus" size={16} />
            Add company
          </button>
        </div>
      </div>

      {lastDiscovered && (
        <div className="action-status">
          Last discovered {formatRelativeTime(lastDiscovered)}
        </div>
      )}
      {lastRefreshed && (
        <div className="action-status">
          Last refreshed {formatRelativeTime(lastRefreshed)}
        </div>
      )}

      {error && <div className="notice bad">{error}</div>}
      {result && <div className="notice good">{result}</div>}

      <div className="filters-bar">
        <div className="search-box">
          <Icon name="search" size={16} className="search-box-icon" />
          <input
            type="text"
            placeholder="Search companies..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            aria-label="Search companies"
          />
        </div>
        <select
          className="filter-select"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as any)}
          aria-label="Filter by status"
        >
          <option value="all">All statuses</option>
          <option value="working">Working</option>
          <option value="never">Never crawled</option>
          <option value="partial">Partial results</option>
          <option value="failed">Failed</option>
        </select>
        <select
          className="filter-select"
          value={sourceFilter}
          onChange={(e) => setSourceFilter(e.target.value)}
          aria-label="Filter by source"
        >
          <option value="all">All sources</option>
          {uniqueSources.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <select
          className="filter-select"
          value={sortBy}
          onChange={(e) => setSortBy(e.target.value as any)}
          aria-label="Sort by"
        >
          <option value="name">Sort by name</option>
          <option value="lastChecked">Sort by last checked</option>
          <option value="status">Sort by status</option>
        </select>
      </div>

      {selectedIds.size > 0 && (
        <div className="bulk-bar">
          <span className="bulk-count">{selectedIds.size} selected</span>
          <button className="btn" onClick={handleBulkRetry}>
            <Icon name="refresh" size={14} />
            Retry crawl
          </button>
          <button className="btn danger" onClick={handleBulkRemove}>
            <Icon name="x" size={14} />
            Remove selected
          </button>
          <button className="btn ghost" onClick={() => setSelectedIds(new Set())}>
            Clear selection
          </button>
        </div>
      )}

      {companies.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon">
            <Icon name="building" size={48} />
          </div>
          <div className="empty-state-title">No companies yet</div>
          <div className="empty-state-description">
            Add companies to your watch list to track their job postings.
          </div>
          <button className="btn primary" onClick={() => setShowAddModal(true)}>
            <Icon name="plus" size={16} />
            Add company
          </button>
        </div>
      ) : filteredCompanies.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon">
            <Icon name="search" size={48} />
          </div>
          <div className="empty-state-title">No match</div>
          <div className="empty-state-description">
            Clear filters to see all companies.
          </div>
          <button className="btn" onClick={() => { setSearchQuery(''); setStatusFilter('all'); setSourceFilter('all'); }}>
            Clear filters
          </button>
        </div>
      ) : (
        <>
          <table className="companies-table">
            <thead>
              <tr>
                <th>
                  <input
                    type="checkbox"
                    checked={selectedIds.size === paginatedCompanies.length && paginatedCompanies.length > 0}
                    onChange={(e) => {
                      if (e.target.checked) {
                        setSelectedIds(new Set(paginatedCompanies.map((c) => c.id)));
                      } else {
                        setSelectedIds(new Set());
                      }
                    }}
                    aria-label="Select all"
                  />
                </th>
                <th>Company</th>
                <th>Source</th>
                <th>Status</th>
                <th>Jobs found</th>
                <th>Last checked</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {paginatedCompanies.map((c) => {
                const status = getStatus(c);
                return (
                  <tr key={c.id}>
                    <td data-label="Select">
                      <input
                        type="checkbox"
                        checked={selectedIds.has(c.id)}
                        onChange={(e) => {
                          const newSelected = new Set(selectedIds);
                          if (e.target.checked) {
                            newSelected.add(c.id);
                          } else {
                            newSelected.delete(c.id);
                          }
                          setSelectedIds(newSelected);
                        }}
                        aria-label={`Select ${c.name}`}
                      />
                    </td>
                    <td data-label="Company">
                      <div className="company-cell">
                        <div className="company-avatar">
                          {getInitials(c.name)}
                        </div>
                        <Link
                          href={`/discover?company=${encodeURIComponent(c.name)}`}
                          className="company-name-link"
                        >
                          {c.name}
                        </Link>
                      </div>
                    </td>
                    <td data-label="Source">
                      <span className="source-badge">
                        {c.source}
                      </span>
                    </td>
                    <td data-label="Status">
                      {status === 'working' && (
                        <span className="status-badge status-working" title="Working">
                          <Icon name="check" size={12} />
                          Working
                        </span>
                      )}
                      {status === 'never' && (
                        <span className="status-badge status-never" title="Never crawled">
                          Never crawled
                        </span>
                      )}
                      {status === 'partial' && (
                        <span className="status-badge status-partial" title="Partial results">
                          Partial
                        </span>
                      )}
                      {status === 'failed' && (
                        <span className="status-badge status-failed" title={c.lastCrawlNote || 'Failed'}>
                          <Icon name="alert" size={12} />
                          Failed
                        </span>
                      )}
                    </td>
                    <td data-label="Jobs found">
                      <span className="muted">—</span>
                    </td>
                    <td data-label="Last checked">
                      {formatRelativeTime(c.lastCrawledAt)}
                    </td>
                    <td data-label="Actions">
                      <details className="row-menu">
                        <summary aria-label="Actions">
                          <Icon name="sliders" size={16} />
                        </summary>
                        <div className="row-menu-body">
                          <button onClick={() => window.open(`/discover?company=${encodeURIComponent(c.name)}`, '_blank')}>
                            <Icon name="search" size={14} />
                            View jobs
                          </button>
                          <button onClick={() => handleRetryCrawl(c.id)}>
                            <Icon name="refresh" size={14} />
                            Retry crawl
                          </button>
                          <button className="danger" onClick={() => handleRemove(c.id)}>
                            <Icon name="x" size={14} />
                            Remove
                          </button>
                        </div>
                      </details>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {totalPages > 1 && (
            <div className="pagination">
              <button
                onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                disabled={currentPage === 1}
              >
                Previous
              </button>
              <span className="pagination-info">
                Page {currentPage} of {totalPages}
              </span>
              <button
                onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                disabled={currentPage === totalPages}
              >
                Next
              </button>
            </div>
          )}
        </>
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
