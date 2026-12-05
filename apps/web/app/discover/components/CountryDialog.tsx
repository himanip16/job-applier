'use client';

import { useEffect, useRef } from 'react';
import { Icon, type IconName } from '../../../components/Icon';
import { COUNTRIES, countryByCode } from '@ja/shared/countries';

/** Every action that works in one country, and how the dialog words it. */
export type CountryAction = 'find' | 'company' | 'crawl' | 'recheck';

/**
 * The dialog's "anywhere" choice: the request goes out with no country, and the
 * server keeps only jobs someone in India can take.
 */
export const WORLDWIDE = 'WORLD';

const COPY: Record<CountryAction, { sub: string; icon: IconName; verb: (country: string) => string }> = {
  find: {
    sub: 'Searches top-paying companies in this country. Remote roles open to it are included.',
    icon: 'sparkles',
    verb: (c) => `Search in ${c}`,
  },
  company: {
    sub: 'Finds where this company posts openings and reads them for your roles, in this country only.',
    icon: 'search',
    verb: (c) => `Search in ${c}`,
  },
  crawl: {
    sub: 'Re-reads every company on your watch list and keeps only jobs in this country.',
    icon: 'refresh',
    verb: (c) => `Search watch list in ${c}`,
  },
  recheck: {
    sub: 'Goes through "For you" and removes jobs outside this country, too old, or no longer open.',
    icon: 'checkCircle',
    verb: (c) => `Clean up for ${c}`,
  },
};

const WORLDWIDE_COPY: Record<CountryAction, { sub: string; icon: IconName; verb: (country: string) => string }> = {
  find: { ...COPY.find, sub: 'Searches top-paying companies worldwide. Keeps jobs you can take from India: in India, remote, or with visa sponsorship.', verb: () => 'Search worldwide' },
  company: { ...COPY.company, sub: 'Finds where this company posts openings and reads them for your roles, keeping jobs you can take from India.', verb: () => 'Search worldwide' },
  crawl: { ...COPY.crawl, sub: 'Re-reads every company on your watch list worldwide and keeps jobs you can take from India.', verb: () => 'Search whole watch list' },
  recheck: {
    ...COPY.recheck,
    sub: 'Goes through "For you" and removes jobs you cannot take from India, too old, or no longer open.',
    verb: () => 'Clean up',
  },
};

export function CountryDialog({
  value,
  action,
  onChange,
  company = '',
  onCompanyChange,
  onActionChange,
  fullRefresh = false,
  onFullRefreshChange,
  onCancel,
  onConfirm,
}: {
  value: string;
  action: CountryAction;
  onChange: (code: string) => void;
  /** The company to search, for the "company" action. */
  company?: string;
  onCompanyChange?: (name: string) => void;
  /** Lets "Find new jobs" switch between every company and one company. */
  onActionChange?: (action: CountryAction) => void;
  /** Force re-read all companies, ignoring the cooldown. */
  fullRefresh?: boolean;
  onFullRefreshChange?: (enabled: boolean) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const worldwide = value === WORLDWIDE;
  const name = worldwide ? 'all countries' : countryByCode(value)?.name ?? 'this country';
  const copy = worldwide ? WORLDWIDE_COPY[action] : COPY[action];
  const asksCompany = action === 'company';
  const findsJobs = (action === 'find' || action === 'company') && !!onActionChange;
  const showFullRefresh = action === 'find' && !!onFullRefreshChange;

  const modalRef = useRef<HTMLFormElement>(null);
  const firstInputRef = useRef<HTMLInputElement | HTMLSelectElement | null>(null);

  // Focus trap and Esc key handling
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCancel();
        return;
      }
      if (e.key === 'Tab' && modalRef.current) {
        const focusableElements = modalRef.current.querySelectorAll(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
        );
        const firstElement = focusableElements[0] as HTMLElement;
        const lastElement = focusableElements[focusableElements.length - 1] as HTMLElement;

        if (e.shiftKey) {
          if (document.activeElement === firstElement) {
            e.preventDefault();
            lastElement.focus();
          }
        } else {
          if (document.activeElement === lastElement) {
            e.preventDefault();
            firstElement.focus();
          }
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    // Focus first input when modal opens
    setTimeout(() => {
      firstInputRef.current?.focus();
    }, 50);

    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onCancel]);

  // Estimate companies and time
  const estimatedCompanies = worldwide ? 204 : 85;
  const estimatedMinutes = fullRefresh ? (worldwide ? 20 : 10) : (worldwide ? 5 : 3);

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <form
        ref={modalRef}
        className="modal discover-country"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => { e.preventDefault(); if (!asksCompany || company.trim()) onConfirm(); }}
      >
        <button type="button" className="modal-close" onClick={onCancel} aria-label="Close">
          <Icon name="x" size={18} />
        </button>
        <div className="modal-header">
          <Icon name={asksCompany ? 'search' : 'globe'} size={20} />
          <h2>{findsJobs ? 'Find new jobs' : asksCompany ? 'Which company?' : 'Where should I look?'}</h2>
        </div>
        {findsJobs && (
          <div className="tabs discover-scope" role="tablist" aria-label="Where to look">
            <button type="button" role="tab" aria-selected={action === 'find'} onClick={() => onActionChange('find')}>
              <Icon name="globe" size={14} /> All companies
            </button>
            <button type="button" role="tab" aria-selected={action === 'company'} onClick={() => onActionChange('company')}>
              <Icon name="search" size={14} /> One company
            </button>
          </div>
        )}
        <p className="sub">{copy.sub}</p>
        {action === 'find' && (
          <div className="hint-text">
            <Icon name="alert" size={14} />
            <span>Uses Firecrawl search credits when configured.</span>
          </div>
        )}
        {asksCompany && (
          <label className="field">
            <span className="cap">Company name or careers link</span>
            <input
              ref={firstInputRef as React.RefObject<HTMLInputElement>}
              type="text"
              value={company}
              onChange={(e) => onCompanyChange?.(e.target.value)}
              placeholder="e.g. Stripe, or https://jobs.lever.co/acme"
              required
            />
          </label>
        )}
        <label className="field">
          <span className="cap">Country</span>
          <select
            ref={firstInputRef as React.RefObject<HTMLSelectElement>}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          >
            <option value={WORLDWIDE}>Anywhere (open to India)</option>
            {COUNTRIES.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
          </select>
        </label>
        {showFullRefresh && (
          <label className="field checkbox-field">
            <input
              type="checkbox"
              checked={fullRefresh}
              onChange={(e) => onFullRefreshChange?.(e.target.checked)}
            />
            <div className="checkbox-label">
              <strong>Full refresh</strong>
              <span className="small muted">Recheck every company, ignoring cooldown.</span>
              <span className="warn-text">Slower. Uses more credits.</span>
            </div>
          </label>
        )}
        {findsJobs && (
          <div className="estimate-text">
            Will check {estimatedCompanies} companies. About {estimatedMinutes} minutes.
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="secondary" onClick={onCancel}>Cancel</button>
          <button type="submit" className="primary" disabled={asksCompany && !company.trim()}>
            <Icon name={copy.icon} size={15} />
            {copy.verb(name)}
          </button>
        </div>
      </form>
    </div>
  );
}
