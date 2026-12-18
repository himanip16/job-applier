import { prisma, type Prisma } from '../lib/db.js';
import { extractResumeKeywords } from '../discovery/keywordExtraction.js';
import { contactDetailsFrom, type ContactDetails } from './contactDetails.js';
import {
  extractResumeInfo,
  type ExtractedEducation,
  type ExtractedExperience,
  type ExtractedResumeInfo,
} from './extractInfo.js';

/**
 * Apply a resume's contents to the profile.
 *
 * An upload is an explicit statement - "this is my resume" - so the just
 * uploaded file is the source of truth: its phone number, summary and history
 * replace what was there, rather than only filling empty boxes. Email is the
 * one exception: it is the account identity, and the profile row's email is
 * unique across users, so it is never rewritten from a file.
 */
const CONTACT_FIELDS: (keyof ContactDetails)[] = [
  'fullName', 'firstName', 'lastName', 'phone', 'linkedin', 'github',
  'website', 'portfolio', 'city', 'region', 'country',
];

export interface ResumeApplication {
  /** Profile fields and sections the resume changed, for the UI's notice. */
  updated: string[];
  summary?: string;
  experience?: ExtractedExperience[];
  education?: ExtractedEducation[];
  /** Set when the file was saved but its details could not be read. */
  warning?: string;
}

export async function applyResumeToProfile(profileId: string, resumeText: string): Promise<ResumeApplication> {
  const profile = await prisma.profile.findUniqueOrThrow({ where: { id: profileId } });
  const reported = new Set<string>();
  const data: Prisma.ProfileUpdateInput = {};

  const found = contactDetailsFrom(resumeText);
  for (const key of CONTACT_FIELDS) {
    const value = found[key];
    if (!value) continue;
    const current = profile[key] as string | null;
    const isEmpty = !current || current.trim() === '';
    // The phone number is replaced; the rest only fills an empty box.
    if (key === 'phone' ? value !== current : isEmpty) {
      (data as Record<string, unknown>)[key] = value;
      reported.add(key);
    }
  }

  let extracted: ExtractedResumeInfo | null = null;
  let warning: string | undefined;
  if (resumeText.trim().length >= 100) {
    try {
      extracted = await extractResumeInfo(resumeText);
    } catch (err) {
      warning = `the summary and history could not be read from it (${(err as Error).message}).`;
    }
  }

  if (extracted) {
    if (extracted.summary?.trim()) {
      data.summary = extracted.summary.trim();
      reported.add('summary');
    }
    if (extracted.experience.length) {
      data.extractedExperience = extracted.experience as unknown as Prisma.InputJsonValue;
      reported.add('experience');
    }
    if (extracted.education.length) {
      data.extractedEducation = extracted.education as unknown as Prisma.InputJsonValue;
      reported.add('education');
    }
  }

  if (Object.keys(data).length) {
    await prisma.profile.update({ where: { id: profileId }, data });
  }
  if (extracted) await replaceHistoryFacts(profileId, extracted);

  const focus = await syncSearchFocus(profileId, resumeText, extracted);
  if (focus.length) reported.add('job search focus');

  return {
    updated: [...reported],
    summary: extracted?.summary,
    experience: extracted?.experience,
    education: extracted?.education,
    warning,
  };
}

/** One history entry as the `employment.1` / `education.1` fact the engine reads. */
function historyFact(profileId: string, kind: 'employment' | 'education', index: number, parts: string[]) {
  const label = kind === 'employment' ? 'Experience' : 'Education';
  return {
    profileId,
    key: `${kind}.${index + 1}`,
    label: `${label} ${index + 1}`,
    value: parts.join(' | '),
    kind: 'TEXT' as const,
  };
}

/**
 * Rewrite the employment/education facts from an extraction, keeping the
 * numbering contiguous. A kind with no entries in the new resume is left
 * alone: an extraction that found nothing should not erase a filled history.
 */
export async function replaceHistoryFacts(
  profileId: string,
  info: Pick<ExtractedResumeInfo, 'experience' | 'education'>,
): Promise<void> {
  const tasks: Prisma.PrismaPromise<unknown>[] = [];

  if (info.experience.length) {
    tasks.push(prisma.profileFact.deleteMany({ where: { profileId, key: { startsWith: 'employment.' } } }));
    info.experience.forEach((exp, i) => {
      const parts: string[] = [];
      if (exp.company) parts.push(`Company: ${exp.company}`);
      if (exp.title) parts.push(`Title: ${exp.title}`);
      if (exp.location) parts.push(`Location: ${exp.location}`);
      if (exp.startDate) parts.push(`Start: ${exp.startDate}`);
      if (exp.isCurrent) parts.push('End: Present');
      else if (exp.endDate) parts.push(`End: ${exp.endDate}`);
      if (exp.description) parts.push(`Description: ${exp.description}`);
      if (parts.length) tasks.push(prisma.profileFact.create({ data: historyFact(profileId, 'employment', i, parts) }));
    });
  }

  if (info.education.length) {
    tasks.push(prisma.profileFact.deleteMany({ where: { profileId, key: { startsWith: 'education.' } } }));
    info.education.forEach((edu, i) => {
      const parts: string[] = [];
      if (edu.institution) parts.push(`School: ${edu.institution}`);
      if (edu.degree) parts.push(`Degree: ${edu.degree}`);
      if (edu.field) parts.push(`Discipline: ${edu.field}`);
      if (edu.location) parts.push(`Location: ${edu.location}`);
      if (edu.startDate) parts.push(`Start: ${edu.startDate}`);
      if (edu.endDate) parts.push(`End: ${edu.endDate}`);
      if (edu.gpa) parts.push(`CGPA: ${edu.gpa}`);
      if (edu.honors) parts.push(`Honors: ${edu.honors}`);
      if (parts.length) tasks.push(prisma.profileFact.create({ data: historyFact(profileId, 'education', i, parts) }));
    });
  }

  if (tasks.length) await prisma.$transaction(tasks);
}

/**
 * Keep the job-search focus in step with the resume: the most recent titles
 * name the roles, and the resume's strongest skills become the focus areas.
 */
async function syncSearchFocus(
  profileId: string,
  resumeText: string,
  extracted: ExtractedResumeInfo | null,
): Promise<string[]> {
  const keywords = extractResumeKeywords(resumeText);
  const roles = keywords.filter((k) => k.category === 'role').map((k) => k.keyword);
  const skills = keywords.filter((k) => k.category === 'skill').slice(0, 8).map((k) => k.keyword);
  const titles = [...new Set((extracted?.experience ?? []).map((e) => e.title.trim()).filter(Boolean))];

  const primary = titles[0] || roles[0];
  const secondary = titles[1] || roles[1];
  const updates: Array<[string, string, string]> = [];
  if (primary) updates.push(['preference.primary_role', 'Primary role', primary]);
  if (secondary && secondary !== primary) updates.push(['preference.secondary_role', 'Also consider', secondary]);
  if (skills.length) updates.push(['preference.target_skills', 'Skills or focus areas', skills.join(', ')]);

  for (const [key, label, value] of updates) {
    await prisma.profileFact.upsert({
      where: { profileId_key: { profileId, key } },
      update: { value },
      create: { profileId, key, label, value, kind: 'TEXT' },
    });
  }
  return updates.map(([key]) => key);
}
