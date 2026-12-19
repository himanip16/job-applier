import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findApplication: vi.fn(),
  updateApplication: vi.fn(),
  findTailored: vi.fn(),
  updateTailored: vi.fn(),
  createTailored: vi.fn(),
  emit: vi.fn(),
  fileExists: vi.fn(),
  tailorResume: vi.fn(),
  renderResume: vi.fn(),
  renderCandidateContext: vi.fn(),
}));

vi.mock('../src/lib/db.js', () => ({ prisma: {
  application: { findUniqueOrThrow: mocks.findApplication, update: mocks.updateApplication },
  tailoredResume: { findMany: mocks.findTailored, update: mocks.updateTailored, create: mocks.createTailored },
} }));
vi.mock('../src/lib/events.js', () => ({ bus: { emitEvent: mocks.emit } }));
vi.mock('../src/lib/files.js', () => ({ fileExists: mocks.fileExists }));
vi.mock('../src/lib/config.js', () => ({
  config: { tailorTimeoutMs: 1000, resumeReuseThreshold: 0.75, storageDir: '/storage' },
}));
vi.mock('../src/resume/tailor.js', () => ({ tailorResume: mocks.tailorResume }));
vi.mock('../src/resume/render.js', () => ({ renderResume: mocks.renderResume }));
vi.mock('../src/llm/candidateContext.js', () => ({ renderCandidateContext: mocks.renderCandidateContext }));

const { prepareApplicationResume, scoreResumeMatch } = await import('../src/resume/applicationResumeService.js');

const jobDescription =
  'We are looking for a Java Full Stack Developer with strong experience in Java, Spring Boot, React, ' +
  'TypeScript, PostgreSQL and REST APIs. You will design microservices, build front end components in ' +
  'React, write unit tests with JUnit, deploy on AWS with Docker and Kubernetes, and collaborate with ' +
  'product teams to deliver reliable software. Experience with CI CD pipelines, Kafka and Redis is a plus.';

const javaResumeText =
  'SUMMARY Java Full Stack Developer with Spring Boot and React experience. Built REST APIs in Java, ' +
  'wrote PostgreSQL queries, deployed on AWS with Docker. SKILLS: Java, Spring Boot, React, TypeScript, ' +
  'PostgreSQL, REST APIs, Docker, AWS, JUnit, microservices.';

const job = { id: 'job1', title: 'Java Full Stack Developer', company: 'Apple', descriptionText: jobDescription };
const baseApp = () => ({
  id: 'app1',
  tailoredResumeId: null as string | null,
  job,
  profile: {
    id: 'profile1',
    fullName: 'A Candidate',
    resumeText: 'r'.repeat(200),
    facts: [],
    resumes: [{ id: 'rf1', isDefault: true, text: 'r'.repeat(200) }],
  },
});

const storedResume = (over: Record<string, unknown> = {}) => ({
  id: 'tr1', jobId: 'job1', label: 'Java Full Stack Developer at Apple',
  text: javaResumeText, txtPath: 'resumes/a.txt', docxPath: 'resumes/a.docx', job: null,
  ...over,
});

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset().mockResolvedValue(undefined);
  mocks.findApplication.mockResolvedValue(baseApp());
  mocks.findTailored.mockResolvedValue([]);
  mocks.fileExists.mockResolvedValue(true);
  mocks.emit.mockResolvedValue(undefined);
});

describe('prepareApplicationResume', () => {
  it('does nothing when the application already has a tailored resume', async () => {
    mocks.findApplication.mockResolvedValue({ ...baseApp(), tailoredResumeId: 'tr9' });
    await expect(prepareApplicationResume('app1')).resolves.toMatchObject({ tailoredResumeId: 'tr9', reused: true });
    expect(mocks.findTailored).not.toHaveBeenCalled();
    expect(mocks.tailorResume).not.toHaveBeenCalled();
  });

  it('reuses the resume made for the exact same job without calling a model', async () => {
    mocks.findTailored.mockResolvedValue([storedResume()]);
    const prepared = await prepareApplicationResume('app1');
    expect(prepared).toMatchObject({ tailoredResumeId: 'tr1', reused: true, matchScore: 1 });
    expect(mocks.updateApplication).toHaveBeenCalledWith({ where: { id: 'app1' }, data: { tailoredResumeId: 'tr1' } });
    expect(mocks.tailorResume).not.toHaveBeenCalled();
  });

  it('reuses a highly similar posting and learns its job id', async () => {
    mocks.findTailored.mockResolvedValue([
      storedResume({
        id: 'tr2', jobId: null, label: 'Java Full Stack Developer at Apple',
        job: { id: 'old', title: 'Java Full Stack Developer', company: 'Apple', descriptionText: jobDescription },
      }),
    ]);
    const prepared = await prepareApplicationResume('app1');
    expect(prepared).toMatchObject({ tailoredResumeId: 'tr2', reused: true });
    expect(prepared.matchScore).toBeGreaterThanOrEqual(0.75);
    expect(mocks.updateTailored).toHaveBeenCalledWith({ where: { id: 'tr2' }, data: { jobId: 'job1' } });
    expect(mocks.tailorResume).not.toHaveBeenCalled();
  });

  it('does not reuse a resume just because the title matches', async () => {
    mocks.findTailored.mockResolvedValue([
      storedResume({
        id: 'tr3', jobId: 'other', label: 'Java Full Stack Developer at Apple',
        job: {
          id: 'other', title: 'Java Full Stack Developer', company: 'Apple',
          descriptionText: 'Registered nurse for a hospital ward: patient care, medication administration, triage, EPIC records, shift coordination and discharge planning with families.',
        },
      }),
    ]);
    mocks.tailorResume.mockResolvedValue({ text: 'tailored text', insertions: [], unsupported: [], covered: [], coverage: 42 });
    mocks.renderResume.mockResolvedValue({ txtPath: 'resumes/b.txt', docxPath: 'resumes/b.docx' });
    mocks.createTailored.mockResolvedValue({ id: 'tr4', label: 'Java Full Stack Developer at Apple' });

    const prepared = await prepareApplicationResume('app1');
    expect(prepared).toMatchObject({ tailoredResumeId: 'tr4', reused: false });
    expect(mocks.tailorResume).toHaveBeenCalledOnce();
  });

  it('never reuses a resume whose file is gone', async () => {
    mocks.findTailored.mockResolvedValue([storedResume({ id: 'tr5', jobId: 'job1' })]);
    mocks.fileExists.mockResolvedValue(false);
    mocks.tailorResume.mockResolvedValue({ text: 'tailored text', insertions: [], unsupported: [], covered: [], coverage: 42 });
    mocks.renderResume.mockResolvedValue({ txtPath: 'resumes/c.txt', docxPath: 'resumes/c.docx' });
    mocks.createTailored.mockResolvedValue({ id: 'tr6', label: 'Java Full Stack Developer at Apple' });

    const prepared = await prepareApplicationResume('app1');
    expect(prepared.tailoredResumeId).toBe('tr6');
    expect(mocks.tailorResume).toHaveBeenCalledOnce();
  });

  it('generates, attaches and reports a tailored resume when nothing matches', async () => {
    mocks.tailorResume.mockResolvedValue({ text: 'tailored text', insertions: [], unsupported: [], covered: [], coverage: 42 });
    mocks.renderResume.mockResolvedValue({ txtPath: 'resumes/a.txt', docxPath: 'resumes/a.docx' });
    mocks.createTailored.mockResolvedValue({ id: 'tr7', label: 'Java Full Stack Developer at Apple' });

    const prepared = await prepareApplicationResume('app1');
    expect(prepared).toMatchObject({ tailoredResumeId: 'tr7', reused: false, label: 'Java Full Stack Developer at Apple' });
    expect(mocks.createTailored).toHaveBeenCalledOnce();
    expect(mocks.updateApplication).toHaveBeenCalledWith({ where: { id: 'app1' }, data: { tailoredResumeId: 'tr7' } });
    expect(mocks.emit).toHaveBeenCalledWith('app1', 'LOG', expect.stringContaining('Tailored resume ready'));
  });

  it('gives up after the timeout and reports the error instead of throwing', async () => {
    vi.useFakeTimers();
    try {
      mocks.tailorResume.mockReturnValue(new Promise(() => {}));
      const pending = prepareApplicationResume('app1');
      await vi.advanceTimersByTimeAsync(1000);
      const prepared = await pending;
      expect(prepared.tailoredResumeId).toBeNull();
      expect(prepared.error).toMatch(/took longer/);
      expect(mocks.emit).toHaveBeenCalledWith('app1', 'LOG', expect.stringContaining('Resume tailoring failed'));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('scoreResumeMatch', () => {
  const wanted = job;
  it('scores a resume tailored for the same posting highest', () => {
    const score = scoreResumeMatch(wanted, {
      id: 'tr', jobId: 'job1', label: 'Java Full Stack Developer at Apple', text: javaResumeText,
      sourceJob: { title: 'Java Full Stack Developer', company: 'Apple', descriptionText: jobDescription },
    });
    expect(score).toBeGreaterThanOrEqual(0.75);
  });

  it('keeps a differently-scoped job below the threshold despite the same title', () => {
    const score = scoreResumeMatch(wanted, {
      id: 'tr', jobId: 'other', label: 'Java Full Stack Developer at Apple', text: javaResumeText,
      sourceJob: {
        title: 'Java Full Stack Developer', company: 'Apple',
        descriptionText: 'Registered nurse for a hospital ward: patient care, medication administration, triage, EPIC records, shift coordination and discharge planning with families.',
      },
    });
    expect(score).toBeLessThan(0.75);
  });
});
