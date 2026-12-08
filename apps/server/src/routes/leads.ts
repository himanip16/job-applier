/**
 * Lead routes - refactored for Single Responsibility Principle.
 *
 * This file now serves as a compatibility layer, re-exporting the
 * modularized route handlers from the leads/ directory.
 *
 * The original implementation has been split into:
 * - leads/constants.ts - Configuration constants
 * - leads/validators.ts - Validation logic
 * - leads/services/applicationService.ts - Application preparation business logic
 * - leads/routes/ - Route handlers organized by domain
 * - leads/index.ts - Main route registration
 */

export { registerLeadRoutes } from './leads/index.js';
export { MAX_RESCORE_BATCH, MAX_APPLY_BATCH } from './leads/constants.js';
