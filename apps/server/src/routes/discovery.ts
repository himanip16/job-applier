import { countryByCode } from '@ja/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { crawlAll, rescore } from '../discovery/crawler.js';
import { DEFAULT_DEEP_SCORE_TOP } from '../discovery/deepScore.js';
import { findJobs } from '../discovery/findJobs.js';
import { searchProgress } from '../discovery/searchRunState.js';
import { recheckLeads } from '../discovery/recheckLeads.js';
import type { RequireProfile } from './types.js';
import { prisma } from '../lib/db.js';
import { discoverEmployers, verifyEmployer } from '../discovery/employerDiscovery.js';
import { refreshPostings, runBackground } from '../discovery/background.js';
import { latestFindRun, startFindRun } from '../discovery/findRun.js';

export function registerDiscoveryRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  app.post('/api/discovery/employers', async (req, reply) => {
    if (!await requireProfile(req, reply)) return;
    return { report: await runBackground('employers', discoverEmployers) ?? { running: true } };
  });
  app.post('/api/discovery/verify-employer', async (req, reply) => {
    if (!await requireProfile(req, reply)) return;
    const body = z.object({ name: z.string().trim().min(1).max(200), officialUrl: z.url() }).parse(req.body);
    return { newVerified: await verifyEmployer(body.name, body.officialUrl) };
  });
  app.post('/api/discovery/refresh-postings', async (req, reply) => {
    if (!await requireProfile(req, reply)) return;
    return { report: await runBackground('postings', refreshPostings) ?? { running: true } };
  });
  app.post('/api/discovery/seen', async (req, reply) => {
    try {
      const profile = await requireProfile(req, reply);
      if (!profile) return;
      const { leadIds } = z.object({ leadIds: z.array(z.string()).max(100) }).parse(req.body);
      const leads = await prisma.jobLead.findMany({ where: { id: { in: leadIds }, profileId: profile.id, postingId: { not: null } }, select: { postingId: true } });
      await prisma.postingExposure.createMany({ data: leads.map(l => ({ profileId: profile.id, postingId: l.postingId! })), skipDuplicates: true });
      return { ok: true };
    } catch (error) {
      if (error instanceof z.ZodError) {
        return reply.code(400).send({ error: 'Invalid request', details: error.issues });
      }
      req.log.error({ err: error }, 'Error in /api/discovery/seen');
      return reply.code(500).send({ error: (error as Error).message });
    }
  });
  app.post('/api/discovery/crawl', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { deepScoreTop, companyId, country, force } = z
      .object({
        deepScoreTop: z.number().min(0).max(60).default(DEFAULT_DEEP_SCORE_TOP),
        companyId: z.string().optional(),
        // '' means "no country chosen", same as omitting it; never a country.
        country: z.string().length(2).optional().or(z.literal('').transform(() => undefined)),
        force: z.boolean().default(false),
      })
      .parse(req.body ?? {});
    const target = countryByCode(country);
    if (country && !target) return reply.code(400).send({ error: `Searching in "${country}" is not supported yet.` });
    const report = await crawlAll(profile.id, { deepScoreTop, onlyCompanyId: companyId, country: target, openToIndia: !target, force });
    return { report };
  });

  /**
   * Find openings at the best-paying companies.
   *
   * The primary way in. `/crawl` re-reads boards you already know about;
   * this one reads the top-paying companies in the database for the roles
   * your profile points at, so the first run needs nothing but a resume.
   */
  app.post('/api/discovery/find', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const body = z
      .object({
        dryRun: z.boolean().default(false),
        maxQueries: z.number().min(1).max(12).optional(),
        maxBoards: z.number().min(1).max(500).optional(),
        deepScoreTop: z.number().min(0).max(60).default(DEFAULT_DEEP_SCORE_TOP),
        country: z.string().length(2).optional().or(z.literal('').transform(() => undefined)),
        mode: z.enum(['incremental', 'full']).default('incremental'),
        /** Kept for older clients; new clients should send `mode`. */
        force: z.boolean().optional(),
        /** Continue the newest interrupted/failed run instead of starting over. */
        resume: z.boolean().default(false),
      })
      .parse(req.body ?? {});

    if (body.country && !countryByCode(body.country)) {
      return reply.code(400).send({ error: `Searching in "${body.country}" is not supported yet.` });
    }

    if (body.dryRun) {
      try {
        return { report: await findJobs(profile.id, { ...body, openToIndia: !body.country }) };
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    }

    // A real search runs in the background: it outlives this request, saves
    // progress per company, and a restart only pauses it until it is resumed.
    if (!body.resume) {
      await prisma.profile.update({ where: { id: profile.id }, data: { discoveryCountry: body.country ?? null, discoveryOpenToIndia: !body.country } });
    }
    const { resume: _resume, force: _force, ...params } = body;
    const run = await startFindRun(profile.id, { ...params, mode: body.force ? 'full' : body.mode, openToIndia: !body.country, resume: body.resume });
    return { run };
  });

  /** The newest find run for this profile, live or finished. The page polls this. */
  app.get('/api/discovery/find/status', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    return { run: await latestFindRun(profile.id) };
  });

  /** How far the running search has got; the page polls this to show jobs as they arrive. */
  app.get('/api/discovery/progress', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    return { progress: searchProgress(profile.id) };
  });

  /**
   * Re-check the jobs already in the queue: drop the ones now too old, too
   * senior, outside the chosen country, or closed on their board.
   */
  app.post('/api/discovery/recheck-leads', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { country } = z.object({ country: z.string().length(2).optional().or(z.literal('').transform(() => undefined)) }).parse(req.body ?? {});
    const target = countryByCode(country);
    if (country && !target) return reply.code(400).send({ error: `Searching in "${country}" is not supported yet.` });
    return { report: await recheckLeads(profile.id, { country: target, openToIndia: !target }) };
  });

  app.post('/api/discovery/rescore', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;
    const { limit } = z.object({ limit: z.number().min(1).max(60).default(20) }).parse(req.body ?? {});
    return { rescored: await rescore(profile.id, limit) };
  });
}
