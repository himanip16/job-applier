import type { CompanyReport } from './leetcode/store.js';
import { requiredExperience, type ExperienceAsk } from './jobFilters.js';
import { API_SOURCES } from './sources/index.js';

/** The boards the app has form adapters for. */
const AUTO_APPLY = new Set(API_SOURCES.map((s) => s.id));

/** Known ATS adapter IDs - map unknown ones to null before the UI sees them. */
const KNOWN_ADAPTERS = new Set(API_SOURCES.map((s) => s.id));

export interface LeadRow {
  id: string;
  url: string;
  title: string;
  companyName: string;
  location: string | null;
  remote: boolean;
  score: number;
  postedAt: Date | null;
  discoveredAt: Date;
  descriptionText: string | null;
  ats: string;
}

export interface PresentedLead {
  id: string;
  url: string;
  title: string;
  companyName: string;
  location: string | null;
  remote: boolean;
  score: number;
  postedAt: Date | null;
  discoveredAt: Date;
  descriptionText: string | null;
  tier: string | null;
  autoApply: boolean;
  experience: ExperienceAsk | null;
  pay: { baseMedian: number | null; totalMedian: number | null; baseReports: number; totalReports: number } | null;
  interviews90d: number;
  leetcode: string[];
}

/**
 * Format leads for the API response, adding computed fields like tier, pay info, etc.
 */
export function formatLeads(
  leads: LeadRow[],
  directory: Map<string, { tier?: string }>,
  reports: Map<string, CompanyReport>,
): PresentedLead[] {
  const facts = (name: string) => directory.get(name.toLowerCase());
  const report = (name: string) => reports.get(name.toLowerCase());

  return leads.map((l) => {
    const rep = report(l.companyName);
    // Map unknown ATS adapters to null before the UI sees them
    const ats = KNOWN_ADAPTERS.has(l.ats) ? l.ats : null;
    return {
      ...l,
      ats,
      descriptionText: l.descriptionText?.slice(0, 600) ?? null,
      tier: facts(l.companyName)?.tier ?? null,
      autoApply: AUTO_APPLY.has(l.ats),
      // Only what the description says; null when it says nothing.
      experience: requiredExperience(l.descriptionText),
      pay: rep && (rep.baseReports || rep.totalReports)
        ? { baseMedian: rep.baseMedian, totalMedian: rep.totalMedian, baseReports: rep.baseReports, totalReports: rep.totalReports }
        : null,
      interviews90d: rep?.interviews90d ?? 0,
      leetcode: rep?.links?.map((link) => link.url) ?? [],
    };
  });
}
