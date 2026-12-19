import path from 'node:path';
import { writeFile, unlink, readFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { prisma } from '../lib/db.js';
import { resumesDir } from '../lib/config.js';
import { fileExists } from '../lib/files.js';
import { extractResumeText, assessResumeText } from '../lib/resumeText.js';
import { updateProfileKeywords } from '../discovery/keywordExtraction.js';

// Allowed file extensions for security
const ALLOWED_EXTENSIONS = new Set(['.pdf', '.docx', '.doc', '.txt']);
// Maximum file size to prevent DoS (10MB)
const MAX_FILE_SIZE = 10 * 1024 * 1024;

/** A failure the route can turn into a 4xx instead of a generic 500. */
export class ResumeUploadError extends Error {
  constructor(message: string, readonly statusCode: number = 400) {
    super(message);
    this.name = 'ResumeUploadError';
  }
}

export interface ResumeUploadResult {
  resume: {
    id: string;
    profileId: string;
    label: string;
    filename: string;
    mimeType: string;
    path: string;
    bytes: number;
    sha256: string | null;
    isDefault: boolean;
    text: string | null;
    createdAt: Date;
  };
  words: number;
  warning?: string;
  /** The same bytes were already on file; nothing new was written. */
  duplicate: boolean;
}

export async function uploadResume(
  profileId: string,
  file: { filename: string; mimetype: string; toBuffer: () => Promise<Buffer> },
  label?: string
): Promise<ResumeUploadResult> {
  const buf = await file.toBuffer();

  // Validate file size to prevent DoS
  if (buf.length > MAX_FILE_SIZE) {
    throw new ResumeUploadError(`File size exceeds maximum allowed size of ${MAX_FILE_SIZE / 1024 / 1024}MB`);
  }
  if (buf.length === 0) throw new ResumeUploadError('The uploaded file is empty.');

  // Validate file extension to prevent arbitrary upload
  const ext = path.extname(file.filename).toLowerCase();
  if (!ext || !ALLOWED_EXTENSIONS.has(ext)) {
    throw new ResumeUploadError(`Invalid file extension. Allowed extensions: ${Array.from(ALLOWED_EXTENSIONS).join(', ')}`);
  }

  // Content identity, not filename identity: the same resume renamed or
  // uploaded twice is the same resume.
  const sha256 = createHash('sha256').update(buf).digest('hex');

  // Fast path: already uploaded for this profile and the file is still there.
  const existing = await prisma.resumeFile.findUnique({
    where: { profileId_sha256: { profileId, sha256 } },
  });
  if (existing && (await fileExists(existing.path))) {
    return {
      resume: existing,
      words: countWords(existing.text),
      warning: assessResumeText(existing.text ?? '').warning,
      duplicate: true,
    };
  }

  const secureName = `${randomBytes(16).toString('hex')}${ext}`;
  const dest = path.join(resumesDir, secureName);

  // Write to a random name first ('wx' so a collision never overwrites another
  // upload), and only keep it once a row points at it.
  await writeFile(dest, buf, { flag: 'wx' });

  let text = '';
  let warning: string | undefined;
  let textExtractionSuccess = false;

  try {
    text = await extractResumeText(dest, file.mimetype);
    warning = assessResumeText(text).warning;
    textExtractionSuccess = true;
  } catch (err) {
    warning = (err as Error).message;
    text = '';
  }

  try {
    const outcome = await prisma.$transaction(async (tx) => {
      // Serialize everything that can flip a profile's default or create a
      // duplicate row: two uploads arriving together otherwise both see
      // "no default yet" and both become the default.
      await lockProfile(tx, profileId);

      const same = await tx.resumeFile.findUnique({
        where: { profileId_sha256: { profileId, sha256 } },
      });
      if (same) {
        if (await fileExists(same.path)) {
          return { row: same, duplicate: true, kept: false };
        }
        // The row outlived its file (storage cleaned, database restored from
        // a backup). The upload repairs it instead of adding a second row.
        const repaired = await tx.resumeFile.update({
          where: { id: same.id },
          data: {
            path: dest,
            filename: file.filename,
            mimeType: file.mimetype,
            bytes: buf.length,
            text: textExtractionSuccess && text ? text : same.text,
          },
        });
        return { row: repaired, duplicate: true, kept: true };
      }

      const hasDefault =
        (await tx.resumeFile.count({ where: { profileId, isDefault: true } })) > 0;

      const row = await tx.resumeFile.create({
        data: {
          profileId,
          label: label ?? 'Default',
          filename: file.filename,
          mimeType: file.mimetype,
          path: dest,
          bytes: buf.length,
          sha256,
          isDefault: !hasDefault,
          text,
        },
      });

      // Only the resume that is actually in use becomes the profile's text.
      if (!hasDefault && textExtractionSuccess && text) {
        await tx.profile.update({ where: { id: profileId }, data: { resumeText: text } });
      }

      return { row, duplicate: false, kept: true };
    });

    if (!outcome.kept) await unlink(dest).catch(() => {});

    // Best effort: the upload is already committed, and failing to refresh
    // search keywords must not turn a saved resume into a 500.
    if (!outcome.duplicate && textExtractionSuccess && text && text.trim().length >= 100) {
      await updateProfileKeywords(profileId, text).catch((err) => {
        console.error('Failed to update profile keywords after resume upload:', err);
      });
    }

    return {
      resume: outcome.row,
      words: countWords(outcome.duplicate ? outcome.row.text : text),
      warning,
      duplicate: outcome.duplicate,
    };
  } catch (err) {
    // Nothing points at this file unless the transaction committed.
    await unlink(dest).catch(() => {});
    // Lost a race with another upload of the same bytes: return the winner.
    if (isUniqueViolation(err)) {
      const winner = await prisma.resumeFile.findUnique({
        where: { profileId_sha256: { profileId, sha256 } },
      });
      if (winner) {
        return {
          resume: winner,
          words: countWords(winner.text),
          warning: assessResumeText(winner.text ?? '').warning,
          duplicate: true,
        };
      }
    }
    throw err;
  }
}

export async function setDefaultResume(profileId: string, resumeId: string): Promise<void> {
  const resume = await prisma.$transaction(async (tx) => {
    // The same lock as upload: concurrent "make this default" requests must
    // not interleave clear-then-set and leave two defaults (or none).
    await lockProfile(tx, profileId);

    const resume = await tx.resumeFile.findFirst({
      where: { id: resumeId, profileId },
    });
    if (!resume) throw new ResumeUploadError('Resume not found for this profile.', 404);

    if (!resume.isDefault) {
      // Clear first, then set: the partial unique index rejects the opposite
      // order if another default is still present.
      await tx.resumeFile.updateMany({
        where: { profileId, isDefault: true },
        data: { isDefault: false },
      });
      await tx.resumeFile.update({
        where: { id: resume.id },
        data: { isDefault: true },
      });
    }

    // Only update profile resumeText if the resume has valid text
    if (resume.text && resume.text.trim().length > 0) {
      await tx.profile.update({
        where: { id: profileId },
        data: { resumeText: resume.text },
      });
    }

    return resume;
  });

  // Extract and store keywords from the new default resume (outside transaction to avoid timeout)
  // Pass the expected resume text for concurrency check
  if (resume.text && resume.text.trim().length >= 100) {
    await updateProfileKeywords(profileId, resume.text).catch((err) => {
      console.error('Failed to update profile keywords after setting default resume:', err);
    });
  }
}

/**
 * Take the profile row's lock for the rest of the transaction.
 *
 * This is the mutex for a profile's resume state across requests, workers and
 * server processes - an in-memory lock would not be. It also verifies the
 * profile exists.
 */
async function lockProfile(
  tx: { $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown> },
  profileId: string,
): Promise<void> {
  const rows = (await tx.$queryRaw`SELECT id FROM "profiles" WHERE id = ${profileId} FOR UPDATE`) as Array<{ id: string }>;
  if (rows.length === 0) throw new ResumeUploadError('Profile not found', 404);
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'P2002'
  );
}

function countWords(text: string | null | undefined): number {
  return (text ?? '').split(/\s+/).filter(Boolean).length;
}

/**
 * Bring rows written before `sha256` existed up to date, and report rows whose
 * file is gone.
 *
 * Without the hash a re-upload of an old resume cannot be recognised and
 * becomes a second copy. The missing-file report makes the other failure mode
 * visible at boot instead of mid-application.
 */
export async function reconcileResumeFiles(): Promise<{ hashed: number; missing: string[] }> {
  const rows = await prisma.resumeFile.findMany({
    select: { id: true, path: true, sha256: true, filename: true },
  });
  let hashed = 0;
  const missing: string[] = [];

  for (const row of rows) {
    if (!(await fileExists(row.path))) {
      missing.push(row.filename);
      continue;
    }
    if (row.sha256) continue;
    let bytes: Buffer;
    try {
      bytes = await readFile(row.path);
    } catch {
      // Deleted between the check and the read.
      missing.push(row.filename);
      continue;
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    try {
      await prisma.resumeFile.update({ where: { id: row.id }, data: { sha256: digest } });
      hashed++;
    } catch (err) {
      // Another row of the same profile already holds these bytes; the unique
      // index refuses a second claim. The upload path will find that row.
      if (!isUniqueViolation(err)) throw err;
    }
  }

  return { hashed, missing };
}
