import type { Prisma } from '../lib/db.js';
import { API_SOURCES } from './sources/index.js';
import type { LeadSort, SortDir } from './leadRanking.js';

export interface LeadListQuery {
  status: string;
  page: number;
  limit: number;
  sort: LeadSort;
  /** Which way the sort runs; ignored by the composite orders. */
  dir: SortDir;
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

const MAX_LIMIT = 200;

/**
 * Validate and normalize query parameters.
 *
 * Ensures page >= 1, limit is between 1 and MAX_LIMIT, and q is trimmed.
 * Also validates numeric fields to prevent NaN from passing through.
 */
export function cleanQuery(query: LeadListQuery): LeadListQuery {
  const cleaned = { ...query };

  // Ensure page is at least 1
  cleaned.page = Math.max(1, query.page);

  // Clamp limit to [1, MAX_LIMIT]
  cleaned.limit = Math.max(1, Math.min(query.limit, MAX_LIMIT));

  // Trim search query to prevent "only spaces" matching everything
  cleaned.q = query.q.trim();

  // Validate numeric fields to prevent NaN
  if (cleaned.minScore !== undefined && !Number.isFinite(cleaned.minScore)) {
    cleaned.minScore = undefined;
  }
  if (cleaned.postedWithin !== undefined && !Number.isFinite(cleaned.postedWithin)) {
    cleaned.postedWithin = undefined;
  }
  if (cleaned.minPay !== undefined && !Number.isFinite(cleaned.minPay)) {
    cleaned.minPay = undefined;
  }
  if (cleaned.maxYears !== undefined && !Number.isFinite(cleaned.maxYears)) {
    cleaned.maxYears = undefined;
  }

  return cleaned;
}

/**
 * Build the Prisma where clause for the initial database query.
 */
export function buildWhereClause(profileId: string, query: LeadListQuery): Prisma.JobLeadWhereInput {
  const tab: Prisma.JobLeadWhereInput = { profileId };
  // Processing is a Saved card with a run attached (see leadSync); Saved is the rest.
  if (query.status === 'PROCESSING') {
    tab.status = 'SHORTLISTED';
    tab.applicationId = { not: null };
  } else if (query.status === 'SHORTLISTED') {
    tab.status = 'SHORTLISTED';
    tab.applicationId = { equals: null };
  } else if (query.status !== 'ALL') {
    tab.status = query.status as Prisma.JobLeadWhereInput['status'];
  }

  const where: Prisma.JobLeadWhereInput = { ...tab };

  // Collect all AND conditions to prevent overwriting
  const andConditions: Prisma.JobLeadWhereInput[] = [];

  // NEW status: leads without a posting, or with an open posting (availability not 'closed' or NULL)
  if (query.status === 'NEW') {
    andConditions.push({
      OR: [
        { postingId: null },
        {
          OR: [
            { posting: { is: { availability: { not: 'closed' } } } },
            { posting: { is: { availability: 'unknown' } } },
          ],
        },
      ],
    });
  }

  if (query.remote !== 'any') {
    where.remote = query.remote === 'yes';
  }
  if (query.minScore !== undefined) {
    where.score = { gte: query.minScore };
  }
  if (query.depth !== 'any') {
    where.deepScored = query.depth === 'deep';
  }
  if (query.company) {
    where.companyName = query.company;
  } else if (query.notCompanies.length) {
    where.companyName = { notIn: query.notCompanies };
  }
  if (query.postedWithin) {
    where.postedAt = { gte: new Date(Date.now() - query.postedWithin * 86_400_000) };
  }
  if (query.autoApply) {
    where.ats = { in: [...AUTO_APPLY] };
  }
  if (query.q) {
    andConditions.push({
      OR: (['title', 'companyName', 'location', 'descriptionText'] as const).map((f) => ({
        [f]: { contains: query.q, mode: 'insensitive' },
      })),
    });
  }

  // Merge all AND conditions
  if (andConditions.length > 0) {
    where.AND = andConditions;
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
    // Staleness reads the board's last sighting, not only the posted date.
    posting: { select: { lastSeenAt: true } },
  };
}
