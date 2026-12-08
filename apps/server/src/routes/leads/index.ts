/**
 * Lead routes module.
 *
 * This module aggregates all lead-related route handlers and provides
 * a single registration function for the main app.
 */

import type { FastifyInstance } from 'fastify';
import type { RequireProfile } from '../types.js';
import { registerRescoringRoutes } from './routes/rescoringRoutes.js';
import { registerLeadListingRoutes } from './routes/leadRoutes.js';
import { registerStatusRoutes } from './routes/statusRoutes.js';
import { registerApplicationRoutes } from './routes/applicationRoutes.js';
import { registerExclusionRoutes } from './routes/exclusionRoutes.js';
import { registerAuditRoutes } from './routes/auditRoutes.js';

/**
 * Register all lead-related routes.
 *
 * This function registers all route handlers for lead operations,
 * organized by domain for better maintainability.
 */
export function registerLeadRoutes(app: FastifyInstance, requireProfile: RequireProfile) {
  registerRescoringRoutes(app, requireProfile);
  registerLeadListingRoutes(app, requireProfile);
  registerStatusRoutes(app, requireProfile);
  registerApplicationRoutes(app, requireProfile);
  registerExclusionRoutes(app, requireProfile);
  registerAuditRoutes(app, requireProfile);
}
