export interface Lead {
  id: string;
  url: string;
  ats: string;
  title: string;
  companyName: string;
  location: string | null;
  postedAt?: string | null;
  discoveredAt?: string | null;
  remote: boolean;
  descriptionText: string | null;
  score: number;
  deepScored: boolean;
  scoreReasons: {
    verdict?: string;
    seniorityFit?: string;
    forIt?: string[];
    againstIt?: string[];
    dealbreaker?: string;
    likedTerms?: string[];
    dislikedTerms?: string[];
    affinity?: number;
    sharedTerms?: string[];
    missingTerms?: string[];
  } | null;
  status: string;
  /** The run for this job. On a Saved card it means the run is still going (Processing). */
  applicationId?: string | null;
  /** What people reported being paid at this company on LeetCode; null when nobody has. */
  pay?: { baseMedian: number | null; totalMedian: number | null; baseReports: number; totalReports: number } | null;
  /** Interview-experience posts naming the company on LeetCode in the last 90 days. */
  interviews90d?: number;
  /** The LeetCode posts behind those numbers. */
  leetcode?: { title: string; url: string; date: string; kind: 'pay' | 'interview' }[];
  tier?: string | null;
  /** What the description says about experience, verbatim; null when it says nothing. */
  experience?: { min: number; max?: number; quote: string } | null;
  /** Whether the app can fill this board's form by itself. */
  autoApply?: boolean;
}

/** A filter option with how many jobs in the current tab have it. */
export interface Facet {
  name: string;
  count: number;
}

export interface LeadPage {
  leads: Lead[];
  counts: Record<string, number>;
  facets: { companies: Facet[]; cities: Facet[]; tiers: Facet[] };
  total: number;
  page: number;
  pages: number;
  limit: number;
  strong: number;
  maxRescoreBatch: number;
}

/** Live progress of a running search, polled while Find is busy. */
export interface SearchProgress {
  phase: 'reading' | 'scoring' | 'done';
  startedAt: string;
  companiesTotal: number;
  companiesDone: number;
  newLeads: number;
}

/** One job apply-bulk could not queue; `code` is the server's stable reason. */
export interface ApplyBulkFailure {
  id: string;
  error: string;
  code?: string;
}

export interface RescoreResult {
  id: string;
  ok: boolean;
  score?: number;
  error?: string;
}

export interface SearchReport {
  planSource: 'model' | 'profile';
  roleTitles: string[];
  queries: { query: string; hits: number }[];
  boards: { ats: string; slug: string; company: string; openings: number; kept: number; rejections?: Record<string, number>; error?: string; status?: 'rate-limited' | 'fetch-failed' | 'parse-failed' | 'parsed-empty' | 'needs-adapter'; warnings?: string[] }[];
  jobsSeen: number;
  jobsFetched?: number;
  newLeads: number;
  skippedAlreadySeen: number;
  skippedTooSenior?: number;
  /** Internships, new-grad and campus hiring. */
  skippedTooJunior?: number;
  skippedTooOld?: number;
  skippedOtherCountry?: number;
  /** Titles that matched none of the planned roles. */
  skippedOffPlan?: number;
  /** Sales, recruiting, legal and the like. */
  skippedWrongDomain?: number;
  /** A few of the titles behind each count, so an over-strict filter is visible. */
  droppedExamples?: { offPlan: string[]; wrongDomain: string[]; tooOld?: string[]; tooSenior?: string[]; tooJunior?: string[]; otherCountry?: string[] };
  /** Kept postings that did not say where they are. */
  keptUnknownLocation?: number;
  /** Listed companies with no careers source set up, so not read. */
  noSource?: string[];
  /** Read in the last few hours, so not read again this run. */
  recentlyCrawled?: { company: string; crawledAt: string }[];
  deepScored: number;
  companiesRegistered: number;
  rerankedExisting: number;
  /** Every rejection this run by rule, biggest first. Older servers did not send it. */
  rejectionsByRule?: { rule: string; count: number; share: number }[];
  /** Lexical-score bands of postings that passed screening. */
  scoreBands?: { under15: number; from15to24: number; from25to39: number; from40: number };
  nearMiss?: number;
  /** 'suspect' when many openings were read but none kept. Older servers did not send it. */
  status?: 'ok' | 'suspect';
  notes: string[];
  errors: { where: string; error: string }[];
}

/** A persisted "Find new jobs" run; survives reloads and server restarts. */
export interface FindRun {
  id: string;
  status: 'running' | 'done' | 'failed' | 'interrupted';
  progress: {
    phase: 'reading' | 'scoring' | 'done';
    startedAt: string;
    companiesTotal: number;
    companiesDone: number;
    reading: string[];
    newLeads: number;
  } | null;
  report: SearchReport | null;
  /** The options the run was started with, so a reloaded page can retry the same search. */
  params?: { country?: string; mode?: 'incremental' | 'full' } | null;
  error: string | null;
  /** Stable code for a failed run, e.g. DB_SCHEMA_MISMATCH. Older servers omit it. */
  errorCode?: string | null;
}

export interface Company {
  id: string;
  name: string;
  source: string;
  handle: string;
  lastCrawledAt: string | null;
  lastCrawlNote: string | null;
}
