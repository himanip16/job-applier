'use client';

import { useEffect, useRef, useState } from 'react';
import { CITIES, COUNTRIES, countryByCode } from '@ja/shared/countries';
import { Icon } from '../../../components/Icon';
import type { LeadPage } from '../types';
import {
  DEFAULT_VIEW,
  FILTER_KEYS,
  isDefault,
  MATCH_OPTIONS,
  PAY_OPTIONS,
  POSTED_OPTIONS,
  SORTS,
  TIER_LABELS,
  YEARS_OPTIONS,
  WORK_MODE_LABELS,
  type View,
} from '../view';
import styles from '../discover.module.css';

interface Option {
  value: string;
  label: string;
}

/** The pills that are always on the bar; everything else lives behind Filters. */
const PRIMARY_KEYS = ['minScore', 'postedWithin', 'country', 'remote'] as const;
/** What the Filters button counts: every key that is not primary or the search box. */
const SECONDARY_KEYS = FILTER_KEYS.filter((k) => k !== 'q' && !(PRIMARY_KEYS as readonly string[]).includes(k));

/**
 * Search, sort, the four filters that matter daily, and one Filters button
 * for the rest. Active filters come back as chips underneath, so a narrowed
 * list always says why it is narrow.
 */
export function FilterBar({
  view,
  typed,
  facets,
  total,
  tabTotal,
  onTyped,
  onChange,
}: {
  view: View;
  typed: string;
  facets: LeadPage['facets'];
  total: number;
  /** The tab's size before filters, for "52 of 70". */
  tabTotal: number;
  onTyped: (v: string) => void;
  onChange: (patch: Partial<View>) => void;
}) {
  const [open, setOpen] = useState(false);
  const popRef = useRef<HTMLDivElement>(null);
  const cities = facets.cities.filter((c) => !view.country || CITIES.find((x) => x.name === c.name)?.country === view.country);
  const withCount = (f: { name: string; count: number }, label = f.name): Option => ({ value: f.name, label: `${label} (${f.count})` });
  const sort = SORTS.find((s) => s.value === view.sort) ?? SORTS[0]!;

  const activeCount = SECONDARY_KEYS.reduce(
    (n, k) => n + (k === 'notCompanies' ? view.notCompanies.length : isDefault(view, k) ? 0 : 1),
    0,
  );

  // A popover that stays open while you use it and closes on the way out.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!popRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <section className={`${styles.panel} ${styles.filterBar}`} aria-label="Search and filter jobs">
      <div className={styles.searchRow}>
        <label className={styles.search}>
          <Icon name="search" size={17} />
          <span className={styles.srOnly}>Search jobs</span>
          <input
            type="search"
            value={typed}
            placeholder="Search role, company, city or skill"
            onChange={(e) => onTyped(e.target.value)}
          />
          {typed && (
            <button type="button" className={styles.searchClear} onClick={() => onChange({ q: '' })} aria-label="Clear search">
              <Icon name="x" size={14} />
            </button>
          )}
        </label>
      </div>

      <div className={styles.filterRow} role="group" aria-label="Primary filters">
        <Pill label="Match" value={view.minScore} options={MATCH_OPTIONS} onChange={(minScore) => onChange({ minScore })} />
        <Pill label="Posted" value={view.postedWithin} options={POSTED_OPTIONS} onChange={(postedWithin) => onChange({ postedWithin })} />
        <Pill
          label="Country"
          value={view.country}
          options={[{ value: '', label: 'Any country' }, ...COUNTRIES.map((c) => ({ value: c.code, label: c.name }))]}
          onChange={(country) => onChange({ country, city: '' })}
        />
        <Pill
          label="Work mode"
          value={view.remote}
          options={Object.entries(WORK_MODE_LABELS).map(([value, label]) => ({ value, label }))}
          onChange={(remote) => onChange({ remote: remote as View['remote'] })}
        />
        <div className={styles.filterPop} ref={popRef}>
          <button
            type="button"
            className={`${styles.pill} ${activeCount ? styles.pillOn : ''}`}
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            aria-haspopup="true"
          >
            <Icon name="sliders" size={13} />
            Filters{activeCount ? ` · ${activeCount}` : ''}
          </button>
          {open && (
            <div className={styles.filterPanel} role="dialog" aria-label="More filters">
              <div className={styles.filterRow} role="group" aria-label="Narrow by">
                <Pill label="Pay" value={view.minPay} options={PAY_OPTIONS} onChange={(minPay) => onChange({ minPay })} />
                <Pill label="Experience" value={view.maxYears} options={YEARS_OPTIONS} onChange={(maxYears) => onChange({ maxYears })} />
                <Pill
                  label="Company type"
                  value={view.tier}
                  options={[{ value: '', label: 'Any type' }, ...facets.tiers.map((t) => withCount(t, TIER_LABELS[t.name] ?? t.name))]}
                  onChange={(tier) => onChange({ tier })}
                />
                <Pill
                  label="City"
                  value={view.city}
                  options={[{ value: '', label: 'Any city' }, ...cities.map((c) => withCount(c))]}
                  onChange={(city) => onChange({ city })}
                />
                <Pill
                  label="Company"
                  value={view.company}
                  options={[{ value: '', label: 'Any company' }, ...facets.companies.map((c) => withCount(c))]}
                  onChange={(company) => onChange({ company, notCompanies: view.notCompanies.filter((c) => c !== company) })}
                />
                <Pill
                  label="Hide company"
                  value=""
                  options={[
                    { value: '', label: 'Hide company' },
                    ...facets.companies.filter((c) => !view.notCompanies.includes(c.name)).map((c) => withCount(c)),
                  ]}
                  onChange={(name) =>
                    name &&
                    onChange({ notCompanies: [...view.notCompanies, name], company: view.company === name ? '' : view.company })
                  }
                />
                <Pill
                  label="Scored by"
                  value={view.depth}
                  options={[
                    { value: 'any', label: 'Any scoring' },
                    { value: 'deep', label: 'Read by AI' },
                    { value: 'quick', label: 'Keywords only' },
                  ]}
                  onChange={(depth) => onChange({ depth: depth as View['depth'] })}
                />
              </div>
              <div className={styles.filterToggles} role="group" aria-label="Switches">
                <ToggleSwitch
                  label="Hiring now"
                  hint="Only companies with interview-experience posts on LeetCode in the last 90 days."
                  on={view.hiring}
                  onChange={(hiring) => onChange({ hiring })}
                />
                <ToggleSwitch
                  label="Hide senior roles"
                  hint="Leave out Staff, Principal, Manager and above, and roles asking for 6+ years."
                  on={view.excludeSenior}
                  onChange={(excludeSenior) => onChange({ excludeSenior })}
                />
                <ToggleSwitch
                  label="Auto-apply only"
                  hint="Only Greenhouse, Lever, Ashby and Workable jobs, whose forms the app can fill in by itself."
                  on={view.autoApply}
                  onChange={(autoApply) => onChange({ autoApply })}
                />
              </div>
            </div>
          )}
        </div>
        <label className={`${styles.sort} ${styles.sortEnd}`} title={sort.hint}>
          <Icon name="sort" size={14} />
          <span className={styles.sortCap}>Sort</span>
          <select
            value={view.sort}
            onChange={(e) => {
              const next = SORTS.find((s) => s.value === e.target.value);
              onChange({ sort: e.target.value as View['sort'], dir: next?.firstDir ?? 'desc' });
            }}
          >
            {SORTS.map((s) => (
              <option key={s.value} value={s.value}>{s.label}</option>
            ))}
          </select>
        </label>
      </div>

      <ActiveFilters view={view} total={total} tabTotal={tabTotal} onChange={onChange} />
    </section>
  );
}

/** A select that looks like a pill, and says so when it is doing something. */
function Pill({ label, value, options, onChange }: { label: string; value: string; options: Option[]; onChange: (v: string) => void }) {
  const active = value !== options[0]?.value;
  // The native select sits invisibly over the pill, so the pill is as wide as
  // what it says now rather than as wide as its longest option.
  const shown = active ? (options.find((o) => o.value === value)?.label ?? value).replace(/ \(\d+\)$/, '') : label;
  return (
    <label className={`${styles.pill} ${active ? styles.pillOn : ''}`}>
      <span>{shown}</span>
      <Icon name="chevron" size={13} />
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} className={styles.pillSelect}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    </label>
  );
}

function ToggleSwitch({ label, hint, on, onChange }: { label: string; hint: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className={styles.toggleSwitch} title={hint}>
      <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} />
      <span className={styles.toggleSlider}></span>
      <span className={styles.toggleLabel}>{label}</span>
    </label>
  );
}

/** What is applied, in words, each removable on its own. */
function ActiveFilters({
  view,
  total,
  tabTotal,
  onChange,
}: {
  view: View;
  total: number;
  tabTotal: number;
  onChange: (patch: Partial<View>) => void;
}) {
  const labelOf = (options: Option[], value: string) => options.find((o) => o.value === value)?.label ?? value;
  const describe: Record<(typeof FILTER_KEYS)[number], () => string> = {
    q: () => `“${view.q}”`,
    minScore: () => `${view.minScore}%+ match`,
    postedWithin: () => labelOf(POSTED_OPTIONS, view.postedWithin),
    country: () => countryByCode(view.country)?.name ?? view.country,
    city: () => view.city,
    remote: () => WORK_MODE_LABELS[view.remote],
    minPay: () => labelOf(PAY_OPTIONS, view.minPay),
    maxYears: () => `${labelOf(YEARS_OPTIONS, view.maxYears)} (unstated kept)`,
    tier: () => TIER_LABELS[view.tier] ?? view.tier,
    company: () => view.company,
    notCompanies: () => '',
    autoApply: () => 'Auto-apply only',
    excludeSenior: () => 'Including senior roles',
    hiring: () => 'Hiring now',
    depth: () => (view.depth === 'deep' ? 'Read by AI' : 'Keywords only'),
  };
  const active = FILTER_KEYS.filter((k) => !isDefault(view, k));
  const narrowed = total !== tabTotal;
  const reset = (keys: readonly (typeof FILTER_KEYS)[number][]) =>
    onChange(Object.fromEntries(keys.map((k) => [k, DEFAULT_VIEW[k]])) as Partial<View>);

  if (active.length === 0) return null;

  return (
    <div className={styles.summary}>
      <span className={styles.count}>
        <strong>{total.toLocaleString()}</strong>
        {narrowed && tabTotal > 0 ? ` of ${tabTotal.toLocaleString()}` : ''}{' '}
        job{total === 1 ? '' : 's'}
        {narrowed ? ' match your filters' : ''}
      </span>
      {active.map((k) =>
        k === 'notCompanies' ? (
          view.notCompanies.map((name) => (
            <button
              key={`not:${name}`}
              type="button"
              className={styles.chip}
              onClick={() => onChange({ notCompanies: view.notCompanies.filter((c) => c !== name) })}
              title="Show this company again"
            >
              Not {name} <Icon name="x" size={12} />
            </button>
          ))
        ) : (
          <button key={k} type="button" className={styles.chip} onClick={() => reset([k])} title="Remove this filter">
            {describe[k]()} <Icon name="x" size={12} />
          </button>
        ),
      )}
      {active.length + Math.max(0, view.notCompanies.length - 1) > 1 && (
        <button type="button" className={styles.clearAll} onClick={() => reset(FILTER_KEYS)}>
          Clear all
        </button>
      )}
    </div>
  );
}
