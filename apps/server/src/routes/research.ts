import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/db.js';
import { triggerCompanyResearch, getOrCreateResearch } from '../research/service.js';
import type { RequireProfile } from './types.js';

export function registerResearchRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  // Get research status for a job
  app.get('/api/research/job/:jobId', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const { jobId } = z.object({ jobId: z.string() }).parse(req.params);

    const job = await prisma.job.findUnique({
      where: { id: jobId },
      select: {
        id: true,
        company: true,
        researchStatus: true,
        researchedAt: true,
        coverNote: true,
        coverNoteSource: true,
      },
    });

    if (!job) {
      return reply.code(404).send({ error: 'Job not found' });
    }

    // Get company research if available
    const companyKey = job.company.toLowerCase().replace(/[^\w\s-]/g, '').replace(/\s+/g, '-');
    const companyResearch = await prisma.companyResearch.findUnique({
      where: { companyKey },
    });

    return {
      job: {
        id: job.id,
        company: job.company,
        researchStatus: job.researchStatus,
        researchedAt: job.researchedAt,
        coverNote: job.coverNote,
        coverNoteSource: job.coverNoteSource,
      },
      companyResearch: companyResearch ? {
        id: companyResearch.id,
        status: companyResearch.status,
        completedAt: companyResearch.completedAt,
        insights: companyResearch.insights,
        githubOrg: companyResearch.githubOrg,
        domain: companyResearch.domain,
      } : null,
    };
  });

  // Trigger research for a company
  app.post('/api/research/trigger', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const body = z.object({
      companyName: z.string(),
      domain: z.string().optional(),
    }).parse(req.body);

    try {
      const { researchId } = await triggerCompanyResearch(body.companyName, body.domain);
      return { researchId };
    } catch (error) {
      return reply.code(500).send({ error: String(error) });
    }
  });

  // Get research status by research ID
  app.get('/api/research/:researchId', async (req, reply) => {
    const profile = await requireProfile(req, reply);
    if (!profile) return;

    const { researchId } = z.object({ researchId: z.string() }).parse(req.params);

    const research = await prisma.companyResearch.findUnique({
      where: { id: researchId },
    });

    if (!research) {
      return reply.code(404).send({ error: 'Research not found' });
    }

    return {
      id: research.id,
      companyKey: research.companyKey,
      companyName: research.companyName,
      status: research.status,
      githubOrg: research.githubOrg,
      domain: research.domain,
      insights: research.insights,
      completedAt: research.completedAt,
      failedAt: research.failedAt,
      errorMessage: research.errorMessage,
      expiresAt: research.expiresAt,
    };
  });
}
