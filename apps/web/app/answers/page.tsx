'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { api } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import { Icon } from '../../components/Icon';
import { renderInput, isAnswered, type AnswerValue } from '../../components/QuestionField';
import s from './answers.module.css';

interface Answer {
  id: string;
  canonicalKey: string | null;
  rawLabel: string;
  displayValue: string;
  fieldKind: string;
  value: AnswerValue;
  options: { label: string; value?: string }[] | null;
  source: 'USER' | 'PROFILE' | 'INFERRED';
  confidence: number;
  scope: string;
  timesUsed: number;
  lastUsedAt: string | null;
  updatedAt: string;
}

type SourceFilter = 'ALL' | Answer['source'];

const SOURCE_FILTERS: { id: SourceFilter; label: string }[] = [
  { id: 'ALL', label: 'All saved' },
  { id: 'USER', label: 'You answered' },
  { id: 'PROFILE', label: 'From profile' },
  { id: 'INFERRED', label: 'From resume' },
];

function sourceLabel(a: Answer): string {
  if (a.source === 'USER') return 'You answered';
  if (a.source === 'INFERRED') return `Worked out from your resume · ${Math.round(a.confidence * 100)}% sure`;
  return 'From your profile';
}

function badgeClass(source: Answer['source']): string {
  if (source === 'USER') return s.badgeUser ?? '';
  if (source === 'INFERRED') return s.badgeInferred ?? '';
  return s.badgeProfile ?? '';
}

function formatDate(iso: string): string | null {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? null
    : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

/**
 * The saved answer bank, made inspectable and editable.
 *
 * Only answers live here — everything in this list has already been answered
 * and will be reused automatically. Questions that still need an answer are
 * on /questions, not here. An answer bank you cannot see is a liability: it
 * is submitting things under your name that you may have answered carelessly
 * six months ago. Everything in here is editable and deletable.
 */
export default function AnswersPage() {
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<AnswerValue>('');
  const [impact, setImpact] = useState<{ queued: number; waiting: number; inProgress: number; updatedAt: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [draftLabel, setDraftLabel] = useState('');
  const [adding, setAdding] = useState(false);
  const [newLabel, setNewLabel] = useState('');
  const [newValue, setNewValue] = useState('');
  const [query, setQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('ALL');

  const load = () =>
    api<{ answers: Answer[] }>('/api/answers')
      .then((d) => setAnswers(d.answers))
      .catch((e) => setError(friendlyError(e, { title: "Couldn't load your answers" })))
      .finally(() => setLoading(false));

  useEffect(() => {
    load();
  }, []);

  const totalUsed = useMemo(() => answers.reduce((n, a) => n + (a.timesUsed || 0), 0), [answers]);
  const userCount = useMemo(() => answers.filter((a) => a.source === 'USER').length, [answers]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return answers.filter((a) => {
      if (sourceFilter !== 'ALL' && a.source !== sourceFilter) return false;
      if (!q) return true;
      return a.rawLabel.toLowerCase().includes(q) || a.displayValue.toLowerCase().includes(q);
    });
  }, [answers, query, sourceFilter]);

  async function save(id: string) {
    if (!draftLabel.trim() || !isAnswered(draft) || !impact) return;
    setSaving(true);
    try {
      const result = await api<{ affected: { queued: number; waiting: number } }>(`/api/answers/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          rawLabel: draftLabel.trim(),
          displayValue: Array.isArray(draft) ? draft.join(', ') : draft.trim(),
          value: draft,
          expectedUpdatedAt: impact.updatedAt,
          expectedAffected: impact.queued + impact.waiting,
        }),
      });
      setEditing(null);
      setError(null);
      setNote(`Answer updated for ${result.affected.queued} queued and ${result.affected.waiting} waiting applications. Future matching forms will use it automatically.`);
      await load();
    } catch (e) {
      setError(friendlyError(e, { title: "Couldn't save that answer" }));
    } finally {
      setSaving(false);
    }
  }

  async function edit(a: Answer) {
    setEditing(a.id);
    setDraft(a.value ?? a.displayValue);
    setDraftLabel(a.rawLabel);
    setImpact(null);
    setError(null);
    setNote(null);
    try {
      setImpact(await api(`/api/answers/${a.id}/impact`));
    } catch (e) {
      setError(friendlyError(e, { title: "Couldn't check that answer" }));
    }
  }

  async function add() {
    if (!newLabel.trim() || !newValue.trim()) return;
    try {
      await api('/api/answers', {
        method: 'POST',
        body: JSON.stringify({ rawLabel: newLabel.trim(), displayValue: newValue.trim() }),
      });
      setAdding(false);
      setNewLabel('');
      setNewValue('');
      setError(null);
      await load();
    } catch (e) {
      setError(friendlyError(e, { title: "Couldn't add that answer" }));
    }
  }

  async function remove(id: string, label: string) {
    if (!confirm(`Forget your answer to "${label}"? You will be asked again next time.`)) return;
    try {
      await api(`/api/answers/${id}`, { method: 'DELETE' });
      setError(null);
      if (editing === id) setEditing(null);
      await load();
    } catch (e) {
      setError(friendlyError(e, { title: "Couldn't forget that answer" }));
    }
  }

  return (
    <div className={s.page}>
      <header className={s.header}>
        <span className={s.eyebrow}>Your answer bank</span>
        <h1>Answers</h1>
        <p className={s.sub}>
          Saved answers only — each one is filled in automatically on every matching application,
          however the form words the question. Questions that still need an answer live in{' '}
          <Link href="/questions">Questions</Link>.
        </p>
      </header>

      {answers.length > 0 && (
        <dl className={s.statStrip} aria-label="Answer bank summary">
          <div className={s.stat}>
            <dt>Saved answers</dt>
            <dd>{answers.length}</dd>
          </div>
          <div className={s.stat}>
            <dt>Reused on forms</dt>
            <dd>{totalUsed}×</dd>
          </div>
          <div className={s.stat}>
            <dt>Answered by you</dt>
            <dd>{userCount}</dd>
          </div>
        </dl>
      )}

      <section className={s.remembered} aria-labelledby="remembered-heading">
        <div className={s.rememberedHead}>
          <div>
            <h2 className={s.rememberedTitle} id="remembered-heading">Saved answers</h2>
            <p className={s.rememberedSub}>Edit anything that has gone stale, or forget an answer and you will be asked again next time.</p>
          </div>
          <div className={s.rememberedActions}>
            {!adding && (
              <button type="button" className={s.addBtn} onClick={() => { setAdding(true); setError(null); }}>
                <Icon name="plus" size={15} />
                Add question
              </button>
            )}
          </div>
        </div>

        {error && <div className={s.noticeBad} role="alert">{error}</div>}
        {note && <div className={s.noticeGood} role="status">{note}</div>}

        {answers.length > 0 && (
          <div className={s.toolbar}>
            <label className={s.searchWrap}>
              <Icon name="search" size={15} className={s.searchIcon} />
              <input
                type="search"
                aria-label="Search saved answers"
                placeholder="Search saved answers…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <div className={s.chips} role="group" aria-label="Filter by where the answer came from">
              {SOURCE_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className={`${s.chip} ${sourceFilter === f.id ? s.chipActive : ''}`}
                  aria-pressed={sourceFilter === f.id}
                  onClick={() => setSourceFilter(f.id)}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {adding && (
          <div className={s.addForm}>
            <div className={s.addFields}>
              <label className={s.editorField}>
                <span>Question, as a form would ask it</span>
                <input
                  autoFocus
                  aria-label="Question, as a form would ask it"
                  placeholder="Question, as a form would ask it"
                  value={newLabel}
                  onChange={(e) => setNewLabel(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Escape') setAdding(false); }}
                />
              </label>
              <label className={s.editorField}>
                <span>Your answer</span>
                <input
                  aria-label="Your answer"
                  placeholder="Your answer"
                  value={newValue}
                  onChange={(e) => setNewValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void add();
                    if (e.key === 'Escape') setAdding(false);
                  }}
                />
              </label>
            </div>
            <div className={s.editorActions}>
              <button
                type="button"
                className={`${s.rowBtn} ${s.rowBtnPrimary}`}
                disabled={!newLabel.trim() || !newValue.trim()}
                onClick={add}
              >
                Save answer
              </button>
              <button type="button" className={s.rowBtn} onClick={() => { setAdding(false); setNewLabel(''); setNewValue(''); }}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {loading && answers.length === 0 && !adding ? (
          <div className={s.stateCard} role="status">Loading your saved answers…</div>
        ) : answers.length === 0 && !adding ? (
          <div className={`${s.stateCard} ${s.emptyCard}`}>
            <h3>Nothing saved yet</h3>
            <p>
              When a form asks something new and you answer it in <Link href="/questions">Questions</Link>,
              your answer is kept here and reused on every application after that. You can also add one yourself.
            </p>
          </div>
        ) : visible.length === 0 ? (
          <div className={s.stateCard}>
            No saved answers match your search. Answers that still need answering are in{' '}
            <Link href="/questions">Questions</Link>.{' '}
            <button
              type="button"
              className={s.textLinkBtn}
              onClick={() => { setQuery(''); setSourceFilter('ALL'); }}
            >
              Clear search
            </button>
          </div>
        ) : (
          <div className={s.answerList}>
            {visible.map((a) => {
              const updated = formatDate(a.updatedAt);
              return (
                <article className={`${s.answerCard} ${editing === a.id ? s.answerCardEditing : ''}`} key={a.id}>
                  {editing === a.id ? (
                    <div className={s.editorGrid}>
                      <div className={s.editorField}>
                        <span>Question wording</span>
                        <input
                          className={s.editorInput}
                          aria-label="Question wording"
                          disabled={Boolean(a.canonicalKey?.startsWith('shared:')) || saving}
                          value={draftLabel}
                          onChange={(e) => setDraftLabel(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Escape') setEditing(null); }}
                        />
                        <p className={`${s.customMeta} ${s.badgeRow}`}>
                          <span className={`${s.badge} ${badgeClass(a.source)}`}>{sourceLabel(a)}</span>
                        </p>
                      </div>
                      <div>
                        <div className={s.editorField}>
                          <span>Your answer</span>
                          <fieldset disabled={saving} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
                            {renderInput(a, draft, setDraft)}
                          </fieldset>
                        </div>
                        <p className={s.editorHelp} role="status">
                          {!impact
                            ? 'Checking affected applications…'
                            : impact.inProgress > 0
                              ? 'Saving is paused while this answer is in use below — queued and waiting forms will update once it clears.'
                              : `Updates ${impact.queued} queued and ${impact.waiting} waiting applications, plus future matching forms.`}
                        </p>
                        {!!impact?.inProgress && (
                          <p className={s.editorWarn}>
                            {impact.inProgress} application{impact.inProgress === 1 ? '' : 's'} using this answer {impact.inProgress === 1 ? 'is' : 'are'} being filled or submitted right now. Let {impact.inProgress === 1 ? 'it' : 'them'} finish, then save — unrelated applications no longer block this edit.
                          </p>
                        )}
                        <div className={s.rowActions}>
                          <button
                            type="button"
                            className={`${s.rowBtn} ${s.rowBtnPrimary}`}
                            disabled={saving || !impact || impact.inProgress > 0 || !isAnswered(draft)}
                            onClick={() => save(a.id)}
                          >
                            {saving ? 'Updating…' : 'Save & update forms'}
                          </button>
                          <button type="button" className={s.rowBtn} disabled={saving} onClick={() => setEditing(null)}>Cancel</button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className={s.cardTop}>
                        <h3 className={s.cardQuestion}>{a.rawLabel}</h3>
                        <span className={`${s.badge} ${badgeClass(a.source)}`}>{sourceLabel(a)}</span>
                      </div>
                      <p className={s.valuePanel}>{a.displayValue}</p>
                      <div className={s.cardFoot}>
                        <p className={s.customMeta}>
                          {a.timesUsed > 0 ? `Used ${a.timesUsed}×` : 'Not used yet'}
                          {updated && ` · Updated ${updated}`}
                        </p>
                        <div className={s.rowActions}>
                          <button type="button" className={s.rowBtn} disabled={saving} onClick={() => edit(a)}>Edit</button>
                          <button type="button" className={`${s.rowBtn} ${s.rowBtnDanger}`} disabled={saving} onClick={() => remove(a.id, a.rawLabel)}>Forget</button>
                        </div>
                      </div>
                    </>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
