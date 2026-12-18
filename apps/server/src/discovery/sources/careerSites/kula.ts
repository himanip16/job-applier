import { getJson } from '../http.js';
import { looksRemote, stripHtml } from '../text.js';
import type { DiscoveredJob, Source } from '../types.js';
import { dedupe, toDate } from './shared.js';

interface KulaJob {
  id: number;
  title: string;
  launch_at?: string;
  ats_job?: {
    job_description?: string;
    workplace?: string;
    employment_type?: string;
    work_type_name?: string;
    ats_department?: string;
    offices?: { name?: string; city?: string; state?: string; country?: string }[];
  };
}

const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * Kula career sites, used by Slice.
 *
 * Handle: the account name, e.g. "slice" for careers.kula.ai/slice. Its
 * internal job-posts API returns every listed posting with the full
 * description in one call. The detail URL's slug is cosmetic - Kula
 * redirects an id with any slug to the canonical one - so it is derived from
 * the title.
 */
export const kulaSource: Source = {
  id: 'kula',
  handleHint: 'account name, e.g. "slice" for careers.kula.ai/slice',

  async fetchJobs(handle) {
    if (!/^[a-z0-9-]+$/i.test(handle)) throw new Error(`Kula handle should be the account name, got "${handle}"`);
    const res = await getJson<{ data?: KulaJob[] }>(
      `https://careers.kula.ai/api/internal/ats_job_posts?accountName=${encodeURIComponent(handle)}&page=1&type=ats_job_post.index&items=1000`,
    );
    return dedupe((res.data ?? []).map((j): DiscoveredJob => {
      const ats = j.ats_job ?? {};
      const location = [...new Set((ats.offices ?? []).map((o) => o.name || [o.city, o.state, o.country].filter(Boolean).join(', ')).filter(Boolean))].join('; ');
      return {
        sourcePostingId: `kula:${j.id}`,
        url: `https://careers.kula.ai/${handle}/${j.id}-${slug(j.title)}?jobs=true`,
        ats: 'kula',
        title: j.title,
        companyName: handle,
        location: location || undefined,
        remote: looksRemote(`${j.title} ${location} ${ats.workplace ?? ''} ${ats.work_type_name ?? ''}`),
        descriptionText: stripHtml(ats.job_description ?? ''),
        postedAt: toDate(j.launch_at),
      };
    }));
  },
};
