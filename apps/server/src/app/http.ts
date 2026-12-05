import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';
import { ownsStaticFile } from './staticOwnership.js';
import { currentUser } from '../auth/sessions.js';
import { artifactsDir, resumesDir } from '../lib/config.js';
import { createRequestLogger } from '../lib/logger.js';

const PUBLIC_API = new Set([
  '/api/auth/me',
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/logout',
  '/api/auth/reset-request',
  '/api/auth/reset-complete',
  '/api/health',
]);

/** Configure cross-cutting HTTP concerns before route modules are registered. */
export async function configureHttp(app: FastifyInstance) {
  const allowedOrigins = (process.env.WEB_ORIGIN ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  await app.register(cors, {
    origin: allowedOrigins.length ? allowedOrigins : true,
    credentials: true,
  });
  await app.register(multipart, { limits: { fileSize: 15 * 1024 * 1024 } });

  app.addHook('onRequest', async (req) => {
    try {
      const requestId = randomUUID();
      const correlationId = (req.headers['correlation-id'] as string) || requestId;

      req.id = requestId;
      (req as any).correlationId = correlationId;
      (req as any).log = createRequestLogger(requestId, correlationId);
    } catch (error) {
      console.error('[onRequest hook error]', error);
      throw error;
    }
  });

  // Route matching and wildcard decoding must precede ownership checks. This
  // also covers HEAD/range requests and encoded filenames.
  app.addHook('preHandler', async (req, reply) => {
    try {
      const route = req.routeOptions.url;
      const kind = route === '/artifacts/*' ? 'artifact' : route === '/files/resumes/*' ? 'resume' : null;
      if (!kind) return;
      const user = await currentUser(req);
      if (!user) return reply.code(401).send({ error: 'Sign in to use this.', code: 'AUTH_REQUIRED' });
      reply.header('Cache-Control', 'private, no-store');
      const relative = (req.params as { '*': string })['*'];
      if (!await ownsStaticFile(user.id, kind, relative)) {
        return reply.code(404).send({ error: 'Not found' });
      }
    } catch (error) {
      console.error('[preHandler static file error]', error);
      throw error;
    }
  });

  // Routes are protected by default; only authentication and health endpoints
  // are deliberately public.
  app.addHook('preHandler', async (req, reply) => {
    try {
      const path = req.url.split('?')[0] ?? '';
      if (!path.startsWith('/api/') || PUBLIC_API.has(path)) return;
      if (await currentUser(req)) return;
      return reply.code(401).send({ error: 'Sign in to use this.', code: 'AUTH_REQUIRED' });
    } catch (error) {
      console.error('[preHandler auth error]', error);
      throw error;
    }
  });

  await mkdir(artifactsDir, { recursive: true });
  await mkdir(resumesDir, { recursive: true });
  await app.register(fastifyStatic, { root: artifactsDir, prefix: '/artifacts/' });
  await app.register(fastifyStatic, {
    root: resumesDir,
    prefix: '/files/resumes/',
    decorateReply: false,
  });

  // Clients commonly send an empty JSON body to no-input endpoints. Treat it
  // as an object so each route can validate its actual requirements.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body.trim() : '';
    if (!text) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch (error) {
      done(error as Error, undefined);
    }
  });
}
