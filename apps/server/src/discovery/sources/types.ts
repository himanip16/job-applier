import type { Country } from '@ja/shared';
import type { WorkMode } from './text.js';

export interface DiscoveredJob {
  sourcePostingId?: string;
  catalogId?: string;
  applyUrl?: string;
  sourceUpdatedAt?: Date;
  lastPublishedAt?: Date;
  firstSeenAt?: Date;
  /** When the board last listed it. Better evidence of being live than the posted date. */
  lastSeenAt?: Date;
  lastVerifiedOpenAt?: Date;
  compensation?: Record<string, unknown>;
  url: string;
  ats: string;
  title: string;
  companyName: string;
  location?: string;
  remote: WorkMode;
  descriptionText: string;
  postedAt?: Date;
}

/**
 * What the caller is looking for, for boards too big to read whole.
 *
 * NVIDIA or Google list thousands of openings worldwide; reading all of them
 * to keep the dozen that match is slow and impolite. The sources that can
 * search server-side use these; the small ATS boards ignore them and return
 * everything, which the caller filters anyway.
 */
export interface FetchHints {
  /** Role titles to search for, e.g. ["Software Engineer", "Backend Engineer"]. */
  queries?: string[];
  country?: Country;
  /** Reports incomplete results without discarding the postings that were read. */
  onWarning?: (message: string) => void;
  /**
   * The site rate-limited part of this read. The postings read so far are still
   * returned, but the caller should treat the site as retryable next run
   * instead of caching the partial result as a finished crawl.
   */
  onRateLimit?: (message: string) => void;
  /**
   * HTTP through a real browser, for sites that challenge plain fetch
   * (Cloudflare answers Node/curl with 429 but lets the browser through).
   */
  browserFetch?: (
    url: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ) => Promise<{ status: number; text: string; retryAfter?: string | null }>;
}

export interface Source {
  id: string;
  /** Only true for validated, unfiltered feeds returning every listed posting. */
  completeCatalog?: boolean;
  /** Human-readable hint for what `handle` should be. */
  handleHint: string;
  fetchJobs(handle: string, hints?: FetchHints): Promise<DiscoveredJob[]>;
}
