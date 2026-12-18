import { z } from 'zod';
import { generate, describeLlmError } from '../llm/client.js';

/**
 * Extract structured experience and education information from resume text.
 *
 * This uses an LLM to parse the resume's EXPERIENCE and EDUCATION sections
 * and return structured data that can be used to fill application forms.
 * The extraction is careful to only extract what is explicitly stated in the resume.
 */

const ExperienceSchema = z.object({
  company: z.string().describe('Company name'),
  title: z.string().describe('Job title'),
  location: z.string().optional().describe('City, state/country if present'),
  startDate: z.string().describe('Start date in format "Mon YYYY" or "YYYY"'),
  endDate: z.string().optional().describe('End date in format "Mon YYYY", "Present", or empty if current'),
  isCurrent: z.boolean().describe('True if this is the current/most recent position'),
  description: z.string().optional().describe('Brief description of role responsibilities'),
});

const EducationSchema = z.object({
  institution: z.string().describe('School/university name'),
  degree: z.string().describe('Degree name (e.g., "Bachelor of Science in Computer Science")'),
  field: z.string().optional().describe('Field of study if not in degree'),
  location: z.string().optional().describe('City, state/country if present'),
  startDate: z.string().optional().describe('Start date in format "Mon YYYY" or "YYYY"'),
  endDate: z.string().describe('Graduation date in format "Mon YYYY" or "YYYY"'),
  gpa: z.string().optional().describe('GPA if present'),
  honors: z.string().optional().describe('Honors, awards, or distinctions'),
});

const ResumeInfoSchema = z.object({
  summary: z.string().optional().describe('The resume\'s own summary, or a short grounded summary written from it'),
  experience: z
    .array(ExperienceSchema)
    .describe('Work experience entries, most recent first'),
  education: z
    .array(EducationSchema)
    .describe('Education entries, most recent first'),
});

export type ExtractedExperience = z.infer<typeof ExperienceSchema>;
export type ExtractedEducation = z.infer<typeof EducationSchema>;
export type ExtractedResumeInfo = z.infer<typeof ResumeInfoSchema>;

const EXTRACTION_SYSTEM = `You extract structured summary, experience and education information from a resume.

Rules:
- Extract ONLY what is explicitly stated in the resume. Do not infer or guess.
- For the summary: if the resume states a professional summary or objective, extract it. If it does not, write a concise 2-3 sentence professional summary using only facts the resume states (roles, years, skills, domains). Never invent anything.
- Return experience entries in reverse chronological order (most recent first).
- Return education entries in reverse chronological order (most recent first).
- For dates, use "Mon YYYY" format (e.g., "Jan 2020") if month is available, otherwise just "YYYY".
- If someone is currently in a role, set isCurrent: true and leave endDate empty or use "Present".
- If a field is not present in the resume, leave it empty rather than guessing.
- Keep descriptions concise - just the key responsibilities mentioned.
- For education, extract the full degree name and institution as written.
- If GPA is not mentioned, leave it empty.
- Location should be city/state or city/country if present.`;

export async function extractResumeInfo(resumeText: string): Promise<ExtractedResumeInfo> {
  try {
    const parsed = await generate({
      task: 'resumeInfoExtraction',
      system: EXTRACTION_SYSTEM,
      prompt: `<resume>
${resumeText.slice(0, 20000)}
</resume>

Extract the experience and education information from this resume.`,
      schema: ResumeInfoSchema,
      maxTokens: 4000,
    });

    if (!parsed) {
      throw new Error('Resume info extraction returned no parseable output.');
    }

    return parsed;
  } catch (err) {
    throw new Error(describeLlmError(err));
  }
}

/**
 * Format extracted experience for display/application forms.
 */
export function formatExperienceForForm(experience: ExtractedExperience[]): string {
  return experience
    .map((exp) => {
      const parts = [
        exp.title,
        exp.company,
        exp.location,
        `${exp.startDate} - ${exp.isCurrent ? 'Present' : exp.endDate || ''}`,
      ].filter(Boolean);
      return parts.join(' | ');
    })
    .join('\n');
}

/**
 * Format extracted education for display/application forms.
 */
export function formatEducationForForm(education: ExtractedEducation[]): string {
  return education
    .map((edu) => {
      const parts = [
        edu.degree,
        edu.field,
        edu.institution,
        edu.location,
        edu.endDate,
      ].filter(Boolean);
      return parts.join(' | ');
    })
    .join('\n');
}
