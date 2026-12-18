import { countryByCode } from '@ja/shared';
import { prisma, type Prisma } from '../lib/db.js';
import { decidedPostings } from './alreadyDecided.js';
import { companyDirectory } from './topCompanies.js';
import { leetcodeReports } from './leetcode/store.js';
import { buildWhereClause, buildSelectClause, cleanQuery, type LeadListQuery } from './leadQuery.js';
import { filterLeads, type LeadRow } from './leadFilters.js';
import { sortLeads, spreadByCompany, type LeadSort, recommendedRank } from './leadRanking.js';
import { formatLeads } from './leadPresentation.js';
import { calculateFacets } from './leadFacets.js';

/**
 * Which leads are on screen, in what order, one page at a time.
 *
 * Several filters and sorts need more than SQL - "in this country" reads the
 * location the way intake does, pay comes from the target-company list, the
 * recommended order blends three signals - so the matching set (a few thousand
 * short rows at most) is read once, filtered and ranked here, and only then is
 * the page cut. Filtering after cutting, as this used to, returned pages of 9
 * under a header promising 25.
 */

export type { LeadSort };
export type { LeadListQuery };
export { recommendedRank, spreadByCompany, cleanQuery };

/**
 * How many jobs are actually waiting on a decision in For you.
 *
 * The raw status count includes leads the waiting queue hides - ones already
 * decided under another link, or saved before a screening rule existed. The
 * tab badge and the nav badge both read this number so they can never
 * disagree with the list.
 */
export async function countWaitingLeads(profileId: string): Promise<number> {
  const countQuery: LeadListQuery = {
    status: 'NEW',
    page: 1,
    limit: 1,
    sort: 'score',
    dir: 'desc',
    q: '',
    remote: 'any',
    depth: 'any',
    notCompanies: [],
    hiring: false,
    autoApply: false,
    excludeSenior: false,
  };
  const [rows, decided, directory, reports] = await Promise.all([
    prisma.jobLead.findMany({ where: buildWhereClause(profileId, countQuery), select: buildSelectClause(countQuery) }),
    decidedPostings(profileId),
    companyDirectory(),
    Promise.resolve(leetcodeReports()),
  ]);
  return filterLeads(
    rows as LeadRow[],
    { waiting: true, decided, hiring: false, excludeSenior: false },
    directory,
    reports,
  ).length;
}

/**
 * The matching set in list order: the SQL-expressible filters, then the ones
 * and the ranking that need real rows. Shared by the paginated list and the
 * ids-only read, so "select all matching" selects exactly what the list shows.
 */
async function rankLeads(profileId: string, query: LeadListQuery) {
  // ---- the SQL-expressible part ---------------------------------------------
  const where = buildWhereClause(profileId, query);
  const select = buildSelectClause(query);

  const waiting = query.status === 'NEW';
  const [rows, decided] = await Promise.all([
    prisma.jobLead.findMany({
      where,
      orderBy: [{ score: 'desc' }, { discoveredAt: 'desc' }, { id: 'asc' }],
      select,
    }),
    waiting ? decidedPostings(profileId) : null,
  ]);

  // ---- the rest ----------------------------------------------------------------
  const directory = await companyDirectory();
  const reports = leetcodeReports();
  const country = countryByCode(query.country);

  const kept = filterLeads(
    rows as LeadRow[],
    {
      waiting,
      decided,
      maxYears: query.maxYears,
      country,
      city: query.city,
      tier: query.tier,
      minPay: query.minPay,
      hiring: query.hiring,
      excludeSenior: query.excludeSenior,
    },
    directory,
    reports,
  );

  // Sort according to the requested order
  const sorted = sortLeads(kept, query.sort as LeadSort, reports, query.dir);

  // Company variety is useful for the recommendation queue, but it must not
  // override a literal order (a date, a name, a place). Otherwise an older
  // role from a different company can appear ahead of a newer one.
  const literalOrder = ['posted', 'discovered', 'title', 'company', 'location'].includes(query.sort);
  const listed = query.company || literalOrder ? sorted : spreadByCompany(sorted);

  return { where, listed, directory, reports };
}

/**
 * Just the ids of the matching set, in list order, capped at `max`.
 *
 * "Select all N matching" needs the ids behind a filter without paying for
 * full rows, page reads or facets. `total` is the uncapped count, so the UI
 * can say when the cap is hiding some.
 */
export async function listLeadIds(profileId: string, query: LeadListQuery, max: number) {
  const { listed } = await rankLeads(profileId, query);
  return { ids: listed.slice(0, max).map((r) => r.id), total: listed.length };
}

export async function listLeads(profileId: string, query: LeadListQuery) {
  const { where, listed, directory, reports } = await rankLeads(profileId, query);

  // Clamp rather than 404: deciding on the last lead of the last page would
  // otherwise land you on an empty one, which reads as "everything is gone".
  const total = listed.length;
  const pages = Math.max(1, Math.ceil(total / query.limit));
  const page = Math.min(query.page, pages);
  const pageIds = listed.slice((page - 1) * query.limit, page * query.limit).map((r) => r.id);
  const leads = (await prisma.jobLead.findMany({ where: { id: { in: pageIds } } })).sort(
    (a, b) => pageIds.indexOf(a.id) - pageIds.indexOf(b.id),
  );

  // ---- counts --------------------------------------------------------------------
  // Facets count the tab as a whole, so a choice never shows zero just because
  // another filter is on.
  const [counts, processing, strong, inTab, newWaiting] = await Promise.all([
    prisma.jobLead.groupBy({ by: ['status'], where: { profileId }, _count: true }),
    prisma.jobLead.count({ where: { profileId, status: 'SHORTLISTED', applicationId: { not: null } } }),
    prisma.jobLead.count({ where: { profileId, status: 'NEW', score: { gte: 70 } } }),
    prisma.jobLead.findMany({ where, select: { companyName: true, location: true } }),
    countWaitingLeads(profileId),
  ]);

  const facets = calculateFacets(inTab, directory);

  return {
    leads: formatLeads(leads, directory, reports),
    counts: {
      ...Object.fromEntries(counts.map((c) => [c.status, c._count])),
      // The waiting-queue count, not the raw row count: it is what the tab
      // actually lists, and what the nav badge shows.
      NEW: newWaiting,
      SHORTLISTED: (counts.find((c) => c.status === 'SHORTLISTED')?._count ?? 0) - processing,
      PROCESSING: processing,
    },
    facets,
    total,
    page,
    pages,
    limit: query.limit,
    strong,
  };
}
