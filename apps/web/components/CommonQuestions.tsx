'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { COUNTRIES, countryByCode } from '@ja/shared/countries';
import { api, ApiError } from '../lib/api';
import { Icon } from './Icon';
import s from '../app/answers/answers.module.css';

interface Fact {
  id: string;
  key: string;
  label: string;
  value: string;
}

type QuestionCategory = 'Personal' | 'Work authorization' | 'Experience' | 'Compensation' | 'Availability' | 'Legal';

interface Question {
  key: string;
  label: string;
  category: QuestionCategory;
  inputType?: 'text' | 'number' | 'select' | 'yesno';
  placeholder?: string;
}

/**
 * The questions nearly every form asks. Answering them once here is what
 * stops the popup appearing on every application. Stored as profile facts;
 * shown on the Answers page, which is where a person looks for "my answers".
 */
const QUESTIONS: Question[] = [
  { key: 'citizenship.country', label: 'Citizenship country', category: 'Personal', inputType: 'select' },
  { key: 'identity.legal_name_matches_id', label: 'Legal name matches your government ID', category: 'Personal', inputType: 'yesno' },
  { key: 'work_auth.authorized', label: 'Legally authorized to work in the country of the role', category: 'Work authorization', inputType: 'yesno' },
  { key: 'work_auth.sponsorship_required', label: 'Requires visa sponsorship now or in future', category: 'Work authorization', inputType: 'yesno' },
  { key: 'experience.years_total', label: 'Years of professional experience', category: 'Experience', inputType: 'number', placeholder: 'e.g. 5' },
  { key: 'compensation.expectation', label: 'Salary expectation', category: 'Compensation', inputType: 'text', placeholder: 'e.g. $120,000' },
  { key: 'compensation.expectation_min', label: 'Minimum salary expectation', category: 'Compensation', inputType: 'text', placeholder: 'e.g. $100,000' },
  { key: 'compensation.expectation_max', label: 'Maximum salary expectation', category: 'Compensation', inputType: 'text', placeholder: 'e.g. $140,000' },
  { key: 'compensation.current', label: 'Current salary', category: 'Compensation', inputType: 'text', placeholder: 'e.g. $95,000' },
  { key: 'availability.notice_period', label: 'Notice period', category: 'Availability', inputType: 'text', placeholder: 'e.g. 2 weeks' },
  { key: 'availability.start_date', label: 'Earliest start date', category: 'Availability', inputType: 'text', placeholder: 'e.g. In 2 weeks' },
  { key: 'logistics.relocate', label: 'Willing to relocate', category: 'Availability', inputType: 'yesno' },
  { key: 'legal.age_18', label: 'At least 18 years old', category: 'Legal', inputType: 'yesno' },
  { key: 'legal.non_compete', label: 'Subject to a non-compete', category: 'Legal', inputType: 'yesno' },
  { key: 'legal.meets_min_qualifications', label: 'Certify you meet the minimum qualifications of jobs you apply to', category: 'Legal', inputType: 'yesno' },
  { key: 'history.worked_here_before', label: 'Previously worked for the companies you apply to', category: 'Legal', inputType: 'yesno' },
  { key: 'history.family_employed', label: 'Family member works at the companies you apply to', category: 'Legal', inputType: 'yesno' },
  { key: 'contact.sms_opt_in', label: 'Get recruiting updates by text message', category: 'Legal', inputType: 'yesno' },
  { key: 'history.source', label: 'How did you hear about this role', category: 'Legal', inputType: 'text', placeholder: 'e.g. LinkedIn' },
];

const CATEGORY_ORDER: QuestionCategory[] = [
  'Personal',
  'Work authorization',
  'Experience',
  'Compensation',
  'Availability',
  'Legal',
];

/** The current product shows how many applications a standing answer feeds. */
const USED_IN_APPLICATIONS = 3;

const COUNTRY_NAMES = COUNTRIES.map((c) => c.name);

type LoadState = 'loading' | 'success' | 'missing' | 'error';
type SaveState = 'saving' | 'saved' | 'error';
type Filter = 'all' | 'unanswered' | 'answered';

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'unanswered', label: 'Unanswered' },
  { id: 'answered', label: 'Answered' },
];

/** Seed facts use "Yes"/"No" while earlier UI builds saved lowercase. */
function normalizeYesNo(value: string | undefined): string {
  const v = (value ?? '').trim();
  const lower = v.toLowerCase();
  if (lower === 'yes' || lower === 'true') return 'Yes';
  if (lower === 'no' || lower === 'false') return 'No';
  return v;
}

/** Facts can hold either a country name or an ISO code; the select shows names. */
function normalizeCountry(value: string | undefined): string {
  const v = (value ?? '').trim();
  if (!v) return '';
  const byName = COUNTRIES.find((c) => c.name.toLowerCase() === v.toLowerCase());
  if (byName) return byName.name;
  return countryByCode(v)?.name ?? v;
}

function normalizeStored(q: Question, value: string | undefined): string {
  if (q.inputType === 'yesno') return normalizeYesNo(value);
  if (q.inputType === 'select') return normalizeCountry(value);
  return (value ?? '').trim();
}

function fieldId(key: string): string {
  return `fact-${key.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
}

function errorText(e: unknown, fallback: string): string {
  if (e instanceof ApiError) return e.message || fallback;
  return fallback;
}

export function CommonQuestions() {
  const [facts, setFacts] = useState<Fact[]>([]);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});
  const [saveStates, setSaveStates] = useState<Record<string, SaveState | undefined>>({});
  const [remember, setRemember] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState<Filter>('all');
  const savedTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  useEffect(() => {
    const timers = savedTimers.current;
    return () => {
      Object.values(timers).forEach(clearTimeout);
    };
  }, []);

  const load = useCallback(async (initial: boolean) => {
    if (initial) setLoadState('loading');
    try {
      const d = await api<{ profile: { facts: Fact[] } | null }>('/api/profile');
      if (!d.profile) {
        setLoadState('missing');
        setFacts([]);
        setLoadError(null);
        return;
      }
      const nextFacts = d.profile.facts;
      const nextDrafts: Record<string, string> = {};
      const nextRemember: Record<string, boolean> = {};
      for (const q of QUESTIONS) {
        const fact = nextFacts.find((f) => f.key === q.key);
        const value = normalizeStored(q, fact?.value);
        nextDrafts[q.key] = value;
        nextRemember[q.key] = Boolean(value);
      }
      setFacts(nextFacts);
      setDraftValues(nextDrafts);
      setRemember(nextRemember);
      setLoadError(null);
      setLoadState('success');
    } catch (e) {
      if (initial) {
        setLoadState('error');
        setFacts([]);
        setLoadError(errorText(e, "Couldn't load your profile."));
      }
    }
  }, []);

  useEffect(() => {
    void load(true);
  }, [load]);

  const valueOf = (key: string) => (facts.find((f) => f.key === key)?.value ?? '').trim();
  const isDone = (q: Question) => Boolean(valueOf(q.key));

  const answered = QUESTIONS.filter(isDone).length;
  const unanswered = QUESTIONS.length - answered;
  const pct = Math.round((answered / QUESTIONS.length) * 100);
  const allDone = answered === QUESTIONS.length;

  function markSaved(key: string) {
    setSaveStates((prev) => ({ ...prev, [key]: 'saved' }));
    clearTimeout(savedTimers.current[key]);
    savedTimers.current[key] = setTimeout(() => {
      setSaveStates((prev) => (prev[key] === 'saved' ? { ...prev, [key]: undefined } : prev));
    }, 2000);
  }

  async function saveFact(q: Question, value: string) {
    setSaveStates((prev) => ({ ...prev, [q.key]: 'saving' }));
    try {
      await api('/api/facts', {
        method: 'POST',
        body: JSON.stringify({ key: q.key, label: q.label, value }),
      });
      markSaved(q.key);
      await load(false);
    } catch {
      setSaveStates((prev) => ({ ...prev, [q.key]: 'error' }));
    }
  }

  async function clearFact(q: Question) {
    setSaveStates((prev) => ({ ...prev, [q.key]: 'saving' }));
    try {
      await api('/api/facts', {
        method: 'POST',
        body: JSON.stringify({ key: q.key, label: q.label, value: '' }),
      });
      markSaved(q.key);
      await load(false);
    } catch {
      setSaveStates((prev) => ({ ...prev, [q.key]: 'error' }));
    }
  }

  /** Save a non-empty answer; an empty answer clears what was remembered. */
  function commit(q: Question, raw: string) {
    const value = raw.trim();
    if (!value) {
      setRemember((prev) => ({ ...prev, [q.key]: false }));
      if (valueOf(q.key)) void clearFact(q);
      return;
    }
    setRemember((prev) => ({ ...prev, [q.key]: true }));
    void saveFact(q, value);
  }

  function chooseYesNo(q: Question, choice: 'Yes' | 'No') {
    const current = normalizeYesNo(draftValues[q.key] ?? valueOf(q.key));
    const next = current === choice ? '' : choice;
    setDraftValues((prev) => ({ ...prev, [q.key]: next }));
    if (!next) {
      setRemember((prev) => ({ ...prev, [q.key]: false }));
      if (valueOf(q.key)) void clearFact(q);
      return;
    }
    setRemember((prev) => ({ ...prev, [q.key]: true }));
    void saveFact(q, next);
  }

  function onRememberChange(q: Question, checked: boolean) {
    setRemember((prev) => ({ ...prev, [q.key]: checked }));
    if (checked) {
      const value = normalizeStored(q, draftValues[q.key] ?? valueOf(q.key));
      if (value) void saveFact(q, value);
    } else if (valueOf(q.key)) {
      void clearFact(q);
    }
  }

  function retrySave(q: Question) {
    const current = normalizeStored(q, draftValues[q.key] ?? valueOf(q.key));
    if (current) void saveFact(q, current);
    else void clearFact(q);
  }

  const groups = CATEGORY_ORDER.map((category) => ({
    category,
    questions: QUESTIONS.filter((q) => {
      if (q.category !== category) return false;
      const done = isDone(q);
      if (filter === 'unanswered') return !done;
      if (filter === 'answered') return done;
      return true;
    }),
  })).filter((g) => g.questions.length > 0);

  function renderControl(q: Question) {
    const savedValue = normalizeStored(q, valueOf(q.key));
    const currentValue = draftValues[q.key] ?? savedValue;
    const id = fieldId(q.key);
    const labelId = `${id}-label`;

    if (q.inputType === 'yesno') {
      const current = normalizeYesNo(currentValue);
      return (
        <div className={s.yesno} role="group" aria-labelledby={labelId}>
          {(['Yes', 'No'] as const).map((choice) => (
            <button
              key={choice}
              type="button"
              aria-pressed={current === choice}
              className={`${s.yesnoBtn} ${current === choice ? s.selected : ''}`}
              onClick={() => chooseYesNo(q, choice)}
            >
              {choice}
            </button>
          ))}
        </div>
      );
    }

    if (q.inputType === 'select') {
      const options = currentValue && !COUNTRY_NAMES.includes(currentValue)
        ? [currentValue, ...COUNTRY_NAMES]
        : COUNTRY_NAMES;
      return (
        <div className={s.selectWrap}>
          <select
            id={id}
            className={s.select}
            aria-label={q.label}
            value={currentValue}
            onChange={(e) => {
              const next = e.target.value;
              setDraftValues((prev) => ({ ...prev, [q.key]: next }));
              commit(q, next);
            }}
          >
            <option value="">Select a country</option>
            {options.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
          </select>
          <Icon name="chevron" size={15} className={s.selectIcon} />
        </div>
      );
    }

    return (
      <input
        id={id}
        className={`${s.textInput} ${q.inputType === 'number' ? s.shortInput : ''}`}
        type={q.inputType === 'number' ? 'number' : 'text'}
        inputMode={q.inputType === 'number' ? 'decimal' : undefined}
        aria-label={q.label}
        placeholder={q.placeholder ?? 'Add your answer'}
        value={currentValue}
        onChange={(e) => setDraftValues((prev) => ({ ...prev, [q.key]: e.target.value }))}
        onBlur={(e) => {
          const next = e.target.value.trim();
          if (next === savedValue) return;
          commit(q, next);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            e.currentTarget.blur();
          }
          if (e.key === 'Escape') {
            setDraftValues((prev) => ({ ...prev, [q.key]: savedValue }));
          }
        }}
      />
    );
  }

  function renderSaveState(q: Question) {
    const state = saveStates[q.key];
    if (!state) return null;
    if (state === 'saving') {
      return <span className={s.saveState} role="status">Saving…</span>;
    }
    if (state === 'saved') {
      return (
        <span className={s.saveState} role="status">
          <Icon name="check" size={12} /> Saved
        </span>
      );
    }
    return (
      <span className={`${s.saveState} ${s.saveError}`} role="alert">
        Couldn&apos;t save
        <button type="button" className={s.retryInline} onClick={() => retrySave(q)}>Retry</button>
      </span>
    );
  }

  if (loadState === 'loading') {
    return (
      <section aria-label="Common questions">
        <div className={s.stateCard} role="status">Loading your answers…</div>
      </section>
    );
  }

  if (loadState === 'missing') {
    return (
      <section aria-label="Common questions">
        <div className={s.stateCard}>
          These unlock once you have a profile. <Link href="/profile">Set it up</Link> — adding your resume is enough.
        </div>
      </section>
    );
  }

  if (loadState === 'error') {
    return (
      <section aria-label="Common questions">
        <div className={`${s.stateCard} ${s.stateCardError}`} role="alert">
          {loadError ?? "Couldn't load your profile."}{' '}
          <button type="button" className={s.retryBtn} onClick={() => void load(true)}>Try again</button>
        </div>
      </section>
    );
  }

  return (
    <section aria-label="Common questions">
      <div className={s.progressCard}>
        <div className={s.progressMain}>
          <div className={s.progressTop}>
            <span className={s.progressCount}>{answered} / {QUESTIONS.length}</span>
            <span className={s.progressLabel}>questions answered</span>
          </div>
          <div
            className={s.progressTrack}
            role="progressbar"
            aria-label="Questions answered"
            aria-valuemin={0}
            aria-valuemax={QUESTIONS.length}
            aria-valuenow={answered}
          >
            <span className={s.progressFill} style={{ width: `${pct}%` }} />
          </div>
        </div>
        <div className={`${s.unlockPill} ${allDone ? s.unlocked : ''}`}>
          <Icon name={allDone ? 'unlock' : 'lock'} size={17} />
          <span>{allDone ? 'Auto-apply unlocked' : `Finish all ${QUESTIONS.length} to unlock auto-apply`}</span>
        </div>
      </div>

      <div className={s.filtersRow}>
        <div className={s.filters} role="group" aria-label="Filter questions">
          {FILTERS.map((f) => {
            const count = f.id === 'all' ? QUESTIONS.length : f.id === 'unanswered' ? unanswered : answered;
            return (
              <button
                key={f.id}
                type="button"
                className={s.filter}
                aria-pressed={filter === f.id}
                onClick={() => setFilter(f.id)}
              >
                {f.label} {count}
              </button>
            );
          })}
        </div>
        <p className={s.tip}>Tip: keep &ldquo;Remember&rdquo; on to reuse an answer on future forms</p>
      </div>

      {groups.length === 0 ? (
        <div className={s.stateCard}>
          {filter === 'unanswered' ? 'Every question has an answer.' : 'No questions answered yet — pick an option above to save it here.'}
        </div>
      ) : groups.map(({ category, questions }) => (
        <div className={s.category} key={category}>
          <h2 className={s.categoryTitle}>{category}</h2>
          <div className={s.card}>
            {questions.map((q) => {
              const done = isDone(q);
              const isRemembered = remember[q.key] ?? false;
              const id = fieldId(q.key);
              const labelId = `${id}-label`;
              const label = (
                <>
                  <span className={`${s.dot} ${done ? s.dotDone : ''}`} aria-hidden />
                  {q.label}
                </>
              );
              return (
                <div className={s.row} key={q.key}>
                  <div className={s.info}>
                    {q.inputType === 'yesno' ? (
                      <span id={labelId} className={s.label}>{label}</span>
                    ) : (
                      <label id={labelId} htmlFor={id} className={s.label}>{label}</label>
                    )}
                    <div className={s.meta}>
                      <span className={s.used}>Used in {USED_IN_APPLICATIONS} applications</span>
                      <label className={s.remember}>
                        <span className={s.switch}>
                          <input
                            type="checkbox"
                            checked={isRemembered}
                            onChange={(e) => onRememberChange(q, e.target.checked)}
                            aria-label={`Remember ${q.label}`}
                          />
                          <span className={s.track} />
                        </span>
                        <span>Remember</span>
                      </label>
                      {renderSaveState(q)}
                    </div>
                  </div>
                  <div className={s.control}>{renderControl(q)}</div>
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </section>
  );
}
