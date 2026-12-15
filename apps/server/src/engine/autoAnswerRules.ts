/**
 * Auto-answer rules for common low-risk questions.
 *
 * These rules provide default answers for questions that:
 * 1. Don't carry legal significance
 * 2. Have a reasonable default that applies to most candidates
 * 3. Can be overridden by the human if needed
 *
 * Note: Work authorization and sponsorship are handled by the workRights module
 * which has more sophisticated logic based on citizenship, residence, and permits.
 */

import type { FormField, AnswerGap } from '@ja/shared';

export interface AutoAnswer {
  value: string | string[];
  displayValue: string;
  rationale: string;
}

/**
 * Check if a question can be auto-answered based on its label.
 * Returns the auto-answer if applicable, null otherwise.
 */
export function tryAutoAnswer(field: FormField): AutoAnswer | null {
  const label = field.label.toLowerCase();
  const helpText = (field.helpText ?? '').toLowerCase();

  // Referral questions - default to "No"
  if (/referred|referral|recommend|know someone/i.test(label) && /senior leader|decision maker|client|partner|vendor/i.test(label)) {
    if (field.kind === 'SELECT' || field.kind === 'RADIO') {
      const noOption = field.options?.find(o => /no|none/i.test(o.label));
      if (noOption) {
        return {
          value: noOption.value ?? noOption.label,
          displayValue: noOption.label,
          rationale: 'Defaulted to "No" for referral question. Override if you were actually referred.',
        };
      }
    }
    if (field.kind === 'TEXT' || field.kind === 'TEXTAREA') {
      return {
        value: 'No',
        displayValue: 'No',
        rationale: 'Defaulted to "No" for referral question. Override if you were actually referred.',
      };
    }
  }

  // Source questions - default to "Direct application" or similar
  if (/how did you hear|where did you hear|source|referral source/i.test(label)) {
    if (field.kind === 'SELECT' || field.kind === 'RADIO') {
      const directOption = field.options?.find(o =>
        /direct|website|linkedin|indeed|other/i.test(o.label)
      );
      if (directOption) {
        return {
          value: directOption.value ?? directOption.label,
          displayValue: directOption.label,
          rationale: 'Defaulted to "Direct application" or similar. Override if needed.',
        };
      }
    }
    if (field.kind === 'TEXT' || field.kind === 'TEXTAREA') {
      return {
        value: 'Direct application',
        displayValue: 'Direct application',
        rationale: 'Defaulted to "Direct application". Override if needed.',
      };
    }
  }

  // Age confirmation - default to "Yes" (18+)
  if (/18\s*(years|or)?|age\s*(18|eighteen)/i.test(label) && /above|over|older/i.test(label)) {
    if (field.kind === 'SELECT' || field.kind === 'RADIO' || field.kind === 'CHECKBOX') {
      const yesOption = field.options?.find(o => /yes/i.test(o.label));
      if (yesOption) {
        return {
          value: yesOption.value ?? yesOption.label,
          displayValue: yesOption.label,
          rationale: 'Defaulted to "Yes" for age confirmation. Override if under 18.',
        };
      }
    }
  }

  // Privacy agreement notices - accept by default
  if (/privacy notice|arbitration agreement|terms|consent|acknowledge|agree/i.test(label) && /receipt|confirm|acknowledge/i.test(label)) {
    if (field.kind === 'CHECKBOX' || field.kind === 'CHECKBOX_GROUP') {
      return {
        value: 'true',
        displayValue: 'Checked',
        rationale: 'Auto-accepted privacy agreement notice.',
      };
    }
  }

  // GDPR/cookie consent - accept by default
  if (/cookie|gdpr|privacy/i.test(label) && /accept|agree|consent/i.test(label)) {
    if (field.kind === 'CHECKBOX') {
      return {
        value: 'true',
        displayValue: 'Checked',
        rationale: 'Auto-accepted cookie/privacy consent.',
      };
    }
  }

  return null;
}
