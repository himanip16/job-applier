import { matchCanonical } from './canonical.js';

export interface QueueQuestion {
  rawLabel: string;
  helpText?: string | null;
  fieldKind: string;
  options?: { label: string }[] | null;
}

export interface QuestionContext {
  id?: string;
  company: string;
  title: string;
  location?: string | null;
}

// Keep numbers, negation, country names and non-Latin text. Similar wording
// alone is not enough evidence to send the same answer to multiple employers.
export const questionText = (text: string) => text.normalize('NFKC').toLowerCase()
  .replace(/\(\s*(required|optional)\s*\)/g, '').replace(/\s+/g, ' ').trim()
  .replace(/[?*\s]+$/g, '');

export function questionKey(q: QueueQuestion, job: QuestionContext): string {
  const canonical = matchCanonical(q.rawLabel);
  const text = `${q.rawLabel} ${q.helpText ?? ''}`;
  const essay = q.fieldKind === 'TEXTAREA' || /\b(why|describe|explain|tell us|tell me|cover letter|motivation|essay)\b/i.test(text);
  const contextual = essay || canonical?.perCompany || /\b(this|your|our|the) (company|organization|organisation|role|position|job|team)\b|\b(if yes|if so|above|previous answer)\b/i.test(text);
  const workAuth = /authori[sz]|right to work|sponsor|visa/i.test(text);
  // Explicit country questions retain that country in the label. Ambiguous
  // work authorization is scoped to the job so it cannot cross jurisdictions.
  const explicitCountry = /\b(India|United States|USA|US|United Kingdom|UK|Canada|Germany|Australia)\b/.test(text);
  const context = contextual || (workAuth && !explicitCountry)
    ? [job.id ?? '', job.company, job.title, job.location ?? ''].map(questionText) : [];
  const kind = ['SELECT', 'RADIO'].includes(q.fieldKind) ? 'SINGLE_CHOICE'
    : ['MULTISELECT', 'CHECKBOX_GROUP'].includes(q.fieldKind) ? 'MULTI_CHOICE' : q.fieldKind;
  return `shared:${JSON.stringify([questionText(q.rawLabel), questionText(q.helpText ?? ''), kind,
    (q.options ?? []).map(o => questionText(o.label)).sort(), context])}`;
}

export function answerForQuestion(q: QueueQuestion, value: string | string[]): string | string[] | null {
  const multi = ['MULTISELECT', 'CHECKBOX_GROUP'].includes(q.fieldKind);
  if (multi !== Array.isArray(value)) return null;
  const values = Array.isArray(value) ? value : [value];
  if (!values.length || values.some(v => !v.trim())) return null;
  if (q.fieldKind === 'CHECKBOX' && !['yes', 'no'].includes(String(value).toLowerCase())) return null;
  if (!q.options?.length) return value;
  const mapped = values.map(v => q.options!.find(o => questionText(o.label) === questionText(v))?.label);
  if (mapped.some(v => v === undefined)) return null;
  return multi ? mapped as string[] : mapped[0]!;
}
