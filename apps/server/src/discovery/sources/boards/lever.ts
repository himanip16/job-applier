import { getJson } from '../http.js';
import { remoteFromLabel, stripHtml } from '../text.js';
import type { Source } from '../types.js';

interface LeverPosting {
  id: string;
  text: string;
  hostedUrl: string;
  applyUrl?: string;
  additionalPlain?: string;
  salaryRange?: { currency: string; interval: string; min: number; max: number };
  createdAt?: number;
  descriptionPlain?: string;
  description?: string;
  categories?: { location?: string; team?: string; commitment?: string };
  workplaceType?: string;
  lists?: { text: string; content: string }[];
}

export const leverSource: Source = {
  id: 'lever',
  completeCatalog: true,
  handleHint: 'org slug, e.g. the "acme" in jobs.lever.co/acme',

  async fetchJobs(handle) {
    const data = await getJson<LeverPosting[]>(
      `https://api.lever.co/v0/postings/${encodeURIComponent(handle)}?mode=json`,
    );
    if (!Array.isArray(data)) throw new Error('Invalid Lever catalog response');
    return data.map((p) => {
      if (!p.id || !p.hostedUrl || !p.text) throw new Error('Incomplete Lever posting');
      const extras = (p.lists ?? []).map((l) => `${l.text}\n${stripHtml(l.content)}`).join('\n\n');
      const loc = p.categories?.location ?? '';
      return {
        url: p.hostedUrl,
        sourcePostingId: p.id,
        applyUrl: p.applyUrl,
        compensation: p.salaryRange ? { provenance: 'advertised', ...p.salaryRange } : undefined,
        ats: 'lever',
        title: p.text,
        companyName: handle,
        location: loc || undefined,
        remote: remoteFromLabel(p.workplaceType, `${loc} ${p.text}`),
        descriptionText: [p.descriptionPlain ?? stripHtml(p.description ?? ''), extras, p.additionalPlain]
          .filter(Boolean)
          .join('\n\n'),
        postedAt: p.createdAt ? new Date(p.createdAt) : undefined,
      };
    });
  },
};
