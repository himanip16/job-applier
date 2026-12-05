import type { Prisma } from '../lib/db.js';
import { API_SOURCES } from './sources/index.js';

export interface LeadListQuery {
  status: string;
  page: number;
  limit: number;
  sort: string;
  q: string;
  remote: 'any' | 'yes' | 'no';
  minScore?: number;
  depth: 'any' | 'deep' | 'quick';
  postedWithin?: number;
  country?: string;
  city?: string;
  company?: string;
  notCompanies: string[];
  tier?: string;
  minPay?: number;
  hiring: boolean;
  maxYears?: number;
  autoApply: boolean;
  excludeSenior: boolean;
}

/** The boards the app has form adapters for. */
const AUTO_APPLY = new Set(API_SOURCES.map((s) => s.id));

/**
 * Build the Prisma where clause for the initial database query.
 */
export function buildWhereClause(profileId: string, query: LeadListQuery): Prisma.JobLeadWhereInput {
  const tab: Prisma.JobLeadWhereInput = { profileId };
  // Processing is a Saved card with a run attached (see leadSync); Saved is the rest.
  if (query.status === 'PROCESSING') Object.assign(tab, { status: 'SHORTLISTED', applicationId: { not: null } });
  else if (query.status === 'SHORTLISTED') Object.assign(tab, { status: 'SHORTLISTED', applicationId: null });
  else if (query.status !== 'ALL') tab.status = query.status as Prisma.JobLeadWhereInput['status'];

  const where: Prisma.JobLeadWhereInput = { ...tab };
  if (query.status === 'NEW') where.AND = [{ OR: [{ postingId: null }, { posting: { is: { availability: { not: 'closed' } } } }] }];
  if (query.remote !== 'any') where.remote = query.remote === 'yes';
  if (query.minScore !== undefined) where.score = { gte: query.minScore };
  if (query.depth !== 'any') where.deepScored = query.depth === 'deep';
  if (query.company) where.companyName = query.company;
  else if (query.notCompanies.length) where.companyName = { notIn: query.notCompanies };
  if (query.postedWithin) where.postedAt = { gte: new Date(Date.now() - query.postedWithin * 86_400_000) };
  if (query.autoApply) where.ats = { in: [...AUTO_APPLY] };
  if (query.q) {
    where.OR = (['title', 'companyName', 'location', 'descriptionText'] as const).map((f) => ({
      [f]: { contains: query.q, mode: 'insensitive' },
    }));
  }

  return where;
}

/**
 * Build the select clause for the initial database query.
 */
export function buildSelectClause(query: LeadListQuery): Prisma.JobLeadSelect {
  const waiting = query.status === 'NEW';
  return {
    id: true,
    url: true,
    title: true,
    companyName: true,
    location: true,
    remote: true,
    score: true,
    postedAt: true,
    discoveredAt: true,
    ats: true,
    descriptionText: waiting || query.excludeSenior || query.maxYears !== undefined,
  };
}
