import { getJson } from '../http.js';
import { looksRemote, stripHtml } from '../text.js';
import type { DiscoveredJob, Source } from '../types.js';
import { dedupe, toDate } from './shared.js';

interface KekaJob {
  id: number;
  title: string;
  description?: string;
  excerpt?: string;
  jobType?: string;
  experience?: string;
  publishedOn?: string;
  jobLocations?: { name?: string; city?: string; state?: string; countryName?: string }[];
}

/**
 * Keka career portals, used by Jupiter and Blitz.
 *
 * Handle: `<tenant>/<portalId>`, e.g. `jupiter/b5279857-...`. The portal id is
 * the first UUID in the careers page's `/ats/documents/<id>/careerportal/...`
 * document URL. The embed widget returns every active posting with its full
 * description, so there is nothing to page or hydrate.
 */
export const kekaSource: Source = {
  id: 'keka',
  handleHint: 'tenant/portalId, e.g. "jupiter/b5279857-cf81-4dde-a215-fc48957ee2b5"',

  async fetchJobs(handle) {
    const m = handle.match(/^([a-z0-9-]+)\/([0-9a-f-]{20,})$/i);
    if (!m) throw new Error(`Keka handle should look like "tenant/portalId", got "${handle}"`);
    const [, tenant, portalId] = m as unknown as [string, string, string];
    const jobs = await getJson<KekaJob[]>(
      `https://${tenant}.keka.com/careers/api/embedjobs/default/active/${portalId}`,
    );
    return dedupe(jobs.map((j): DiscoveredJob => {
      const location = [...new Set((j.jobLocations ?? []).map((l) => l.name || [l.city, l.state, l.countryName].filter(Boolean).join(', ')).filter(Boolean))].join('; ');
      const title = stripHtml(j.title);
      return {
        sourcePostingId: `keka:${tenant}:${j.id}`,
        url: `https://${tenant}.keka.com/careers/jobdetails/${j.id}`,
        ats: 'keka',
        title,
        companyName: tenant,
        location: location || undefined,
        remote: looksRemote(`${title} ${location} ${j.jobType ?? ''}`),
        descriptionText: stripHtml(j.description ?? j.excerpt ?? ''),
        postedAt: toDate(j.publishedOn),
      };
    }));
  },
};
