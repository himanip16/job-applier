'use client';

import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { friendlyError } from '../../lib/errors';
import { Icon } from '../../components/Icon';
import { CommonQuestions } from '../../components/CommonQuestions';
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

/**
 * The memory, made inspectable and editable.
 *
 * An answer bank you cannot see is a liability: it is submitting things under
 * your name that you may have answered carelessly six months ago. Everything
 * in here is editable and deletable.
 */
export default function AnswersPage() {
  const [answers, setAnswers] = useState<Answer[]>([]);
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

  const load = () =>
    api<{ answers: Answer[] }>('/api/answers')
      .then((d) => setAnswers(d.answers))
      .catch((e) => setError(friendlyError(e, { title: "Couldn't load your answers" })));

  useEffect(() => {
    load();
  }, []);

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
      setError(friendlyError(e, { title: "Couldn't add that question" }));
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
        <span className={s.eyebrow}>Your answers</span>
        <h1>Answers</h1>
        <p className={s.sub}>Answer once. We fill it in on every application, however the form words the question.</p>
      </header>

      <CommonQuestions />

      <section className={s.remembered} aria-labelledby="remembered-heading">
        <div className={s.rememberedHead}>
          <div>
            <h2 className={s.rememberedTitle} id="remembered-heading">Remembered from your applications</h2>
            <p className={s.rememberedSub}>Answers you gave when a form asked something new. Reused automatically next time; edit anything that has gone stale.</p>
          </div>
          <div className={s.rememberedActions}>
            {answers.length > 0 && (
              <span className={s.countBadge}><strong>{answers.length}</strong> remembered</span>
            )}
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

        {adding && (
          <div className={s.addForm}>
            <div className={s.addFields}>
              <input
                autoFocus
                aria-label="Question, as a form would ask it"
                placeholder="Question, as a form would ask it"
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Escape') setAdding(false); }}
              />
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
            </div>
            <div className={s.editorActions}>
              <button
                type="button"
                className={`${s.rowBtn} ${s.rowBtnPrimary}`}
                disabled={!newLabel.trim() || !newValue.trim()}
                onClick={add}
              >
                Save question
              </button>
              <button
                type="button"
                className={s.rowBtn}
                onClick={() => { setAdding(false); setNewLabel(''); setNewValue(''); }}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {answers.length === 0 && !adding ? (
          <div className={s.stateCard}>
            Nothing yet. When a form asks something new, your answer is kept here. You can also add questions yourself.
          </div>
        ) : answers.length > 0 && (
          <div className={`${s.card} ${adding ? s.cardSpaced : ''}`}>
            {answers.map((a) => (
              <div className={s.customRow} key={a.id}>
                <div className={s.customInfo}>
                  {editing === a.id ? (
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
                    </div>
                  ) : (
                    <div className={s.customQuestion}>
                      <span className={`${s.dot} ${s.dotDone}`} aria-hidden />
                      {a.rawLabel}
                    </div>
                  )}
                  <p className={s.customMeta}>
                    {a.source === 'USER' ? 'You answered' : a.source === 'INFERRED' ? `Worked out from your resume · ${Math.round(a.confidence * 100)}% sure` : 'From your profile'}
                    {a.timesUsed > 0 && ` · used ${a.timesUsed}×`}
                  </p>
                </div>

                <div className={s.customSide}>
                  {editing === a.id ? (
                    <>
                      <div className={s.editorField}>
                        <span>Your answer</span>
                        <fieldset disabled={saving} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
                          {renderInput(a, draft, setDraft)}
                        </fieldset>
                      </div>
                      <p className={s.editorHelp} role="status">
                        {impact ? `Updates ${impact.queued} queued and ${impact.waiting} waiting applications, plus future matching forms.` : 'Checking affected applications…'}
                      </p>
                      {!!impact?.inProgress && (
                        <p className={s.editorWarn}>
                          {impact.inProgress} applications are active or awaiting review. Finish or stop them before editing, so an older answer cannot be submitted.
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
                    </>
                  ) : (
                    <>
                      <div className={s.customValue}>{a.displayValue}</div>
                      <div className={s.rowActions}>
                        <button type="button" className={s.rowBtn} disabled={saving} onClick={() => edit(a)}>Edit</button>
                        <button type="button" className={`${s.rowBtn} ${s.rowBtnDanger}`} disabled={saving} onClick={() => remove(a.id, a.rawLabel)}>Forget</button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
