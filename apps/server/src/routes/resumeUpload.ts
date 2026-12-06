import type { FastifyInstance } from 'fastify';
import path from 'node:path';
import { NOT_YOURS, ownedResumeFile } from '../auth/ownership.js';
import { uploadResume, setDefaultResume } from '../services/resumeService.js';
import { currentUser } from '../auth/sessions.js';
import { prisma } from '../lib/db.js';
import { contactDetailsFrom, type ContactDetails } from '../resume/contactDetails.js';
import { extractResumeInfo } from '../resume/extractInfo.js';
import type { RequireProfile } from './types.js';

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

const ALLOWED_EXTENSIONS = new Set(['.pdf', '.doc', '.docx']);

const MAX_LABEL_LENGTH = 100;

export function registerResumeUploadRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  app.post('/api/resume', {
    // A resume is the natural first step, so it may arrive before any
    // profile exists: make one from the account, then fill it from the file.
    preHandler: async (req, reply) => {
      const user = await currentUser(req);
      if (!user) return reply.code(401).send({ error: 'Sign in to use this.', code: 'AUTH_REQUIRED' });
      const profile =
        (await prisma.profile.findUnique({ where: { userId: user.id } })) ??
        (await prisma.profile.create({
          data: { userId: user.id, email: user.email, fullName: '', firstName: '', lastName: '' },
        }));
      (req as any).profile = profile;
    }
  }, async (req, reply) => {
    const profile = (req as any).profile;

    const file = await req.file();
    if (!file) return reply.code(400).send({ error: 'No file uploaded.' });

    // Validate MIME type
    if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
      return reply.code(400).send({ error: 'Invalid file type. Only PDF, DOC, and DOCX are allowed.' });
    }

    // Validate file extension
    const ext = path.extname(file.filename).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return reply.code(400).send({ error: 'Invalid file extension. Only .pdf, .doc, and .docx are allowed.' });
    }

    // Validate label length
    const label = (file.fields.label as { value?: string } | undefined)?.value;
    if (label && label.length > MAX_LABEL_LENGTH) {
      return reply.code(400).send({ error: `Label must be ${MAX_LABEL_LENGTH} characters or less.` });
    }

    try {
      const result = await uploadResume(profile.id, file, label);
      const fillResult = await fillBlanksFromResume(profile.id);
      return {
        resume: { ...result.resume, text: undefined },
        words: result.words,
        warning: result.warning,
        filled: fillResult.filled,
        experience: fillResult.experience,
        education: fillResult.education,
        summary: fillResult.summary,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to upload resume';
      return reply.code(500).send({ error: message });
    }
  });

  app.post<{ Params: { id: string } }>('/api/resume/:id/default', {
    preHandler: async (req, reply) => {
      const profile = await requireProfile(req, reply);
      if (!profile) return reply.code(401).send({ error: 'Sign in to use this.', code: 'AUTH_REQUIRED' });
      (req as any).profile = profile;
    }
  }, async (req, reply) => {
    const profile = (req as any).profile;
    if (!(await ownedResumeFile(profile.id, req.params.id))) return reply.code(404).send(NOT_YOURS);
    await setDefaultResume(profile.id, req.params.id);
    return { ok: true };
  });

  /**
   * Get extracted experience and education from the profile.
   * Used by the frontend to populate the Experience & Education form sections.
   */
  app.get('/api/profile/extracted-info', {
    preHandler: async (req, reply) => {
      const profile = await requireProfile(req, reply);
      if (!profile) return reply.code(401).send({ error: 'Sign in to use this.', code: 'AUTH_REQUIRED' });
      (req as any).profile = profile;
    }
  }, async (req, reply) => {
    const profile = (req as any).profile;
    return {
      experience: profile.extractedExperience || [],
      education: profile.extractedEducation || [],
    };
  });

  /**
   * Manually re-extract summary, experience and education from the resume.
   * Useful if the previous extraction was incorrect or incomplete.
   */
  app.post('/api/profile/re-extract', {
    preHandler: async (req, reply) => {
      const profile = await requireProfile(req, reply);
      if (!profile) return reply.code(401).send({ error: 'Sign in to use this.', code: 'AUTH_REQUIRED' });
      (req as any).profile = profile;
    }
  }, async (req, reply) => {
    const profile = (req as any).profile;
    const resumeText = profile.resumeText ?? '';

    if (!resumeText || resumeText.trim().length < 100) {
      return reply.code(400).send({
        error: 'No usable resume text. Upload a text-based PDF, DOCX or TXT resume first.',
      });
    }

    try {
      const extractedInfo = await extractResumeInfo(resumeText);
      const updateData: any = {
        extractedExperience: extractedInfo.experience,
        extractedEducation: extractedInfo.education,
      };
      // Only update summary if it's currently empty
      if (!profile.summary || profile.summary.trim() === '') {
        updateData.summary = extractedInfo.summary;
      }

      await prisma.profile.update({
        where: { id: profile.id },
        data: updateData,
      });

      // Clear existing employment and education facts
      await prisma.profileFact.deleteMany({
        where: {
          profileId: profile.id,
          key: { startsWith: 'employment.' },
        },
      });
      await prisma.profileFact.deleteMany({
        where: {
          profileId: profile.id,
          key: { startsWith: 'education.' },
        },
      });

      // Create employment facts
      for (const [i, exp] of (extractedInfo.experience ?? []).entries()) {
        const parts: string[] = [];
        if (exp.company) parts.push(`Company: ${exp.company}`);
        if (exp.title) parts.push(`Title: ${exp.title}`);
        if (exp.location) parts.push(`Location: ${exp.location}`);
        if (exp.startDate) parts.push(`Start: ${exp.startDate}`);
        if (exp.isCurrent) parts.push(`End: Present`);
        else if (exp.endDate) parts.push(`End: ${exp.endDate}`);
        if (exp.description) parts.push(`Description: ${exp.description}`);
        if (parts.length > 0) {
          await prisma.profileFact.create({
            data: {
              profileId: profile.id,
              key: `employment.${i + 1}`,
              label: `Experience ${i + 1}`,
              value: parts.join(' | '),
              kind: 'TEXT',
            },
          });
        }
      }

      // Create education facts
      for (const [i, edu] of (extractedInfo.education ?? []).entries()) {
        const parts: string[] = [];
        if (edu.institution) parts.push(`School: ${edu.institution}`);
        if (edu.degree) parts.push(`Degree: ${edu.degree}`);
        if (edu.field) parts.push(`Discipline: ${edu.field}`);
        if (edu.location) parts.push(`Location: ${edu.location}`);
        if (edu.startDate) parts.push(`Start: ${edu.startDate}`);
        if (edu.endDate) parts.push(`End: ${edu.endDate}`);
        if (edu.gpa) parts.push(`CGPA: ${edu.gpa}`);
        if (edu.honors) parts.push(`Honors: ${edu.honors}`);
        if (parts.length > 0) {
          await prisma.profileFact.create({
            data: {
              profileId: profile.id,
              key: `education.${i + 1}`,
              label: `Education ${i + 1}`,
              value: parts.join(' | '),
              kind: 'TEXT',
            },
          });
        }
      }

      return {
        summary: extractedInfo.summary,
        experience: extractedInfo.experience,
        education: extractedInfo.education,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to extract summary, experience and education';
      return reply.code(500).send({ error: message });
    }
  });
}

const FILLABLE: (keyof ContactDetails)[] = [
  'fullName', 'firstName', 'lastName', 'email', 'phone', 'linkedin', 'github', 'website', 'portfolio', 'city', 'region', 'country',
];

/**
 * Put what the resume says into the profile's empty boxes. Never overwrites:
 * anything you typed yourself wins. Returns the boxes it filled.
 */
async function fillBlanksFromResume(profileId: string): Promise<{ filled: string[]; experience?: any[]; education?: any[]; summary?: string }> {
  const profile = await prisma.profile.findUniqueOrThrow({ where: { id: profileId } });
  const found = contactDetailsFrom(profile.resumeText ?? '');
  const data: Partial<Record<keyof ContactDetails, string>> = {};
  for (const key of FILLABLE) {
    const current = (profile as Record<string, unknown>)[key];
    if ((current === null || current === undefined || current === '') && found[key]) data[key] = found[key];
  }

  // Extract summary, experience and education using LLM, but only if fields are empty
  let extractedInfo: { summary?: string; experience: any[]; education: any[] } | null = null;
  const resumeText = profile.resumeText ?? '';
  if (resumeText && resumeText.trim().length >= 100) {
    const shouldExtractSummary = !profile.summary || profile.summary.trim() === '';
    const shouldExtractExperience = !profile.extractedExperience || Object.keys(profile.extractedExperience).length === 0;
    const shouldExtractEducation = !profile.extractedEducation || Object.keys(profile.extractedEducation).length === 0;

    if (shouldExtractSummary || shouldExtractExperience || shouldExtractEducation) {
      try {
        extractedInfo = await extractResumeInfo(resumeText);
        if (shouldExtractSummary && extractedInfo.summary && extractedInfo.summary.trim()) {
          (data as any).summary = extractedInfo.summary;
        }
        if (shouldExtractExperience && extractedInfo.experience.length > 0) {
          (data as any).extractedExperience = extractedInfo.experience;
        }
        if (shouldExtractEducation && extractedInfo.education.length > 0) {
          (data as any).extractedEducation = extractedInfo.education;
        }
      } catch (err) {
        // Don't fail the whole upload if extraction fails - just log and continue
        console.error('Failed to extract summary/experience/education:', err);
      }
    }
  }

  // Convert extracted experience/education to profile facts for the History component
  if (extractedInfo) {
    // Clear existing employment and education facts
    await prisma.profileFact.deleteMany({
      where: {
        profileId,
        key: { startsWith: 'employment.' },
      },
    }).catch(() => {});
    await prisma.profileFact.deleteMany({
      where: {
        profileId,
        key: { startsWith: 'education.' },
      },
    }).catch(() => {});

    // Create employment facts
    for (const [i, exp] of (extractedInfo.experience ?? []).entries()) {
      const parts: string[] = [];
      if (exp.company) parts.push(`Company: ${exp.company}`);
      if (exp.title) parts.push(`Title: ${exp.title}`);
      if (exp.location) parts.push(`Location: ${exp.location}`);
      if (exp.startDate) parts.push(`Start: ${exp.startDate}`);
      if (exp.isCurrent) parts.push(`End: Present`);
      else if (exp.endDate) parts.push(`End: ${exp.endDate}`);
      if (exp.description) parts.push(`Description: ${exp.description}`);
      if (parts.length > 0) {
        await prisma.profileFact.create({
          data: {
            profileId,
            key: `employment.${i + 1}`,
            label: `Experience ${i + 1}`,
            value: parts.join(' | '),
            kind: 'TEXT',
          },
        }).catch(() => {});
      }
    }

    // Create education facts
    for (const [i, edu] of (extractedInfo.education ?? []).entries()) {
      const parts: string[] = [];
      if (edu.institution) parts.push(`School: ${edu.institution}`);
      if (edu.degree) parts.push(`Degree: ${edu.degree}`);
      if (edu.field) parts.push(`Discipline: ${edu.field}`);
      if (edu.location) parts.push(`Location: ${edu.location}`);
      if (edu.startDate) parts.push(`Start: ${edu.startDate}`);
      if (edu.endDate) parts.push(`End: ${edu.endDate}`);
      if (edu.gpa) parts.push(`CGPA: ${edu.gpa}`);
      if (edu.honors) parts.push(`Honors: ${edu.honors}`);
      if (parts.length > 0) {
        await prisma.profileFact.create({
          data: {
            profileId,
            key: `education.${i + 1}`,
            label: `Education ${i + 1}`,
            value: parts.join(' | '),
            kind: 'TEXT',
          },
        }).catch(() => {});
      }
    }
  }

  if (!Object.keys(data).length) return { filled: [] };
  await prisma.profile.update({ where: { id: profileId }, data }).catch(() => {});
  return {
    filled: Object.keys(data).filter(k => k !== 'extractedExperience' && k !== 'extractedEducation' && k !== 'summary'),
    experience: extractedInfo?.experience,
    education: extractedInfo?.education,
    summary: extractedInfo?.summary,
  };
}
