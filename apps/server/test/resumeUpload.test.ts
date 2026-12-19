import { beforeEach, describe, expect, it } from 'vitest';
import { Document, Packer, Paragraph } from 'docx';

const { requireTestDatabase, deleteResumeFiles } = await import('./testDb.js');
requireTestDatabase();

const { prisma } = await import('../src/lib/db.js');
const { registerResumeUploadRoutes } = await import('../src/routes/resumeUpload.js');
const { requireProfile } = await import('../src/auth/requireProfile.js');
const { hashPassword } = await import('../src/auth/passwords.js');
const { createSession, SESSION_COOKIE } = await import('../src/auth/sessions.js');
const Fastify = (await import('fastify')).default;
const multipart = (await import('@fastify/multipart')).default;

let app: ReturnType<typeof Fastify>;

beforeEach(async () => {
  await deleteResumeFiles();
  await prisma.profile.deleteMany({});
  await prisma.user.deleteMany({});
  app = Fastify();
  await app.register(multipart, { limits: { fileSize: 15 * 1024 * 1024 } });
  registerResumeUploadRoutes(app, requireProfile);
  await app.ready();
});

async function createAuthenticatedUser(email: string) {
  const user = await prisma.user.create({
    data: { email, passwordHash: await hashPassword('a good long password') },
  });
  const { token } = await createSession(user.id, 'test-agent');
  return { user, cookie: `${SESSION_COOKIE}=${token}` };
}

async function createProfileForUser(userId: string) {
  return prisma.profile.create({
    data: {
      userId,
      email: `${userId}@example.com`,
      fullName: 'Profile User',
      firstName: 'Profile',
      lastName: 'User',
    },
  });
}

/** A real multipart/form-data body, the way the browser sends an upload. */
function multipartBody(part: { filename: string; mimetype: string; content: Buffer; label?: string }) {
  const boundary = `----jaTest${Math.random().toString(16).slice(2)}`;
  const pieces: Buffer[] = [];
  if (part.label !== undefined) {
    pieces.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="label"\r\n\r\n${part.label}\r\n`));
  }
  pieces.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${part.filename}"\r\n` +
        `Content-Type: ${part.mimetype}\r\n\r\n`,
    ),
  );
  pieces.push(part.content);
  pieces.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(pieces), boundary };
}

function upload(
  file: { filename: string; mimetype: string; content: Buffer; label?: string },
  cookie?: string,
) {
  const { body, boundary } = multipartBody(file);
  return app.inject({
    method: 'POST',
    url: '/api/resume',
    payload: body,
    headers: {
      ...(cookie ? { cookie } : {}),
      'content-type': `multipart/form-data; boundary=${boundary}`,
    },
  });
}

/** A readable DOCX, so text extraction (and everything downstream) has real input. */
async function resumeDocx(lines: string[]): Promise<Buffer> {
  const doc = new Document({ sections: [{ children: lines.map((line) => new Paragraph({ text: line })) }] });
  return Packer.toBuffer(doc);
}

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

describe('resume upload routes', () => {
  it('accepts valid PDF file', async () => {
    const { user, cookie } = await createAuthenticatedUser('test@example.com');
    await createProfileForUser(user.id);

    const res = await upload(
      { filename: 'resume.pdf', mimetype: 'application/pdf', content: Buffer.from('fake pdf content') },
      cookie,
    );

    expect(res.statusCode).toBe(200);
  });

  it('accepts valid DOC file', async () => {
    const { user, cookie } = await createAuthenticatedUser('test@example.com');
    await createProfileForUser(user.id);

    const res = await upload(
      { filename: 'resume.doc', mimetype: 'application/msword', content: Buffer.from('fake doc content') },
      cookie,
    );

    expect(res.statusCode).toBe(200);
  });

  it('accepts valid DOCX file', async () => {
    const { user, cookie } = await createAuthenticatedUser('test@example.com');
    await createProfileForUser(user.id);

    const res = await upload(
      { filename: 'resume.docx', mimetype: DOCX_MIME, content: Buffer.from('fake docx content') },
      cookie,
    );

    expect(res.statusCode).toBe(200);
  });

  it('rejects invalid MIME type with 400', async () => {
    const { user, cookie } = await createAuthenticatedUser('test@example.com');
    await createProfileForUser(user.id);

    const res = await upload(
      { filename: 'resume.txt', mimetype: 'text/plain', content: Buffer.from('text content') },
      cookie,
    );

    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: string }).error).toContain('Invalid file type');
  });

  it('rejects invalid file extension with 400', async () => {
    const { user, cookie } = await createAuthenticatedUser('test@example.com');
    await createProfileForUser(user.id);

    const res = await upload(
      { filename: 'resume.txt', mimetype: 'application/pdf', content: Buffer.from('fake pdf content') },
      cookie,
    );

    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: string }).error).toContain('Invalid file extension');
  });

  it('rejects label exceeding max length with 400', async () => {
    const { user, cookie } = await createAuthenticatedUser('test@example.com');
    await createProfileForUser(user.id);

    const res = await upload(
      { filename: 'resume.pdf', mimetype: 'application/pdf', content: Buffer.from('fake pdf content'), label: 'a'.repeat(101) },
      cookie,
    );

    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: string }).error).toContain('Label must be');
  });

  it('accepts label at max length', async () => {
    const { user, cookie } = await createAuthenticatedUser('test@example.com');
    await createProfileForUser(user.id);

    const res = await upload(
      { filename: 'resume.pdf', mimetype: 'application/pdf', content: Buffer.from('fake pdf content'), label: 'a'.repeat(100) },
      cookie,
    );

    expect(res.statusCode).toBe(200);
  });

  it('hides resume text from response', async () => {
    const { user, cookie } = await createAuthenticatedUser('test@example.com');
    await createProfileForUser(user.id);

    const res = await upload(
      { filename: 'resume.pdf', mimetype: 'application/pdf', content: Buffer.from('resume text content') },
      cookie,
    );

    expect(res.statusCode).toBe(200);

    const data = res.json() as { resume: { text?: string } };
    expect(data.resume.text).toBeUndefined();
  });

  it('returns 401 for unauthenticated upload requests', async () => {
    const res = await upload({
      filename: 'resume.pdf',
      mimetype: 'application/pdf',
      content: Buffer.from('fake pdf content'),
    });

    expect(res.statusCode).toBe(401);
  });

  it('sets default resume with ownership check', async () => {
    const { user: user1, cookie: cookie1 } = await createAuthenticatedUser('user1@example.com');
    const { user: user2, cookie: cookie2 } = await createAuthenticatedUser('user2@example.com');

    await createProfileForUser(user1.id);
    await createProfileForUser(user2.id);

    const uploadRes = await upload(
      { filename: 'resume.pdf', mimetype: 'application/pdf', content: Buffer.from('fake pdf content') },
      cookie1,
    );
    const resumeId = (uploadRes.json() as { resume: { id: string } }).resume.id;

    // User1 can set their own resume as default
    const setRes1 = await app.inject({
      method: 'POST',
      url: `/api/resume/${resumeId}/default`,
      headers: { cookie: cookie1 },
    });
    expect(setRes1.statusCode).toBe(200);

    // User2 cannot set user1's resume as default
    const setRes2 = await app.inject({
      method: 'POST',
      url: `/api/resume/${resumeId}/default`,
      headers: { cookie: cookie2 },
    });
    expect(setRes2.statusCode).toBe(404);
  });

  it('returns 401 for unauthenticated set default requests', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/resume/some-id/default' });
    expect(res.statusCode).toBe(401);
  });

  it('applies the file just uploaded, even when another resume is already the default', async () => {
    const { user, cookie } = await createAuthenticatedUser('test@example.com');
    await createProfileForUser(user.id);

    const first = await upload(
      {
        filename: 'first.docx',
        mimetype: DOCX_MIME,
        content: await resumeDocx(['Himani Prasad', 'Backend Engineer', '+91 11111 11111', 'first@example.com', 'Bangalore, India']),
      },
      cookie,
    );
    expect(first.statusCode).toBe(200);

    const second = await upload(
      {
        filename: 'second.docx',
        mimetype: DOCX_MIME,
        content: await resumeDocx(['Himani Prasad', 'Backend Engineer', '+91 22222 22222', 'second@example.com', 'Bangalore, India']),
      },
      cookie,
    );
    expect(second.statusCode).toBe(200);

    const profile = await prisma.profile.findUniqueOrThrow({ where: { userId: user.id } });
    // The second upload is not the default, but its phone number is the one
    // on the profile: extraction reads the uploaded file, not the old default.
    expect(profile.phone).toBe('+91 22222 22222');
    expect((second.json() as { filled: string[] }).filled).toContain('phone');
  });

  it('fills the job-search focus from the resume', async () => {
    const { user, cookie } = await createAuthenticatedUser('test@example.com');
    await createProfileForUser(user.id);

    const res = await upload(
      {
        filename: 'resume.docx',
        mimetype: DOCX_MIME,
        content: await resumeDocx([
          'Himani Prasad',
          'Backend Engineer',
          'Bangalore, India',
          'Six years building distributed systems with Go, TypeScript, Kafka, AWS, Postgres, React, Docker and Kubernetes.',
        ]),
      },
      cookie,
    );
    expect(res.statusCode).toBe(200);

    const facts = await prisma.profileFact.findMany({ where: { profileId: (await prisma.profile.findUniqueOrThrow({ where: { userId: user.id } })).id } });
    const byKey = new Map(facts.map((f) => [f.key, f.value]));
    expect(byKey.get('preference.primary_role')).toBeTruthy();
    expect(byKey.get('preference.target_skills')).toContain('kafka');
  });

  it('keeps the existing history and reports a warning when the model is unavailable', async () => {
    const { user, cookie } = await createAuthenticatedUser('test@example.com');
    const profile = await createProfileForUser(user.id);
    await prisma.profileFact.create({
      data: { profileId: profile.id, key: 'employment.1', label: 'Experience 1', value: 'Company: Old Co | Title: Engineer', kind: 'TEXT' },
    });

    const res = await upload(
      {
        filename: 'resume.docx',
        mimetype: DOCX_MIME,
        content: await resumeDocx([
          'Himani Prasad',
          'Backend Engineer with six years of experience across payments and logistics.',
          'Go, TypeScript, Kafka, AWS, Postgres, React, Docker and Kubernetes.',
        ]),
      },
      cookie,
    );

    expect(res.statusCode).toBe(200);
    const body = res.json() as { warning?: string };
    expect(body.warning).toContain('could not be read');

    const facts = await prisma.profileFact.findMany({ where: { profileId: profile.id, key: { startsWith: 'employment.' } } });
    expect(facts[0]?.value).toBe('Company: Old Co | Title: Engineer');
  });
});
