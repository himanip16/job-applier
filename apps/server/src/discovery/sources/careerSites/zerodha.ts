import { getJson } from '../http.js';
import { looksRemote, stripHtml } from '../text.js';
import type { DiscoveredJob, Source } from '../types.js';
import { dedupe } from './shared.js';

interface ZerodhaJob {
  name: string;
  job_title: string;
  location?: string;
  location_type?: string;
  description?: string;
}

/**
 * Zerodha's careers API. The site is a small SPA with a modal, so there is no
 * per-posting page: the link carries the posting's `name` as a query parameter
 * and the list itself already holds the full description.
 */
export const zerodhaSource: Source = {
  id: 'zerodha',
  handleHint: 'unused - Zerodha careers',

  async fetchJobs(_handle) {
    const res = await getJson<{ count?: number; data?: ZerodhaJob[] }>('https://careers.zerodha.com/api/jobs');
    return dedupe((res.data ?? []).map((j): DiscoveredJob => {
      const location = j.location ?? '';
      return {
        sourcePostingId: `zerodha:${j.name}`,
        url: `https://careers.zerodha.com/?jobid=${encodeURIComponent(j.name)}`,
        ats: 'zerodha',
        title: j.job_title,
        companyName: 'Zerodha',
        location: location || undefined,
        remote: looksRemote(`${location} ${j.location_type ?? ''}`),
        descriptionText: stripHtml(j.description ?? ''),
      };
    }));
  },
};
