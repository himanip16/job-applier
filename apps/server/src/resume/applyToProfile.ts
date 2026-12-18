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

  // One transaction for the profile row, its history and the search focus: a
  // failed fact write must not leave a summary that describes a history nobody
  // stored, and the skills cannot be missed while everything else commits.
  const focus = await prisma.$transaction(async (tx) => {
    if (Object.keys(data).length) await tx.profile.update({ where: { id: profileId }, data });
    if (extracted) await mergeHistoryFacts(tx, profileId, extracted);
    return syncSearchFocus(tx, profileId, resumeText, extracted);
  });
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
function historyFact(kind: 'employment' | 'education', index: number, parts: string[]) {
  const label = kind === 'employment' ? 'Experience' : 'Education';
  return {
    key: `${kind}.${index + 1}`,
    label: `${label} ${index + 1}`,
    value: parts.join(' | '),
    kind: 'TEXT' as const,
  };
}

export interface HistoryMerge {
  /** Derived rows written from the resume. */
  written: number;
  /** Rows left untouched because the candidate edited them. */
  kept: number;
  /** Surplus derived rows removed because the resume no longer lists them. */
  removed: number;
}

/**
 * The one model the merge touches. `Pick` rather than `Prisma.TransactionClient`
 * because the transaction handle of an extended client is not assignable to
 * the base one, and the merge needs nothing else from it.
 */
type FactClient = Pick<typeof prisma, 'profileFact'>;

/**
 * Merge a resume's history into the profile facts without trampling edits.
 *
 * `employment.N` / `education.N` are derived rows, but the profile form lets
 * the candidate edit them, and that edit marks the row `userEdited`. From then
 * on the row belongs to the candidate: the merge skips it, even when the
 * resume's entry at that position changed or disappeared. A kind with no
 * entries in the new resume is left alone entirely - an extraction that found
 * nothing should not erase a filled history.
 *
 * Runs on the caller's transaction so the profile update and its history
 * commit (or fail) together.
 */
export async function mergeHistoryFacts(
  tx: FactClient,
  profileId: string,
  info: Pick<ExtractedResumeInfo, 'experience' | 'education'>,
): Promise<HistoryMerge> {
  const entries: Array<ReturnType<typeof historyFact>> = [];

  if (info.experience.length) {
    info.experience.forEach((exp, i) => {
      const parts: string[] = [];
      if (exp.company) parts.push(`Company: ${exp.company}`);
      if (exp.title) parts.push(`Title: ${exp.title}`);
      if (exp.location) parts.push(`Location: ${exp.location}`);
      if (exp.startDate) parts.push(`Start: ${exp.startDate}`);
      if (exp.isCurrent) parts.push('End: Present');
      else if (exp.endDate) parts.push(`End: ${exp.endDate}`);
      if (exp.description) parts.push(`Description: ${exp.description}`);
      if (parts.length) entries.push(historyFact('employment', i, parts));
    });
  }

  if (info.education.length) {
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
      if (parts.length) entries.push(historyFact('education', i, parts));
    });
  }

  const prefixes = [
    ...(info.experience.length ? ['employment.'] : []),
    ...(info.education.length ? ['education.'] : []),
  ];
  if (!prefixes.length) return { written: 0, kept: 0, removed: 0 };

  const existing = await tx.profileFact.findMany({
    where: { profileId, OR: prefixes.map((prefix) => ({ key: { startsWith: prefix } })) },
    select: { key: true, userEdited: true },
  });
  const edited = new Set(existing.filter((f) => f.userEdited).map((f) => f.key));

  let written = 0;
  let kept = 0;
  let removed = 0;

  for (const entry of entries) {
    if (edited.has(entry.key)) {
      kept += 1;
      continue;
    }
    await tx.profileFact.upsert({
      where: { profileId_key: { profileId, key: entry.key } },
      create: { ...entry, profileId },
      update: { label: entry.label, value: entry.value, kind: entry.kind },
    });
    written += 1;
  }

  // A shorter resume leaves trailing history rows behind; they are derived, so
  // drop them - unless the candidate edited them.
  const wanted = new Set(entries.map((entry) => entry.key));
  for (const fact of existing) {
    if (wanted.has(fact.key)) continue;
    if (fact.userEdited) {
      kept += 1;
      continue;
    }
    await tx.profileFact.delete({ where: { profileId_key: { profileId, key: fact.key } } });
    removed += 1;
  }

  return { written, kept, removed };
}

/**
 * `mergeHistoryFacts` in its own transaction, for callers that have nothing
 * else to commit with it.
 */
export async function replaceHistoryFacts(
  profileId: string,
  info: Pick<ExtractedResumeInfo, 'experience' | 'education'>,
): Promise<HistoryMerge> {
  if (!info.experience.length && !info.education.length) {
    return { written: 0, kept: 0, removed: 0 };
  }
  return prisma.$transaction((tx) => mergeHistoryFacts(tx, profileId, info));
}

/**
 * Keep the job-search focus in step with the resume: the most recent titles
 * name the roles, and the resume's strongest skills become the focus areas.
 * A row the candidate edited by hand is left alone, like any other fact.
 */
async function syncSearchFocus(
  tx: FactClient,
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

  const written: string[] = [];
  for (const [key, label, value] of updates) {
    const existing = await tx.profileFact.findUnique({
      where: { profileId_key: { profileId, key } },
      select: { userEdited: true },
    });
    if (existing?.userEdited) continue;
    await tx.profileFact.upsert({
      where: { profileId_key: { profileId, key } },
      update: { value },
      create: { profileId, key, label, value, kind: 'TEXT' },
    });
    written.push(key);
  }
  return written;
}
