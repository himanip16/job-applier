import { countryByCode } from '@ja/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveCompany } from '../discovery/companySearch.js';
import { FirecrawlError, isFirecrawlConfigured } from '../discovery/firecrawl.js';
import { DEFAULT_DEEP_SCORE_TOP } from '../discovery/deepScore.js';
import { findJobs } from '../discovery/findJobs.js';
import { LlmUnavailableError } from '../llm/client.js';
import type { RequireProfile } from './types.js';

export function registerCompanySearchRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  /**
   * One company's relevant openings, from just its name.
   *
   * Works out where the company posts its jobs (discovery/companySearch.ts),
   * then reads that one company through the same pipeline as /find: matched
   * against the roles on your profile, filtered to the country, scored, and
   * saved to the queue. Always reads it fresh - you asked for this company now.
   */
  app.post('/api/discovery/company', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const body = z
      .object({
        company: z.string().trim().min(1).max(300),
        deepScoreTop: z.number().min(0).max(60).default(DEFAULT_DEEP_SCORE_TOP),
        country: z.string().length(2).optional(),
      })
      .parse(req.body ?? {});

    // countryByCode uppercases, so "in" and "IN" both work; findJobs resolves
    // the code again the same way.
    if (body.country && !countryByCode(body.country)) {
      return reply.code(400).send({ error: `Searching in "${body.country}" is not supported yet.` });
    }

    // No country chosen means "only jobs someone in India could take" - same
    // rule /find applies.
    const openToIndia = !body.country;

    let resolved: Awaited<ReturnType<typeof resolveCompany>>;
    try {
      resolved = await resolveCompany(body.company);
    } catch (err) {
      // Resolution probes ATS boards, fires web searches and fetches pages, so
      // its failures are upstream problems, not bad input.
      req.log.error({ err }, 'company resolution failed');
      return reply.code(502).send({ error: 'Could not reach job sources. Try again shortly.' });
    }
    const { company, notes } = resolved;
    if (!company) {
      return reply.code(404).send({
        error:
          `Could not find where ${body.company} posts its jobs: no Greenhouse, Lever, Ashby or Workable board by that name, ` +
          `${isFirecrawlConfigured() ? 'nothing in a web search of those sites, ' : ''}and no LinkedIn company page that matches. ` +
          'Check the spelling, or paste a link to its careers page instead.',
      });
    }

    try {
      const report = await findJobs(profile.id, {
        country: body.country,
        openToIndia,
        deepScoreTop: body.deepScoreTop,
        force: true,
        deps: { companies: () => [company] },
      });
      return {
        report: { ...report, notes: [...notes, ...report.notes] },
        company: { company: company.company, source: company.source, handle: company.handle, via: company.via },
      };
    } catch (err) {
      // Let the app error handler apply its 429/400 policy for provider
      // outages and rate limits.
      if (err instanceof LlmUnavailableError) throw err;
      // findJobs rejects a second run while one is in flight for this profile;
      // that is a conflict, not a bad request.
      if (err instanceof Error && err.message.startsWith('A search is already running')) {
        return reply.code(409).send({ error: err.message });
      }
      // Everything else thrown as a plain Error is a message written for a
      // person (empty profile, rejected key, exhausted balance) - same
      // contract /find relies on. Infrastructure failures are not.
      if (err instanceof FirecrawlError) {
        req.log.error({ err }, 'company search: Firecrawl failed');
        return reply.code(502).send({ error: 'Could not reach job sources. Try again shortly.' });
      }
      if (!(err instanceof Error) || err.name.startsWith('Prisma')) {
        req.log.error({ err }, 'company search failed unexpectedly');
        return reply.code(500).send({ error: 'Search failed unexpectedly.' });
      }
      return reply.code(400).send({ error: err.message });
    }
  });
}
