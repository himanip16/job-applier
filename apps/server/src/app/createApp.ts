import Fastify from 'fastify';
import { registerErrorHandler } from './errorHandler.js';
import { configureHttp } from './http.js';
import { registerRoutes } from './routes.js';

/** Build the API without starting a process, so it can also be reused by tests. */
export async function createApp() {
  const app = Fastify({ logger: false });
  await configureHttp(app);
  registerErrorHandler(app);
  registerRoutes(app);
  return app;
}
