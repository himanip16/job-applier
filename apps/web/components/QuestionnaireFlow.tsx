'use client';

import { useState } from 'react';
import { Icon } from './Icon';
import s from './questionnaire.module.css';

export interface Application {
  id: string;
  company: string;
  title: string;
  starred?: boolean;
}

export type QuestionType =
  | 'yes_no'
  | 'text'
  | 'single_select' // dropdown
  | 'multi_select' // checkbox list
  | 'consent'; // one checkbox

export interface Question {
  id: string;
  text: string;
  description?: string;
  category?: string;
  required?: boolean;
  type: QuestionType;
  options?: string[];
  consentLabel?: string; // e.g. "Tick the box"
  // Why we could not auto-fill. Shown short, with details on demand.
  autofillNote?: string;
  affectedApplications: Application[];
}

type Answer = string | string[] | boolean;

interface Props {
  title?: string;
  questions: Question[];
  initialIndex?: number;
  onAnswer: (questionId: string, answer: Answer, remember: boolean) => void;
  onSkip?: (questionId: string) => void;
  /** Permanently delete this question (unlike Skip, which is session-local). */
  onDeleteQuestion?: (questionId: string) => void;
  onNavigateToLibrary?: () => void;
  onSaveAndClose?: () => void;
  onFinish?: () => void;
  onToggleStar?: (questionId: string, appId: string) => void;
  onCancelApplication?: (appId: string) => void;
  removesAnswered?: boolean;
  answeredCount?: number;
  totalCount?: number;
}

const isEmpty = (a: Answer | undefined) =>
  a === undefined || a === '' || a === false || (Array.isArray(a) && a.length === 0);

export function QuestionnaireFlow({
  title = 'Answer once',
  questions,
  initialIndex = 0,
  onAnswer,
  onSkip,
  onDeleteQuestion,
  onNavigateToLibrary,
  onSaveAndClose,
  onFinish,
  onToggleStar,
  onCancelApplication,
  removesAnswered = false,
  answeredCount = 0,
  totalCount = 0,
}: Props) {
  const [index, setIndex] = useState(initialIndex);
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [saved, setSaved] = useState<Set<string>>(new Set());
  // Saving to the library is the standard path. Only policy (sensitive)
  // questions are opt-in, and they start unchecked.
  const [rememberPolicy, setRememberPolicy] = useState(false);

  // Parent removes answered/skipped questions, so the index must stay put and be clamped
  const safeIndex = Math.min(index, Math.max(questions.length - 1, 0));
  const q = questions[safeIndex];
  if (!q) return null;

  const total = totalCount || questions.length;
  const savedCount = answeredCount || saved.size;
  const isFirst = safeIndex === 0;
  const isLast = safeIndex === questions.length - 1;
  const pct = total ? (savedCount / total) * 100 : 0;
  const answer = answers[q.id];
  const canSave = !isEmpty(answer) || (q.type === 'consent' && !q.required);
  const apps = q.affectedApplications;

  const set = (a: Answer) => setAnswers((p) => ({ ...p, [q.id]: a }));
  const toggleMulti = (opt: string) => {
    const cur = (answer as string[] | undefined) ?? [];
    set(cur.includes(opt) ? cur.filter((o) => o !== opt) : [...cur, opt]);
  };

  const goNext = () => {
    if (removesAnswered) {
      // current question just left the list; the next one slid into this index
      if (isLast) onFinish?.();
      return;
    }
    isLast ? onFinish?.() : setIndex(safeIndex + 1);
  };

  const save = () => {
    if (!canSave) return;
    onAnswer(q.id, answer ?? false, q.category === 'POLICY' ? rememberPolicy : true);
    if (!removesAnswered) {
      setSaved(new Set(saved).add(q.id));
    }
    goNext();
  };

  return (
    <>
      <header className={s.header}>
        <h1 className={s.title}>
          <span className={s.dot} aria-hidden />
          {title}
        </h1>
        <button className={s.textBtn} onClick={onSaveAndClose}>
          Save and close
        </button>
      </header>

      <div className={s.progress}>
        <div className={s.progressRow}>
          <span>
            <strong>{savedCount}</strong> of {total} answered
          </span>
          <span className={s.muted}>
            {total - savedCount} left to unlock your applications
          </span>
        </div>
        <div
          className={s.bar}
          role="progressbar"
          aria-valuenow={savedCount}
          aria-valuemin={0}
          aria-valuemax={total}
        >
          <div className={s.barFill} style={{ width: `${Math.max(pct, 1.5)}%` }} />
        </div>
      </div>

      <div className={s.layout}>
        <section className={s.card} key={q.id} aria-labelledby="q-title">
          <p className={s.eyebrow}>
            {q.category ? `${q.category} · ` : ''}
            {q.required ? 'Required' : 'Optional'}
          </p>
          <h2 id="q-title" className={s.question} data-long={q.text.length > 90}>
            {q.text}
          </h2>
          {q.description && <p className={s.description}>{q.description}</p>}

          {q.autofillNote && (
            <details className={s.note}>
              <summary>We could not fill this from your profile</summary>
              <p>{q.autofillNote}</p>
            </details>
          )}

          <div className={s.answer}>
            {q.type === 'yes_no' && (
              <div className={s.pills}>
                {['Yes', 'No'].map((o) => (
                  <button
                    key={o}
                    type="button"
                    aria-pressed={answer === o.toLowerCase()}
                    className={`${s.pill} ${answer === o.toLowerCase() ? s.pillOn : ''}`}
                    onClick={() => set(o.toLowerCase())}
                  >
                    {o}
                  </button>
                ))}
              </div>
            )}

            {q.type === 'text' && (
              <textarea
                className={s.input}
                rows={3}
                value={(answer as string) ?? ''}
                onChange={(e) => set(e.target.value)}
                placeholder="Type your answer"
              />
            )}

            {q.type === 'single_select' && (q.options && q.options.length <= 6 ? (
              // Short option lists (most radio groups) pick one, like the
              // multi-select chips but with radio behaviour: the answer
              // stays a single string the server accepts for SELECT/RADIO.
              <div className={s.chips} role="group" aria-label="Choose one">
                {q.options.map((o) => (
                  <label key={o} className={`${s.chip} ${answer === o ? s.chipOn : ''}`}>
                    <input
                      type="radio"
                      name={q.id}
                      checked={answer === o}
                      onChange={() => set(o)}
                    />
                    {o}
                  </label>
                ))}
              </div>
            ) : (
              <select
                className={s.input}
                value={(answer as string) ?? ''}
                onChange={(e) => set(e.target.value)}
              >
                <option value="">Select an option</option>
                {q.options?.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            ))}

            {q.type === 'multi_select' && (
              <div className={s.chips} role="group" aria-label="Select all that apply">
                {q.options?.map((o) => {
                  const on = ((answer as string[]) ?? []).includes(o);
                  return (
                    <label key={o} className={`${s.chip} ${on ? s.chipOn : ''}`}>
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() => toggleMulti(o)}
                      />
                      {o}
                    </label>
                  );
                })}
              </div>
            )}

            {q.type === 'consent' && (
              <label className={`${s.consent} ${answer === true ? s.consentOn : ''}`}>
                <input
                  type="checkbox"
                  checked={answer === true}
                  onChange={(e) => set(e.target.checked)}
                />
                {q.consentLabel ?? 'I agree'}
              </label>
            )}
          </div>

          <div className={s.remember}>
            {q.category === 'POLICY' ? (
              <label className={s.switch}>
                <input
                  type="checkbox"
                  checked={rememberPolicy}
                  onChange={(e) => setRememberPolicy(e.target.checked)}
                />
                <span className={s.track} aria-hidden />
                Save to library for future applications
              </label>
            ) : (
              <span className={s.muted}>Saved to your answer library for future applications.</span>
            )}
            {onNavigateToLibrary && (
              <button className={s.link} onClick={onNavigateToLibrary}>
                Answer Library
              </button>
            )}
          </div>

          <footer className={s.footer}>
            <div className={s.footerLeft}>
              <button
                className={s.textBtn}
                disabled={isFirst}
                onClick={() => setIndex(safeIndex - 1)}
              >
                Back
              </button>
              <button
                className={s.textBtn}
                onClick={() => {
                  onSkip?.(q.id);
                  goNext();
                }}
              >
                Skip for now
              </button>
              {onDeleteQuestion && (
                <button
                  className={s.deleteBtn}
                  onClick={() => onDeleteQuestion(q.id)}
                >
                  Delete question
                </button>
              )}
            </div>
            <button className={s.primary} disabled={!canSave} onClick={save}>
              {isLast ? 'Save and finish' : 'Save and next'}
              <Icon name="arrowRight" size={16} />
            </button>
          </footer>
        </section>

        <aside className={s.side} aria-label="Applications this answer fills">
          <p className={s.sideLabel}>This answer fills</p>
          <p className={s.sideCount}>{apps.length}</p>
          <p className={s.sideText}>
            {apps.length === 1 ? 'application' : 'applications'}. Star the ones you care
            about most and they go first.
          </p>
          <ul className={s.apps}>
            {apps.map((app) => (
              <li key={app.id} className={s.app}>
                <span className={s.avatar}>{app.company.charAt(0)}</span>
                <span className={s.appInfo}>
                  <span className={s.appTitle}>{app.title}</span>
                  <span className={s.appCompany}>{app.company}</span>
                </span>
                <div className={s.appActions}>
                  {onToggleStar && (
                    <button
                      className={`${s.star} ${app.starred ? s.starOn : ''}`}
                      aria-label={app.starred ? 'Remove priority' : 'Mark as priority'}
                      title={app.starred ? 'Remove priority' : 'Mark as priority'}
                      aria-pressed={!!app.starred}
                      onClick={() => onToggleStar(q.id, app.id)}
                    >
                      <Icon name="star" size={18} />
                    </button>
                  )}
                  {onCancelApplication && (
                    <button
                      className={s.cancel}
                      aria-label={`Remove ${app.title} at ${app.company}`}
                      title="Remove this application"
                      onClick={() => onCancelApplication(app.id)}
                    >
                      <Icon name="x" size={18} />
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </>
  );
}
