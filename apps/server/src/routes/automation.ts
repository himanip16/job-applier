import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/db.js';
import { getSchedule, requestRun, saveSchedule } from '../automation/service.js';
import type { RequireProfile } from './types.js';

export function registerAutomationRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  app.get('/api/automation', async (req, reply) => {
    const profile = await requireProfile(req, reply); if (!profile) return;
    const [schedule, runs, worker] = await Promise.all([
      getSchedule(profile.id),
      prisma.automationRun.findMany({ where: { profileId: profile.id }, orderBy: { createdAt: 'desc' }, take: 30,
        include: { applications: { select: { id: true, status: true, blockedReason: true, job: { select: { title: true, company: true } } } } } }),
      prisma.schedulerLease.findUnique({ where: { leaseKey: 'application-worker' } }),
    ]);
    return { schedule, runs, workerOnline: !!worker && worker.status === 'ACTIVE' && worker.expiresAt > new Date() };
  });
  app.put('/api/automation', async (req, reply) => {
    const profile = await requireProfile(req, reply); if (!profile) return;
    return { schedule: await saveSchedule(profile.id, req.body) };
  });
  app.post('/api/automation/run', async (req, reply) => {
    const profile = await requireProfile(req, reply); if (!profile) return;
    const { requestId } = z.object({ requestId: z.string().uuid() }).parse(req.body);
    const run = await requestRun(profile.id, requestId);
    return reply.code(202).send({ run });
  });
  app.post('/api/automation/pause', async (req, reply) => {
    const profile = await requireProfile(req, reply); if (!profile) return;
    await getSchedule(profile.id);
    const schedule = await prisma.automationSchedule.update({ where: { profileId: profile.id }, data: { enabled: false, allowSubmit: false, nextRunAt: null, version: { increment: 1 } } });
    return { schedule };
  });
}
