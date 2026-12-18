import { getJson } from '../http.js';
import { looksRemote } from '../text.js';
import type { DiscoveredJob, Source } from '../types.js';
import { dedupe } from './shared.js';

interface JuspayJob {
  job_id: string;
  job_title: string;
  job_location?: string;
  job_type?: string;
  category?: string;
  experience_year?: number;
  is_global?: boolean;
  opening_status?: boolean;
  job_description_career?: string;
}

/**
 * Juspay's careers API, behind joinus.juspay.in.
 *
 * The `isGlobal` flag decides which set is returned; `false` (or omitting it)
 * lists the India roles, while `true` returned an empty list on every check.
 * The detail page is joinus.juspay.in/jobs/<job_id>.
 */
export const juspaySource: Source = {
  id: 'juspay',
  handleHint: 'unused - Juspay careers',

  async fetchJobs(_handle) {
    const res = await getJson<{ allJobs?: JuspayJob[] }>(
      'https://joinus.juspay.in/api/careerJobOpening?limit=1000&isGlobal=false',
    );
    return dedupe((res.allJobs ?? [])
      .filter((j) => j.opening_status !== false)
      .map((j): DiscoveredJob => {
        const location = j.job_location ?? '';
        return {
          sourcePostingId: `juspay:${j.job_id}`,
          url: `https://joinus.juspay.in/jobs/${encodeURIComponent(j.job_id)}`,
          ats: 'juspay',
          title: j.job_title,
          companyName: 'Juspay',
          location: location || undefined,
          remote: looksRemote(`${location} ${j.job_type ?? ''}`),
          descriptionText: j.job_description_career ?? '',
        };
      }));
  },
};
