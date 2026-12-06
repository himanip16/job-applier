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

export function CommonQuestions() {
  const [facts, setFacts] = useState<Fact[]>([]);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});
  const [saveStates, setSaveStates] = useState<Record<string, SaveState>>({});
  const [remember, setRemember] = useState<Record<string, boolean>>({});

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
  const answered = QUESTIONS.filter((q) => valueOf(q.key)).length;

  const questionsByCategory = QUESTIONS.reduce((acc, q) => {
    if (!acc[q.category]) acc[q.category] = [];
    acc[q.category].push(q);
    return acc;
  }, {} as Record<QuestionCategory, Question[]>);

  return (
    <section className={s.section}>
      <div className={s.sectionHead}>
        <div className={s.sectionTitle}>
          <span className={s.sectionIcon}><Icon name="checkCircle" size={18} /></span>
          <div>
            <h2>Common questions</h2>
            <p>Asked on nearly every form. Answer once here and they are filled for you; leave one blank and you are asked the first time it comes up. Changes save automatically.</p>
          </div>
        </div>
        {loadState === 'success' && (
          <span className={s.counter}><strong>{answered}</strong> of {QUESTIONS.length} answered</span>
        )}
      </div>

      {loadState === 'missing' ? (
        <div className={s.locked}>
          These unlock once you have a profile. <Link href="/profile">Set it up</Link> — adding your resume is enough.
        </div>
      ) : loadState === 'loading' ? (
        <div className={s.locked}>Loading…</div>
      ) : loadState === 'error' ? (
        <div className={s.locked} style={{ color: 'var(--bad)' }}>
          Failed to load profile. <button onClick={() => load()} style={{ background: 'none', border: 'none', color: 'var(--link)', cursor: 'pointer', textDecoration: 'underline' }}>Retry</button>
        </div>
      ) : (
        <div className={s.questionCards}>
          {Object.entries(questionsByCategory).map(([category, questions]) => (
            <div key={category} style={{ marginBottom: '2rem' }}>
              <h3 style={{ fontSize: '1rem', fontWeight: 600, marginBottom: '1rem', color: 'var(--text-muted)' }}>{category}</h3>
              {questions.map((q) => {
                const savedValue = valueOf(q.key);
                const currentValue = draftValues[q.key] ?? savedValue;
                const isRemembered = remember[q.key] ?? false;
                return (
                  <div className={s.questionCard} key={q.key}>
                    <div className={s.questionCardMain}>
                      <label htmlFor={`fact-${q.key}`} className={s.questionLabel}>{q.label}</label>
                      {renderInput(q, currentValue, savedValue, (v) => setDraftValues((prev) => ({ ...prev, [q.key]: v })), () => save(q.key, q.label, currentValue), () => clear(q.key, q.label))}
                      {renderSaveStatus(saveStates[q.key], () => save(q.key, q.label, currentValue))}

                      {/* Remember toggle */}
                      <label className={s.rememberToggle}>
                        <div className={s.toggleSwitch}>
                          <input
                            type="checkbox"
                            checked={isRemembered}
                            onChange={(e) => setRemember((prev) => ({ ...prev, [q.key]: e.target.checked }))}
                            className={s.toggleInput}
                          />
                          <span className={s.toggleSlider} />
                        </div>
                        <span className={s.rememberText}>Remember for future applications</span>
                      </label>

                      <Link href="/answers" className={s.libraryLink}>
                        Answer Library
                      </Link>
                    </div>

                    {/* Right panel - Affected applications */}
                    <aside className={s.questionCardSidebar}>
                      <div className={s.sidebarHeader}>
                        <h3 className={s.sidebarTitle}>THIS ANSWER FILLS</h3>
                      </div>
                      <div className={s.sidebarCount}>
                        <span className={s.countNumber}>{MOCK_AFFECTED_APPS.length}</span>
                        <span className={s.countText}>
                          {MOCK_AFFECTED_APPS.length === 1 ? 'application' : 'applications'}.
                        </span>
                      </div>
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
                            <button className={`${s.starBtn} ${app.starred ? s.starred : ''}`}>
                              <Icon name="star" size={16} />
                            </button>
                          </div>
                        ))}
                      </div>
                    </aside>
                  </div>
                );
              })}
            </div>
          ))}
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
          className={`${s.answerButton} ${value === 'yes' ? s.selectedYes : ''}`}
          onClick={() => { onChange('yes'); onSave(); }}
        >
          Yes
        </button>
        <button
          className={`${s.answerButton} ${value === 'no' ? s.selectedNo : ''}`}
          onClick={() => { onChange('no'); onSave(); }}
        >
          No
        </button>
        {value && <button onClick={onClear} className={s.clearBtn}>Clear</button>}
      </div>
    );
  }

  if (inputType === 'number') {
    return (
      <div style={{ display: 'flex', gap: '1rem', alignItems: 'center' }}>
        <input
          id={`fact-${q.key}`}
          type="number"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={() => value && value !== savedValue && onSave()}
          placeholder="Not set — you'll be asked"
          style={{ flex: 1 }}
        />
        {value && <button onClick={onClear} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontSize: '0.875rem' }}>Clear</button>}
      </div>
    );
  }

  if (inputType === 'date') {
    return (
      <div style={{ display: 'flex', gap: '1rem', alignItems: 'center' }}>
        <input
          id={`fact-${q.key}`}
          type="date"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={() => value && value !== savedValue && onSave()}
          style={{ flex: 1 }}
        />
        {value && <button onClick={onClear} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontSize: '0.875rem' }}>Clear</button>}
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', gap: '1rem', alignItems: 'center' }}>
      <input
        id={`fact-${q.key}`}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={(e) => {
          const v = e.target.value.trim();
          if (v && v !== savedValue) onSave();
        }}
        placeholder="Not set — you'll be asked"
        style={{ flex: 1 }}
      />
      {value && <button onClick={onClear} style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontSize: '0.875rem' }}>Clear</button>}
    </div>
  );
}

function renderSaveStatus(state: SaveState | undefined, onRetry?: () => void) {
  if (state === 'saving') {
    return <span className="muted" style={{ fontSize: '0.875rem', color: 'var(--text-muted)' }}>Saving…</span>;
  }
  if (state === 'saved') {
    return <Icon name="check" size={16} className={s.tick} />;
  }
  if (state === 'error') {
    return (
      <span style={{ fontSize: '0.875rem', color: 'var(--bad)' }}>
        Failed to save
        {onRetry && (
          <button
            onClick={onRetry}
            style={{ background: 'none', border: 'none', color: 'var(--link)', cursor: 'pointer', textDecoration: 'underline', marginLeft: '0.5rem', fontSize: '0.875rem' }}
          >
            Retry
          </button>
        )}
      </span>
    );
  }
  return null;
}
