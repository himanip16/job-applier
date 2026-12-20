'use client';

import { useEffect, useState, useRef, type ReactNode } from 'react';
import { api } from '../lib/api';
import { friendlyError } from '../lib/errors';
import { QuestionnaireFlow, Application, Question, QuestionType } from './QuestionnaireFlow';
import s from './questionnaire.module.css';

export interface QuestionGroup {
  key: string;
  question: any;
  applications: { id: string; company: string; title: string; prioritized: boolean }[];
}

export interface QuestionQueue {
  groups: QuestionGroup[];
  waiting: number;
  unlockable: number;
}

function mapQuestionType(fieldKind: string, options?: { label: string }[]): QuestionType {
  // fieldKind is the Prisma FieldKind enum (uppercase): SELECT/RADIO are
  // single-choice, MULTISELECT/CHECKBOX_GROUP are multi-choice. This used
  // to switch on lowercase values that never occur in the database, so
  // every choice question fell through to 'text' -> 'multi_select' below,
  // and the server rejected its array answer for single-choice fields
  // ("Choose an available answer for this question.").
  switch (fieldKind?.toUpperCase()) {
    case 'BOOLEAN': return 'yes_no';
    // A lone checkbox is a yes/no, usually consent (see QuestionField).
    case 'CONSENT':
    case 'CHECKBOX': return 'consent';
    case 'SELECT':
    case 'RADIO': {
      // Extraction sometimes stores no options for these; a choice
      // control with nothing to choose from cannot be answered, so
      // fall back to free text (the server accepts any string then).
      if (!options?.length) return 'text';
      // Bare Yes/No renders as the two big pills. Every other label set
      // (True/False, "Yes - I consent to...", ...) needs its exact labels,
      // because yes_no answers with 'yes'/'no', which only matches a
      // bare Yes/No option.
      if (options?.length === 2) {
        const normalized = options.map(o => o.label.toLowerCase().trim());
        if (normalized.includes('yes') && normalized.includes('no')) {
          return 'yes_no';
        }
      }
      return 'single_select';
    }
    case 'MULTISELECT':
    case 'CHECKBOX_GROUP':
    case 'MULTI_CHECKBOX': return 'multi_select';
    case 'UNKNOWN': return options?.length ? 'single_select' : 'text';
    default: return 'text';
  }
}

function convertToQuestions(
  groups: QuestionGroup[],
  processedQuestionIds: Set<string>,
  cancelledAppIds: Set<string>
): Question[] {
  return groups
    .filter(g => !processedQuestionIds.has(g.key))
    .filter(g => !g.applications.every(app => cancelledAppIds.has(app.id)))
    .map(g => {
      const hasOptions = g.question.options && g.question.options.length > 0;
      const label = g.question.rawLabel?.toLowerCase() || '';
      let type = mapQuestionType(g.question.fieldKind, g.question.options);

      // Infer type from question content if fieldKind is unclear
      if (type === 'text') {
        if (hasOptions) {
          // Only MULTISELECT/CHECKBOX_GROUP accept an array answer;
          // any other field with options is single-choice.
          type = 'single_select';
        } else if (label.includes('agree') || label.includes('consent') || label.includes('confirm') || label.includes('acknowledge')) {
          type = 'consent';
        } else if (label.includes('please click all that apply') || label.includes('select all that apply')) {
          type = 'multi_select';
        } else if (label.includes('how did you hear') || label.includes('where did you hear')) {
          type = 'multi_select';
        }
      }

      return {
        id: g.key,
        text: g.question.rawLabel || 'Question',
        description: g.question.helpText,
        category: g.question.reason === 'POLICY' ? 'POLICY' : undefined,
        required: g.question.required,
        type,
        options: hasOptions ? g.question.options.map((o: { label: string }) => o.label) : undefined,
        consentLabel: type === 'consent' ? 'I agree' : undefined,
        autofillNote: g.question.suggestionRationale,
        affectedApplications: g.applications
          .filter(app => !cancelledAppIds.has(app.id))
          .map(app => ({
            id: app.id,
            company: app.company,
            title: app.title,
            starred: app.prioritized,
          })),
      };
    })
    .filter(q => q.affectedApplications.length > 0);
}

function Notice({ kind, children, onDismiss }: {
  kind: 'note' | 'error';
  children: ReactNode;
  onDismiss: () => void;
}) {
  return (
    <div
      className={`${s.toast} ${kind === 'error' ? s.toastError : s.toastNote}`}
      role={kind === 'error' ? 'alert' : 'status'}
    >
      <span>{children}</span>
      <button className={s.toastClose} onClick={onDismiss} aria-label="Dismiss">×</button>
    </div>
  );
}

/** Restrict the queue to the questions waiting on one application. */
function scopeQueue(queue: QuestionQueue, applicationId?: string): QuestionQueue {
  if (!applicationId) return queue;
  const groups = queue.groups.flatMap((g) => {
    const applications = g.applications.filter((a) => a.id === applicationId);
    return applications.length ? [{ ...g, applications }] : [];
  });
  return { ...queue, groups, unlockable: groups.length ? 1 : 0 };
}

/** One answer is confirmed once, then written to every compatible waiting form. */
export function AllQuestions({ onClose, onNavigateToLibrary, auto = false, applicationId }: {
  onClose: () => void;
  onNavigateToLibrary?: () => void;
  auto?: boolean;
  /** Show only the questions blocking this application (from /questions?app=<id>). */
  applicationId?: string;
}) {
  const [queue, setQueue] = useState<QuestionQueue | null>(null);
  const [scopeLabel, setScopeLabel] = useState<{ company: string; title: string } | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [answered, setAnswered] = useState<Set<string>>(new Set());
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [deleted, setDeleted] = useState<Set<string>>(new Set());
  const [cancelledApps, setCancelledApps] = useState<Set<string>>(new Set());
  const processedRef = useRef(new Set<string>());
  const cancelledRef = useRef(new Set<string>());
  const [priorityBusy, setPriorityBusy] = useState<string | null>(null);
  const loadVersion = useRef(0);

  async function load() {
    const version = ++loadVersion.current;
    const raw = await api<QuestionQueue>('/api/questions');
    if (version !== loadVersion.current) return raw;
    if (applicationId) {
      const app = raw.groups.flatMap((g) => g.applications).find((a) => a.id === applicationId);
      if (app) setScopeLabel((prev) => prev ?? { company: app.company, title: app.title });
    }
    const next = scopeQueue(raw, applicationId);
    setQueue(next);
    setQuestions(convertToQuestions(next.groups, processedRef.current, cancelledRef.current));
    return next;
  }

  useEffect(() => {
    let mounted = true;
    setBusy(true);
    api<{ reused: number; resumeFailed: string[] }>('/api/questions/reuse', {
      method: 'POST',
      ...(applicationId ? { body: JSON.stringify({ applicationId }) } : {}),
    })
      .then(r => {
        if (!mounted) return;
        if (r.resumeFailed.length) setError('Saved answers were applied, but some applications could not resume. Reopen this queue to retry.');
        else if (r.reused) setNote(`${r.reused} saved answers reused automatically.`);
      })
      .catch(e => { if (mounted) setError(friendlyError(e, { title: "Couldn't reuse saved answers" })); })
      .then(async () => {
        if (!mounted) return;
        const next = await load();
        if (auto && !next.groups.length) onClose();
      })
      .catch(e => { if (mounted) setError(friendlyError(e, { title: "Couldn't load questions" })); })
      .finally(() => { if (mounted) setBusy(false); });
    return () => { mounted = false; loadVersion.current++; };
  }, [applicationId]);

  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 4000);
    return () => clearTimeout(t);
  }, [note]);

  async function handleAnswer(questionId: string, answer: any, remember: boolean) {
    loadVersion.current++;
    setBusy(true); setError(null); setNote(null);
    try {
      // QuestionnaireFlow consent answers are booleans; the queue API
      // stores a lone checkbox as 'yes'/'no' (as QuestionField does).
      const value = typeof answer === 'boolean' ? (answer ? 'yes' : 'no') : answer;
      const result = await api<{
        results: { key: string; ok: boolean; error?: string }[];
        unlocked: number; resumeFailed: string[];
      }>('/api/questions/answers', {
        method: 'POST',
        body: JSON.stringify({
          answers: [{ key: questionId, value, remember }],
        }),
      });

      if (result.results[0]?.ok) {
        processedRef.current.add(questionId);
        setAnswered(prev => new Set(prev).add(questionId));
        setQuestions(prev => prev.filter(q => q.id !== questionId));
        setQueue(prev => prev && {
          ...prev,
          groups: prev.groups.filter(g => g.key !== questionId),
        });

        if (result.resumeFailed.length) {
          setError('Answer saved. Some applications could not resume; reopen this queue to retry.');
        } else {
          setNote(`Answer saved. ${result.unlocked} application${result.unlocked === 1 ? '' : 's'} can continue.`);
        }
      } else {
        setError(result.results[0]?.error || 'Failed to save answer');
      }
    } catch (e) {
      setError(friendlyError(e, { title: "Couldn't save that answer" }));
    } finally {
      setBusy(false);
      void load().catch(e => setError(friendlyError(e, { title: 'Could not refresh questions' })));
    }
  }

  async function handleSkip(questionId: string) {
    // Skip removes the question without saving, but track it so it never reappears
    processedRef.current.add(questionId);
    setSkipped(prev => new Set(prev).add(questionId));
    setQuestions(prev => prev.filter(q => q.id !== questionId));
    setQueue(prev => prev && {
      ...prev,
      groups: prev.groups.filter(g => g.key !== questionId),
    });
  }

  /** Permanently delete the question (unlike Skip, which only hides it for
   *  this session). The server deletes the pending rows and resumes any
   *  application left with no open questions. */
  async function handleDeleteQuestion(questionId: string) {
    const q = questions.find((x) => x.id === questionId);
    if (!q) return;
    const n = q.affectedApplications.length;
    if (!window.confirm(
      `Delete "${q.text}"? It will be removed from ${n} application${n === 1 ? '' : 's'} waiting on it, and ${n === 1 ? 'that application' : 'those applications'} will try to continue without answering it. This cannot be undone.`,
    )) return;
    loadVersion.current++;
    setBusy(true); setError(null); setNote(null);
    try {
      const result = await api<{ unlocked: number; resumeFailed: string[] }>('/api/questions/delete', {
        method: 'POST',
        body: JSON.stringify({ key: questionId, ...(applicationId ? { applicationId } : {}) }),
      });
      processedRef.current.add(questionId);
      setDeleted(prev => new Set(prev).add(questionId));
      setQuestions(prev => prev.filter((x) => x.id !== questionId));
      setQueue(prev => prev && {
        ...prev,
        groups: prev.groups.filter(g => g.key !== questionId),
      });
      if (result.resumeFailed.length) {
        setError('Question deleted. Some applications could not resume; reopen this queue to retry.');
      } else {
        setNote(`Question deleted. ${result.unlocked} application${result.unlocked === 1 ? '' : 's'} can continue without it.`);
      }
    } catch (e) {
      setError(friendlyError(e, { title: "Couldn't delete that question" }));
    } finally {
      setBusy(false);
      void load().catch(e => setError(friendlyError(e, { title: 'Could not refresh questions' })));
    }
  }

  async function handleToggleStar(questionId: string, appId: string) {
    loadVersion.current++;
    setPriorityBusy(appId); setError(null);
    try {
      const group = queue?.groups.find(g => g.key === questionId);
      const app = group?.applications.find(a => a.id === appId);
      if (app) {
        await api(`/api/applications/${appId}/priority`, {
          method: 'PATCH',
          body: JSON.stringify({ prioritized: !app.prioritized }),
        });
        await load();
      }
    } catch (e) {
      setError(friendlyError(e, { title: "Couldn't update the priority" }));
    } finally {
      setPriorityBusy(null);
    }
  }

  async function handleCancelApplication(appId: string) {
    loadVersion.current++;
    setPriorityBusy(appId); setError(null); setNote(null);
    try {
      // TODO: Create backend endpoint to persist cancellation
      // await api(`/api/applications/${appId}/cancel`, { method: 'POST' });

      // Track cancelled app so its questions never reappear
      cancelledRef.current.add(appId);
      setCancelledApps(prev => new Set(prev).add(appId));

      const drop = (apps: { id: string }[]) => apps.filter(a => a.id !== appId);
      setQuestions(prev =>
        prev
          .map(q => ({ ...q, affectedApplications: drop(q.affectedApplications) as Application[] }))
          .filter(q => q.affectedApplications.length > 0));
      setQueue(prev => prev && {
        ...prev,
        groups: prev.groups
          .map(g => ({ ...g, applications: g.applications.filter(a => a.id !== appId) }))
          .filter(g => g.applications.length > 0),
      });
      setNote('Application removed. Its questions are gone.');
      void load().catch(e => setError(friendlyError(e, { title: "Couldn't refresh questions" })));
    } catch (e) {
      setError(friendlyError(e, { title: "Couldn't remove that application" }));
    } finally {
      setPriorityBusy(null);
    }
  }

  const handleFinish = () => {
    if (questions.length === 0) {
      onClose();
    }
  };

  if (!queue && busy) {
    return (
      <div className={s.page}>
        <p>Loading questions…</p>
      </div>
    );
  }

  if (questions.length === 0 && queue) {
    const totalProcessed = answered.size + skipped.size + deleted.size;
    return (
      <div className={s.page}>
        <header className={s.header}>
          <h1 className={s.title}>
            <span className={s.dot} aria-hidden />
            All questions processed!
          </h1>
          <button className={s.textBtn} onClick={onClose}>
            Close
          </button>
        </header>
        <div className={s.progress}>
          <div className={s.progressRow}>
            <span>
              <strong>{answered.size}</strong> answered · <strong>{skipped.size}</strong> skipped
              {deleted.size > 0 && <> · <strong>{deleted.size}</strong> deleted</>}
            </span>
            <span className={s.muted}>
              {queue.unlockable} application{queue.unlockable === 1 ? '' : 's'} can continue
            </span>
          </div>
        </div>
        {note && <Notice kind="note" onDismiss={() => setNote(null)}>{note}</Notice>}
        {error && <Notice kind="error" onDismiss={() => setError(null)}>{error}</Notice>}
      </div>
    );
  }

  return (
    <div className={s.page}>
      {note && <Notice kind="note" onDismiss={() => setNote(null)}>{note}</Notice>}
      {error && <Notice kind="error" onDismiss={() => setError(null)}>{error}</Notice>}
      <QuestionnaireFlow
        title={scopeLabel ? `Questions for ${scopeLabel.company}` : 'Answer once'}
        questions={questions}
        initialIndex={0}
        onAnswer={handleAnswer}
        onSkip={handleSkip}
        onDeleteQuestion={handleDeleteQuestion}
        onNavigateToLibrary={onNavigateToLibrary}
        onSaveAndClose={onClose}
        onFinish={handleFinish}
        onToggleStar={handleToggleStar}
        onCancelApplication={(id) => {
          if (window.confirm('Remove this application? Its questions will be dropped.')) {
            void handleCancelApplication(id);
          }
        }}
        removesAnswered
        answeredCount={answered.size}
        totalCount={answered.size + skipped.size + deleted.size + questions.length}
      />
    </div>
  );
}
