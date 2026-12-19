import { beforeEach, describe, expect, it } from 'vitest';
import { unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const { requireTestDatabase, deleteResumeFiles } = await import('./testDb.js');
requireTestDatabase();

const { prisma } = await import('../src/lib/db.js');
const { uploadResume, setDefaultResume, reconcileResumeFiles } = await import('../src/services/resumeService.js');

function fileOf(filename: string, content: string, mimetype = 'application/pdf') {
  return { filename, mimetype, toBuffer: async () => Buffer.from(content) };
}

describe('resume service', () => {
  beforeEach(async () => {
    // Test rows share the real storage directory, so remove their files too -
    // otherwise every test run leaves an orphan behind.
    await deleteResumeFiles();
    await prisma.profile.deleteMany({});
  });

  async function makeProfile(email = 'test@example.com') {
    return prisma.profile.create({
      data: { email, fullName: 'Test User', firstName: 'Test', lastName: 'User' },
    });
  }

  it('generates secure filename instead of trusting user filename', async () => {
    const profile = await makeProfile();
    const result = await uploadResume(profile.id, fileOf('../../../etc/passwd.pdf', 'fake pdf content'), 'Test Resume');

    // Path should contain a secure random filename, not the user's filename
    expect(result.resume.path).not.toContain('../../../etc/passwd');
    expect(result.resume.path).toMatch(/[a-f0-9]{32}\.pdf$/);

    // Stored filename should still be the original for display purposes
    expect(result.resume.filename).toBe('../../../etc/passwd.pdf');
  });

  it('uses file extension from original filename', async () => {
    const profile = await makeProfile();
    const result = await uploadResume(
      profile.id,
      fileOf('resume.docx', 'fake docx content', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
      'Test Resume',
    );
    expect(result.resume.path).toMatch(/[a-f0-9]{32}\.docx$/);
  });

  it('rejects a file with no extension', async () => {
    const profile = await makeProfile();
    await expect(uploadResume(profile.id, fileOf('resume', 'fake pdf content'), 'Test Resume')).rejects.toThrow(
      /Invalid file extension/,
    );
  });

  it('sets first resume as default within transaction', async () => {
    const profile = await makeProfile();
    const result = await uploadResume(profile.id, fileOf('resume.pdf', 'fake pdf content'), 'First Resume');
    expect(result.resume.isDefault).toBe(true);
  });

  it('does not set subsequent resumes as default', async () => {
    const profile = await makeProfile();
    await uploadResume(profile.id, fileOf('resume1.pdf', 'first resume'), 'First Resume');
    const result2 = await uploadResume(profile.id, fileOf('resume2.pdf', 'second resume'), 'Second Resume');
    expect(result2.resume.isDefault).toBe(false);
  });

  it('updates profile resumeText for first resume within transaction', async () => {
    const profile = await makeProfile();
    await uploadResume(profile.id, fileOf('resume.txt', 'Himani Prasad - backend engineer in Bangalore', 'text/plain'), 'Test Resume');

    const updatedProfile = await prisma.profile.findUnique({ where: { id: profile.id } });
    expect(updatedProfile?.resumeText).toBe('Himani Prasad - backend engineer in Bangalore');
  });

  it('verifies profile ownership before setting default resume', async () => {
    const profile1 = await makeProfile('user1@example.com');
    const profile2 = await makeProfile('user2@example.com');
    const result = await uploadResume(profile1.id, fileOf('resume.pdf', 'fake pdf content'), 'User One Resume');

    // Try to set profile1's resume as default for profile2
    await expect(setDefaultResume(profile2.id, result.resume.id)).rejects.toThrow();
  });

  it('clears other defaults and sets new default in transaction', async () => {
    const profile = await makeProfile();
    const result1 = await uploadResume(profile.id, fileOf('resume1.pdf', 'first resume'), 'First Resume');
    const result2 = await uploadResume(profile.id, fileOf('resume2.pdf', 'second resume'), 'Second Resume');

    await setDefaultResume(profile.id, result2.resume.id);

    const resumes = await prisma.resumeFile.findMany({ where: { profileId: profile.id } });
    expect(resumes.find((r) => r.id === result1.resume.id)?.isDefault).toBe(false);
    expect(resumes.find((r) => r.id === result2.resume.id)?.isDefault).toBe(true);
  });

  it('updates profile resumeText when setting default', async () => {
    const profile = await makeProfile();
    const result1 = await uploadResume(profile.id, fileOf('resume1.txt', 'content1', 'text/plain'), 'First Resume');
    const result2 = await uploadResume(profile.id, fileOf('resume2.txt', 'content2', 'text/plain'), 'Second Resume');

    await setDefaultResume(profile.id, result2.resume.id);

    const updatedProfile = await prisma.profile.findUnique({ where: { id: profile.id } });
    expect(updatedProfile?.resumeText).toBe('content2');
  });

  it('returns the existing resume when the same bytes are uploaded twice', async () => {
    const profile = await makeProfile();
    const file = fileOf('resume.pdf', 'identical bytes');

    const first = await uploadResume(profile.id, file, 'First');
    const second = await uploadResume(profile.id, file, 'Second');

    expect(second.duplicate).toBe(true);
    expect(second.resume.id).toBe(first.resume.id);

    const rows = await prisma.resumeFile.findMany({ where: { profileId: profile.id } });
    expect(rows).toHaveLength(1);
    expect(existsSync(first.resume.path)).toBe(true);
  });

  it('repairs a resume row whose file is missing instead of adding a duplicate', async () => {
    const profile = await makeProfile();
    const file = fileOf('resume.pdf', 'recoverable bytes');
    const first = await uploadResume(profile.id, file, 'First');
    await unlink(first.resume.path);

    const second = await uploadResume(profile.id, file, 'Again');

    expect(second.duplicate).toBe(true);
    expect(second.resume.id).toBe(first.resume.id);
    expect(second.resume.path).not.toBe(first.resume.path);
    expect(existsSync(second.resume.path)).toBe(true);
    expect(await prisma.resumeFile.count({ where: { profileId: profile.id } })).toBe(1);
  });

  it('serializes concurrent uploads so only one becomes the default', async () => {
    const profile = await makeProfile();

    // Different bytes: the dedupe path cannot mask the default race.
    const [result1, result2] = await Promise.all([
      uploadResume(profile.id, fileOf('a.pdf', 'resume a'), 'Resume a'),
      uploadResume(profile.id, fileOf('b.pdf', 'resume b'), 'Resume b'),
    ]);

    expect(result1.resume).toBeDefined();
    expect(result2.resume).toBeDefined();

    const resumes = await prisma.resumeFile.findMany({ where: { profileId: profile.id } });
    expect(resumes).toHaveLength(2);
    expect(resumes.filter((r) => r.isDefault)).toHaveLength(1);
  });

  it('deduplicates concurrent uploads of the same bytes', async () => {
    const profile = await makeProfile();
    const file = fileOf('resume.pdf', 'same bytes at the same time');

    const [result1, result2] = await Promise.all([
      uploadResume(profile.id, file, 'Resume 1'),
      uploadResume(profile.id, file, 'Resume 2'),
    ]);

    expect(result1.resume.id).toBe(result2.resume.id);
    expect(await prisma.resumeFile.count({ where: { profileId: profile.id } })).toBe(1);
  });

  it('serializes concurrent set-default calls to exactly one default', async () => {
    const profile = await makeProfile();
    const result1 = await uploadResume(profile.id, fileOf('a.pdf', 'resume a'), 'Resume a');
    const result2 = await uploadResume(profile.id, fileOf('b.pdf', 'resume b'), 'Resume b');

    await Promise.all([
      setDefaultResume(profile.id, result1.resume.id),
      setDefaultResume(profile.id, result2.resume.id),
    ]);

    const resumes = await prisma.resumeFile.findMany({ where: { profileId: profile.id } });
    expect(resumes.filter((r) => r.isDefault)).toHaveLength(1);
  });

  it('backfills hashes for legacy rows and reports files that are gone', async () => {
    const profile = await makeProfile();
    const result = await uploadResume(profile.id, fileOf('resume.pdf', 'legacy bytes'), 'Legacy');
    // Pretend the row predates the sha256 column.
    await prisma.resumeFile.update({ where: { id: result.resume.id }, data: { sha256: null } });
    await prisma.resumeFile.create({
      data: {
        profileId: profile.id,
        label: 'Gone',
        filename: 'gone.pdf',
        mimeType: 'application/pdf',
        path: '/nonexistent/gone.pdf',
        bytes: 1,
      },
    });

    const reconciled = await reconcileResumeFiles();

    expect(reconciled.hashed).toBe(1);
    expect(reconciled.missing).toContain('gone.pdf');
    const refreshed = await prisma.resumeFile.findUniqueOrThrow({ where: { id: result.resume.id } });
    expect(refreshed.sha256).toMatch(/^[a-f0-9]{64}$/);
  });
});
