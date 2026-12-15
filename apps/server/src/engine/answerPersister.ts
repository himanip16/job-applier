import { getCanonical, questionKey, type FormField, type ResolvedAnswer } from '@ja/shared';
import { prisma } from '../lib/db.js';
import { bus } from '../lib/events.js';
import { rememberAnswer } from './answerBank.js';
import { thisApplicationOnly } from './browserEdits.js';

/**
 * Write the answers worth keeping into the bank, after a confirmed submit.
 * Doing it here rather than at resolve time means a run that dies halfway
 * never poisons the bank with values that were never actually accepted.
 */
const PERSONAL_KEYS = new Set(['gender', 'race', 'disability', 'veteran', 'caste', 'work_authorization', 'sponsorship']);

export async function persistLearnedAnswers(
  applicationId: string,
  profileId: string,
  fields: FormField[],
  answers: Map<string, ResolvedAnswer>,
  companyKey: string,
): Promise<void> {
  const byId = new Map(fields.map((f) => [f.id, f]));
  const application = await prisma.application.findUnique({ where: { id: applicationId }, include: { job: true } });
  let saved = 0;
  for (const [fieldId, answer] of answers) {
    if (!answer.remember) continue;
    if (thisApplicationOnly.has(answer)) continue;
    if (answer.source === 'GENERATED' || answer.source === 'SKIPPED') continue;
    if (PERSONAL_KEYS.has(answer.canonicalKey ?? '') && answer.source !== 'USER') continue;
    const field = byId.get(fieldId);
    if (!field || answer.value === null) continue;
    const canonical = answer.canonicalKey ? getCanonical(answer.canonicalKey) : undefined;
    await rememberAnswer({
      profileId,
      // Human answers retain the same scope as the shared question queue,
      // including country, employer context and available choices.
      canonicalKey: answer.source === 'USER' && application
        ? questionKey({ rawLabel: field.label, helpText: field.helpText, fieldKind: field.kind, options: field.options }, application.job)
        : answer.canonicalKey,
      rawLabel: field.label,
      value: answer.value,
      displayValue: answer.displayValue,
      fieldKind: field.kind,
      options: field.options,
      source: answer.source === 'USER' ? 'USER' : 'INFERRED',
      confidence: answer.confidence,
      scope: canonical?.perCompany ? 'PER_COMPANY' : 'GLOBAL',
      companyKey,
    });
    saved++;
  }
  if (saved) {
    await bus.emitEvent(
      applicationId,
      'MEMORY_WRITTEN',
      `Saved ${saved} answer${saved === 1 ? '' : 's'} to your answer bank. Future applications will reuse them.`,
    );
  }
}
