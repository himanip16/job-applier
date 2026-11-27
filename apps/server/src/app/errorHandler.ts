import type { FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { LlmUnavailableError } from '../llm/client.js';

/** Keep error-to-response policy consistent for every route module. */
export function registerErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({ error: 'Invalid request', issues: error.issues });
    }

    if (error instanceof LlmUnavailableError) {
      if (error.retryable && /rate limit|quota exhausted|429/i.test(error.message)) {
        return reply.code(429).send({ error: error.message });
      }
      return reply.code(400).send({ error: error.message });
    }

    req.log.error(error);
    return reply.code(500).send({ error: 'Internal server error' });
  });
}
