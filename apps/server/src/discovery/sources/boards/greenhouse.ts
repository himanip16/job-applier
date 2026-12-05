import { getJson } from '../http.js';
import { looksRemote, remoteFrom, stripHtml } from '../text.js';
import type { Source } from '../types.js';

interface GhJob {
  id: number;
  title: string;
  absolute_url: string;
  /**
   * When the posting first went live. Not `updated_at`: any edit bumps that,
   * and a year-old posting someone touched yesterday would read as new.
   */
  first_published?: string;
  updated_at?: string;
  content?: string;
  location?: { name?: string };
  /** The company's own display name. Greenhouse sends it; most boards fill it in. */
  company_name?: string;
}

export const greenhouseSource: Source = {
  id: 'greenhouse',
  completeCatalog: true,
  handleHint: 'board slug, e.g. the "acme" in job-boards.greenhouse.io/acme',

  async fetchJobs(handle) {
    // `content=true` returns the full HTML description with the listing, so we
    // get everything in one request instead of N+1.
    const data = await getJson<{ jobs: GhJob[] }>(
      `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(handle)}/jobs?content=true`,
    );
    if (!Array.isArray(data.jobs)) throw new Error('Invalid Greenhouse catalog response');
    return data.jobs.map((j) => {
      if (!j.id || !j.absolute_url || !j.title) throw new Error('Incomplete Greenhouse posting');
      const loc = j.location?.name ?? '';
      const description = stripHtml(j.content ?? '');
      const location = !loc || /^(remote|hybrid|on[- ]?site)$/i.test(loc.trim())
        ? description.match(/^\s*Location:\s*([^\n]+)/im)?.[1]?.trim() || loc
        : loc;
      return {
        url: j.absolute_url,
        sourcePostingId: String(j.id),
        sourceUpdatedAt: j.updated_at ? new Date(j.updated_at) : undefined,
        ats: 'greenhouse',
        title: j.title,
        // The board API carries the real name ("Mercury") alongside the slug
        // ("mercury"), and a triage queue full of slugs reads like a bug.
        companyName: j.company_name || handle,
        location: location || undefined,
        remote: remoteFrom(looksRemote(`${loc} ${j.title}`), description.slice(0, 1200)),
        descriptionText: description,
        postedAt: j.first_published ? new Date(j.first_published) : undefined,
      };
    });
  },
};
