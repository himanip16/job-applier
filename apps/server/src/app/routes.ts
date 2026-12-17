import type { FastifyInstance } from 'fastify';
import { requireProfile } from '../auth/requireProfile.js';
import { registerAdminRoutes } from '../routes/admin.js';
import { registerAnswerRoutes } from '../routes/answers.js';
import { registerApplicationRoutes } from '../routes/applications.js';
import { registerAuthRoutes } from '../routes/auth.js';
import { cleanupRoutes } from '../routes/cleanup.js';
import { registerCompanyRoutes } from '../routes/companies.js';
import { registerCompanySearchRoutes } from '../routes/companySearch.js';
// import { registerConnectionRoutes } from '../routes/connections.js';
import { registerDiscoveryRoutes } from '../routes/discovery.js';
import { registerFactsRoutes } from '../routes/facts.js';
import { registerInterviewPrepRoutes } from '../routes/interviewPrep.js';
import { registerJobDetailRoutes } from '../routes/jobDetail.js';
import { registerLeadRoutes } from '../routes/leads.js';
import { registerOverviewRoutes } from '../routes/overview.js';
import { registerPreferenceRoutes } from '../routes/preferences.js';
import { registerProfileRoutes } from '../routes/profile.js';
import { registerQuestionDraftRoutes } from '../routes/questionDrafts.js';
import { registerQuestionQueueRoutes } from '../routes/questionQueue.js';
import { registerResearchRoutes } from '../routes/research.js';
import { registerResumeRoutes } from '../routes/resume.js';
import { registerResumeUploadRoutes } from '../routes/resumeUpload.js';
import { registerSettingsRoutes } from '../routes/settings.js';
import { registerStreamRoutes } from '../routes/stream.js';
import { registerTrackerRoutes } from '../routes/tracker.js';

/** The single route inventory makes the API surface easy to audit. */
export function registerRoutes(app: FastifyInstance) {
  registerAuthRoutes(app);
  registerCompanyRoutes(app, requireProfile);
  registerDiscoveryRoutes(app, requireProfile);
  registerCompanySearchRoutes(app, requireProfile);
  registerLeadRoutes(app, requireProfile);
  registerPreferenceRoutes(app, requireProfile);
  registerResumeRoutes(app, requireProfile);
  registerTrackerRoutes(app, requireProfile);
  registerSettingsRoutes(app);
  registerJobDetailRoutes(app, requireProfile);
  registerProfileRoutes(app, requireProfile);
  // registerConnectionRoutes(app, requireProfile);
  registerFactsRoutes(app, requireProfile);
  registerApplicationRoutes(app, requireProfile);
  registerInterviewPrepRoutes(app, requireProfile);
  registerAnswerRoutes(app, requireProfile);
  registerQuestionDraftRoutes(app, requireProfile);
  registerQuestionQueueRoutes(app, requireProfile);
  registerStreamRoutes(app, requireProfile);
  registerResumeUploadRoutes(app, requireProfile);
  registerOverviewRoutes(app);
  registerAdminRoutes(app);
  cleanupRoutes(app, requireProfile);
  registerResearchRoutes(app, requireProfile);

  app.get('/api/health', async () => ({ ok: true }));
}
