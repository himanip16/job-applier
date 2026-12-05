import { getJson } from '../http.js';
import { remoteFromLabel, stripHtml } from '../text.js';
import type { Source } from '../types.js';

interface AshbyJob {
  id?: string;
  isListed?: boolean;
  workplaceType?: string;
  compensation?: Record<string, unknown>;
  title: string;
  location?: string;
  isRemote?: boolean;
  publishedAt?: string;
  jobUrl?: string;
  applyUrl?: string;
  descriptionPlain?: string;
  descriptionHtml?: string;
}

export const ashbySource: Source = {
  id: 'ashby',
  completeCatalog: true,
  handleHint: 'org slug, e.g. the "acme" in jobs.ashbyhq.com/acme',

  async fetchJobs(handle) {
    const data = await getJson<{ jobs: AshbyJob[] }>(
      `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(handle)}?includeCompensation=true`,
    );
    if (!Array.isArray(data.jobs)) throw new Error('Invalid Ashby catalog response');
    if (data.jobs.some(j => j.isListed !== false && (!j.title || !(j.jobUrl || j.applyUrl)))) throw new Error('Incomplete Ashby posting');
    return data.jobs
      .filter((j) => j.isListed !== false)
      .map((j) => ({
        url: (j.jobUrl ?? j.applyUrl)!,
        sourcePostingId: j.id,
        applyUrl: j.applyUrl,
        compensation: j.compensation ? { provenance: 'advertised', ...j.compensation } : undefined,
        ats: 'ashby',
        title: j.title,
        companyName: handle,
        location: j.location,
        remote: remoteFromLabel(j.workplaceType, j.location ?? ''),
        descriptionText: j.descriptionPlain ?? stripHtml(j.descriptionHtml ?? ''),
        lastPublishedAt: j.publishedAt ? new Date(j.publishedAt) : undefined,
      }));
  },
};
