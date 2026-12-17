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

    // Log the full error with request context for debugging
    req.log.error({ err: error, url: req.url, method: req.method }, 'Request failed');

    // In development, return the actual error message for easier debugging
    // In production, return a generic message to avoid exposing sensitive information
    const isDevelopment = process.env.NODE_ENV !== 'production';
    const errorMessage = isDevelopment
      ? error.message || 'Internal server error'
      : 'Internal server error';

    // Include request ID in error response for log correlation
    const requestId = req.id;

    return reply.code(500).send({ error: errorMessage, requestId });
  });
}
