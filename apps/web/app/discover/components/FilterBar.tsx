'use client';

import { useState } from 'react';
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

/**
 * Simplified filter bar with 5 primary filters visible, and the rest in a collapsible panel.
 */
export function FilterBar({
  view,
  typed,
  facets,
  total,
  onTyped,
  onChange,
}: {
  view: View;
  typed: string;
  facets: LeadPage['facets'];
  total: number;
  onTyped: (v: string) => void;
  onChange: (patch: Partial<View>) => void;
}) {
  const [showAllFilters, setShowAllFilters] = useState(false);
  const cities = facets.cities.filter((c) => !view.country || CITIES.find((x) => x.name === c.name)?.country === view.country);
  const withCount = (f: { name: string; count: number }, label = f.name): Option => ({ value: f.name, label: `${label} (${f.count})` });
  const sort = SORTS.find((s) => s.value === view.sort) ?? SORTS[0]!;

  // Check if any secondary filters are active
  const hasActiveSecondaryFilters =
    !isDefault(view, 'maxYears') ||
    !isDefault(view, 'tier') ||
    !isDefault(view, 'city') ||
    !isDefault(view, 'company') ||
    view.notCompanies.length > 0 ||
    !isDefault(view, 'autoApply') ||
    !isDefault(view, 'hiring') ||
    !isDefault(view, 'excludeSenior') ||
    !isDefault(view, 'depth');

  return (
    <section className={styles.filterCard} aria-label="Search and filter jobs">
      <div className={styles.searchRow}>
        <label className={styles.search}>
          <Icon name="search" size={17} />
          <span className="sr-only">Search jobs</span>
          <input
            type="search"
            value={typed}
            placeholder="Search role, company, city or skill — e.g. backend, Stripe, Kafka"
            onChange={(e) => onTyped(e.target.value)}
          />
          {typed && (
            <button type="button" className={styles.searchClear} onClick={() => onChange({ q: '' })} aria-label="Clear search">
              <Icon name="x" size={14} />
            </button>
          )}
        </label>
        <label className={styles.sort} title={sort.hint}>
          <Icon name="sort" size={15} />
          <span className={styles.sortCap}>Sort</span>
          <select value={view.sort} onChange={(e) => onChange({ sort: e.target.value as View['sort'] })}>
            {SORTS.map((s) => (
              <option key={s.value} value={s.value}>{s.label}</option>
            ))}
          </select>
        </label>
      </div>

      <div className={styles.filterRow} role="group" aria-label="Primary filters">
        <Pill label="Match" value={view.minScore} options={MATCH_OPTIONS} onChange={(minScore) => onChange({ minScore })} />
        <Pill label="Posted" value={view.postedWithin} options={POSTED_OPTIONS} onChange={(postedWithin) => onChange({ postedWithin })} />
        <Pill label="Pay" value={view.minPay} options={PAY_OPTIONS} onChange={(minPay) => onChange({ minPay })} />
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
        <button
          type="button"
          className={`${styles.pill} ${hasActiveSecondaryFilters ? styles.pillOn : ''}`}
          onClick={() => setShowAllFilters(!showAllFilters)}
          aria-expanded={showAllFilters}
        >
          <Icon name="sliders" size={13} />
          Filters
          {hasActiveSecondaryFilters && <Icon name="check" size={13} />}
        </button>
      </div>

      {showAllFilters && (
        <div className={styles.filterRow} role="group" aria-label="All filters">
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
      )}

      <ActiveFilters view={view} total={total} sortLabel={sort.label} onChange={onChange} />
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
  sortLabel,
  onChange,
}: {
  view: View;
  total: number;
  sortLabel: string;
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
    excludeSenior: () => 'No senior roles',
    hiring: () => 'Hiring now',
    depth: () => (view.depth === 'deep' ? 'Read by AI' : 'Keywords only'),
  };
  const active = FILTER_KEYS.filter((k) => !isDefault(view, k));
  const reset = (keys: readonly (typeof FILTER_KEYS)[number][]) =>
    onChange(Object.fromEntries(keys.map((k) => [k, DEFAULT_VIEW[k]])) as Partial<View>);

  return (
    <div className={styles.summary}>
      <span className={styles.count}>
        <strong>{total.toLocaleString()}</strong> job{total === 1 ? '' : 's'} · {sortLabel}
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
