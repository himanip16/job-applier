'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { api } from '../lib/api';
import { Icon } from './Icon';
import s from '../app/profile/profile.module.css';

interface Fact { id: string; key: string; label: string; value: string }

type QuestionCategory = 'Personal' | 'Work authorization' | 'Experience' | 'Compensation' | 'Availability' | 'Legal';

interface Question {
  key: string;
  label: string;
  category: QuestionCategory;
  inputType?: 'text' | 'number' | 'date' | 'select' | 'yesno';
  options?: string[];
}

interface AffectedApplication {
  id: string;
  company: string;
  title: string;
  starred?: boolean;
}

/**
 * The questions nearly every form asks. Answering them once here is what
 * stops the popup appearing on every application. Stored as profile facts;
 * shown on the Answers page, which is where a person looks for "my answers".
 */
const QUESTIONS: Question[] = [
  { key: 'citizenship.country', label: 'Citizenship country', category: 'Personal' },
  { key: 'identity.legal_name_matches_id', label: 'Legal name matches your government ID', category: 'Personal', inputType: 'yesno' },
  { key: 'work_auth.authorized', label: 'Legally authorized to work in the country of the role', category: 'Work authorization', inputType: 'yesno' },
  { key: 'work_auth.sponsorship_required', label: 'Requires visa sponsorship now or in future', category: 'Work authorization', inputType: 'yesno' },
  { key: 'work_auth.visa_status', label: 'Current visa / work authorization status', category: 'Work authorization' },
  { key: 'experience.years_total', label: 'Years of professional experience', category: 'Experience', inputType: 'number' },
  { key: 'compensation.expectation', label: 'Salary expectation', category: 'Compensation' },
  { key: 'compensation.expectation_min', label: 'Minimum salary expectation', category: 'Compensation' },
  { key: 'compensation.expectation_max', label: 'Maximum salary expectation', category: 'Compensation' },
  { key: 'availability.notice_period', label: 'Notice period', category: 'Availability' },
  { key: 'availability.start_date', label: 'Earliest start date', category: 'Availability', inputType: 'date' },
  { key: 'logistics.relocate', label: 'Willing to relocate', category: 'Availability', inputType: 'yesno' },
  { key: 'legal.age_18', label: 'At least 18 years old', category: 'Legal', inputType: 'yesno' },
  { key: 'legal.non_compete', label: 'Subject to a non-compete', category: 'Legal', inputType: 'yesno' },
  { key: 'legal.meets_min_qualifications', label: 'Certify you meet the minimum qualifications of jobs you apply to', category: 'Legal', inputType: 'yesno' },
  { key: 'history.worked_here_before', label: 'Previously worked for the companies you apply to', category: 'Legal', inputType: 'yesno' },
  { key: 'history.family_employed', label: 'Family member works at the companies you apply to', category: 'Legal', inputType: 'yesno' },
  { key: 'contact.sms_opt_in', label: 'Get recruiting updates by text message', category: 'Legal', inputType: 'yesno' },
  { key: 'history.source', label: 'How did you hear about this role', category: 'Legal' },
];

// Mock affected applications for demo
const MOCK_AFFECTED_APPS: AffectedApplication[] = [
  { id: '1', company: 'Twilio', title: 'Software Engineer (L2)', starred: true },
  { id: '2', company: 'Twilio', title: 'Software Development Engineer (L2)', starred: false },
  { id: '3', company: 'Twilio', title: 'Software Development Engineer (L3)', starred: false },
];

type LoadState = 'loading' | 'success' | 'missing' | 'error';
type SaveState = 'idle' | 'saving' | 'saved' | 'error';
type Filter = 'all' | 'unanswered' | 'answered';

export function CommonQuestions() {
  const [facts, setFacts] = useState<Fact[]>([]);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});
  const [saveStates, setSaveStates] = useState<Record<string, SaveState>>({});
  const [remember, setRemember] = useState<Record<string, boolean>>({});
  const [filter, setFilter] = useState<Filter>('all');
  const [openFills, setOpenFills] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoadState('loading');
    try {
      const d = await api<{ profile: { facts: Fact[] } | null }>('/api/profile');
      if (!d.profile) {
        setLoadState('missing');
        setFacts([]);
      } else {
        setLoadState('success');
        setFacts(d.profile.facts);
        // Sync draft values with loaded facts
        const newDrafts: Record<string, string> = {};
        const newRemember: Record<string, boolean> = {};
        d.profile.facts.forEach((f) => {
          newDrafts[f.key] = f.value;
          newRemember[f.key] = true;
        });
        setDraftValues(newDrafts);
        setRemember(newRemember);
      }
    } catch (e) {
      setLoadState('error');
      setFacts([]);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function save(key: string, label: string, value: string) {
    setSaveStates((prev) => ({ ...prev, [key]: 'saving' }));
    try {
      await api('/api/facts', { method: 'POST', body: JSON.stringify({ key, label, value }) });
      setSaveStates((prev) => ({ ...prev, [key]: 'saved' }));
      await load();
    } catch (e) {
      setSaveStates((prev) => ({ ...prev, [key]: 'error' }));
    }
  }

  async function clear(key: string, label: string) {
    setDraftValues((prev) => ({ ...prev, [key]: '' }));
    setSaveStates((prev) => ({ ...prev, [key]: 'saving' }));
    try {
      await api('/api/facts', { method: 'POST', body: JSON.stringify({ key, label, value: '' }) });
      setSaveStates((prev) => ({ ...prev, [key]: 'saved' }));
      await load();
    } catch (e) {
      setSaveStates((prev) => ({ ...prev, [key]: 'error' }));
    }
  }

  const valueOf = (key: string) => facts?.find((f) => f.key === key)?.value ?? '';
  const isDone = (q: Question) => Boolean(valueOf(q.key));
  const answered = QUESTIONS.filter(isDone).length;
  const unanswered = QUESTIONS.length - answered;
  const pct = Math.round((answered / QUESTIONS.length) * 100);

  const questionsByCategory = QUESTIONS.reduce((acc, q) => {
    if (filter === 'unanswered' && isDone(q)) return acc;
    if (filter === 'answered' && !isDone(q)) return acc;
    if (!acc[q.category]) acc[q.category] = [];
    acc[q.category].push(q);
    return acc;
  }, {} as Record<QuestionCategory, Question[]>);

  return (
    <section className={s.section}>
      <div className={s.sectionHead}>
        <h2>Common questions</h2>
        {loadState === 'success' && (
          <div className={s.qProgress}>
            <span className={s.counter}><strong>{answered}</strong> of {QUESTIONS.length} answered</span>
            <span className={s.progressTrack} aria-hidden><span className={s.progressFill} style={{ width: `${pct}%` }} /></span>
            {unanswered > 0 && <span className={s.qHint}>Finish these to unlock auto-apply.</span>}
          </div>
        )}
      </div>

      {loadState === 'success' && (
        <div className="tabs" role="group" aria-label="Filter questions">
          <button type="button" aria-selected={filter === 'all'} onClick={() => setFilter('all')}>All ({QUESTIONS.length})</button>
          <button type="button" aria-selected={filter === 'unanswered'} onClick={() => setFilter('unanswered')}>Unanswered ({unanswered})</button>
          <button type="button" aria-selected={filter === 'answered'} onClick={() => setFilter('answered')}>Answered ({answered})</button>
        </div>
      )}

      {loadState === 'missing' ? (
        <div className={s.locked}>
          These unlock once you have a profile. <Link href="/profile">Set it up</Link> — adding your resume is enough.
        </div>
      ) : loadState === 'loading' ? (
        <div className={s.locked}>Loading…</div>
      ) : loadState === 'error' ? (
        <div className={s.locked} style={{ color: 'var(--bad)' }}>
          Failed to load profile. <button onClick={() => load()} style={{ background: 'none', border: 'none', color: 'var(--accent)', cursor: 'pointer', textDecoration: 'underline' }}>Retry</button>
        </div>
      ) : (
        <div className={s.qList}>
          {Object.entries(questionsByCategory).map(([category, questions]) => (
            <div key={category} className={s.qCategory}>
              <h3 className={s.groupTitle}>{category}</h3>
              {questions.map((q) => {
                const savedValue = valueOf(q.key);
                const currentValue = draftValues[q.key] ?? savedValue;
                const isRemembered = remember[q.key] ?? false;
                const fillsOpen = openFills === q.key;
                return (
                  <div className={s.qItem} key={q.key}>
                    <div className={s.qMain}>
                      <label htmlFor={`fact-${q.key}`} className={s.qLabel}>{q.label}</label>
                      <div className={s.qMeta}>
                        <button
                          type="button"
                          className={s.fillsBtn}
                          aria-expanded={fillsOpen}
                          onClick={() => setOpenFills(fillsOpen ? null : q.key)}
                        >
                          Fills {MOCK_AFFECTED_APPS.length} applications
                          <Icon name="chevron" size={13} className={fillsOpen ? s.fillsChevronOpen : s.fillsChevron} />
                        </button>
                        <label className={s.rememberToggle}>
                          <span className={s.toggleSwitch}>
                            <input
                              type="checkbox"
                              checked={isRemembered}
                              onChange={(e) => setRemember((prev) => ({ ...prev, [q.key]: e.target.checked }))}
                              className={s.toggleInput}
                            />
                            <span className={s.toggleSlider} />
                          </span>
                          <span className={s.rememberText}>Save to library</span>
                        </label>
                        {renderSaveStatus(saveStates[q.key], () => save(q.key, q.label, currentValue))}
                      </div>
                      {fillsOpen && (
                        <div className={s.fillsPanel}>
                          <div className={s.applicationList}>
                            {MOCK_AFFECTED_APPS.map((app) => (
                              <div key={app.id} className={s.applicationItem}>
                                <div className={s.appIcon}>
                                  <span className={s.appIconLetter}>{app.company.charAt(0)}</span>
                                </div>
                                <div className={s.appInfo}>
                                  <div className={s.applicationTitle}>{app.title}</div>
                                  <div className={s.applicationCompany}>{app.company}</div>
                                </div>
                                <button type="button" className={`${s.starBtn} ${app.starred ? s.starred : ''}`} aria-label="Star application">
                                  <Icon name="star" size={14} />
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                    <div className={s.qControl}>
                      {renderInput(q, currentValue, savedValue, (v) => setDraftValues((prev) => ({ ...prev, [q.key]: v })), () => save(q.key, q.label, currentValue), () => clear(q.key, q.label))}
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
          {Object.keys(questionsByCategory).length === 0 && (
            <div className={s.locked}>Nothing {filter === 'unanswered' ? 'left to answer' : 'answered yet'}.</div>
          )}
        </div>
      )}
    </section>
  );
}

function renderInput(
  q: Question,
  value: string,
  savedValue: string,
  onChange: (v: string) => void,
  onSave: () => void,
  onClear: () => void,
) {
  const inputType = q.inputType || 'text';

  if (inputType === 'yesno') {
    return (
      <div className={s.answerOptions}>
        <button
          type="button"
          aria-pressed={value === 'yes'}
          className={`${s.answerButton} ${value === 'yes' ? s.selectedYes : ''}`}
          onClick={() => { onChange('yes'); onSave(); }}
        >
          Yes
        </button>
        <button
          type="button"
          aria-pressed={value === 'no'}
          className={`${s.answerButton} ${value === 'no' ? s.selectedNo : ''}`}
          onClick={() => { onChange('no'); onSave(); }}
        >
          No
        </button>
        {value && <button type="button" onClick={onClear} className={s.clearBtn}>Clear</button>}
      </div>
    );
  }

  const type = inputType === 'number' ? 'number' : inputType === 'date' ? 'date' : 'text';
  return (
    <div className={s.qInputRow}>
      <input
        id={`fact-${q.key}`}
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={(e) => {
          const v = e.target.value.trim();
          if (v && v !== savedValue) onSave();
        }}
        placeholder="Not set — you'll be asked"
      />
      {value && <button type="button" onClick={onClear} className={s.clearBtn}>Clear</button>}
    </div>
  );
}

function renderSaveStatus(state: SaveState | undefined, onRetry?: () => void) {
  if (state === 'saving') {
    return <span className="muted" style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>Saving…</span>;
  }
  if (state === 'saved') {
    return (
      <span className={s.savedNote}>
        <Icon name="check" size={13} /> Saved
      </span>
    );
  }
  if (state === 'error') {
    return (
      <span style={{ fontSize: '0.75rem', color: 'var(--bad)' }}>
        Failed to save
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            style={{ background: 'none', border: 'none', color: 'var(--accent)', cursor: 'pointer', textDecoration: 'underline', marginLeft: '0.5rem', fontSize: '0.75rem' }}
          >
            Retry
          </button>
        )}
      </span>
    );
  }
  return null;
}
