import Fastify from 'fastify';
import { prisma } from '../../src/lib/db.js';
import { hashPassword } from '../../src/auth/passwords.js';
import { createSession, SESSION_COOKIE } from '../../src/auth/sessions.js';
import { registerErrorHandler } from '../../src/app/errorHandler.js';

/**
 * Shared setup for route-level suites.
 *
 * Each suite registers only the route module it is about, against the real
 * Postgres test database, so the assertions are about the handler's own
 * queries and status codes rather than a mocked stand-in.
 */

let counter = 0;

export async function makeUser(opts: { profile?: boolean; email?: string } = {}) {
  const email = opts.email ?? `route-${Date.now()}-${counter++}@example.com`;
  const user = await prisma.user.create({
    data: { email, passwordHash: await hashPassword('a good long password') },
  });
  const profile = opts.profile === false
    ? null
    : await prisma.profile.create({
        data: { userId: user.id, email, fullName: 'Test User', firstName: 'Test', lastName: 'User' },
      });
  const { token } = await createSession(user.id, 'test-agent');
  return { user, profile, cookie: `${SESSION_COOKIE}=${token}` };
}

/** A Fastify app with the same error-to-response policy the API uses. */
export function makeApp() {
  const app = Fastify({ logger: false });
  registerErrorHandler(app);
  return app;
}

export const cookieHeader = (cookie: string) => ({ cookie });
