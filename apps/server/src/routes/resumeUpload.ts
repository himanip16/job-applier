import type { FastifyInstance } from 'fastify';
import path from 'node:path';
import { NOT_YOURS, ownedResumeFile } from '../auth/ownership.js';
import { uploadResume, setDefaultResume, ResumeUploadError } from '../services/resumeService.js';
import { currentUser } from '../auth/sessions.js';
import { prisma, type Prisma } from '../lib/db.js';
import { applyResumeToProfile, replaceHistoryFacts } from '../resume/applyToProfile.js';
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
      // Upsert, not find-then-create: two uploads arriving together would both
      // miss and one would fail the unique userId constraint.
      const profile = await prisma.profile.upsert({
        where: { userId: user.id },
        update: {},
        create: { userId: user.id, email: user.email, fullName: '', firstName: '', lastName: '' },
      });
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
      // Extract from the file that was just uploaded, not from whichever
      // resume happened to be the default before it.
      const applied = await applyResumeToProfile(profile.id, result.resume.text ?? '');
      return {
        resume: { ...result.resume, text: undefined },
        words: result.words,
        // A repeat upload of the same bytes returns the existing resume.
        duplicate: result.duplicate,
        warning: [result.warning, applied.warning].filter(Boolean).join(' ') || undefined,
        filled: applied.updated,
        experience: applied.experience,
        education: applied.education,
        summary: applied.summary,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to upload resume';
      req.log.error({ err }, 'Resume upload failed');
      return reply.code(err instanceof ResumeUploadError ? err.statusCode : 500).send({ error: message });
    }
  });

  app.post<{ Params: { id: string } }>('/api/resume/:id/default', {
    preHandler: async (req, reply) => {
      const profile = await requireProfile(req, reply);
      if (!profile) return; // requireProfile already sent the reply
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
      if (!profile) return; // requireProfile already sent the reply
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
      if (!profile) return; // requireProfile already sent the reply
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
      const data: Prisma.ProfileUpdateInput = {
        extractedExperience: extractedInfo.experience as unknown as Prisma.InputJsonValue,
        extractedEducation: extractedInfo.education as unknown as Prisma.InputJsonValue,
      };
      // The resume is the source, so its summary replaces an older one too.
      if (extractedInfo.summary?.trim()) data.summary = extractedInfo.summary.trim();

      await prisma.profile.update({ where: { id: profile.id }, data });
      await replaceHistoryFacts(profile.id, extractedInfo);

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
