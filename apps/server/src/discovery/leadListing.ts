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

export async function listLeads(profileId: string, query: LeadListQuery) {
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
  const directory = companyDirectory();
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
  const sorted = sortLeads(kept, query.sort as LeadSort, reports);

  // Company variety is useful for the recommendation queue, but it must not
  // override a literal posting-date order. Otherwise an older role from a
  // different company can appear ahead of a newer one.
  const listed = query.company || query.sort === 'posted' ? sorted : spreadByCompany(sorted);

  // Clamp rather than 404: deciding on the last lead of the last page would
  // otherwise land you on an empty one, which reads as "everything is gone".
  const total = kept.length;
  const pages = Math.max(1, Math.ceil(total / query.limit));
  const page = Math.min(query.page, pages);
  const pageIds = listed.slice((page - 1) * query.limit, page * query.limit).map((r) => r.id);
  const leads = (await prisma.jobLead.findMany({ where: { id: { in: pageIds } } })).sort(
    (a, b) => pageIds.indexOf(a.id) - pageIds.indexOf(b.id),
  );

  // ---- counts --------------------------------------------------------------------
  // Facets count the tab as a whole, so a choice never shows zero just because
  // another filter is on.
  const [counts, processing, strong, inTab] = await Promise.all([
    prisma.jobLead.groupBy({ by: ['status'], where: { profileId }, _count: true }),
    prisma.jobLead.count({ where: { profileId, status: 'SHORTLISTED', applicationId: { not: null } } }),
    prisma.jobLead.count({ where: { profileId, status: 'NEW', score: { gte: 70 } } }),
    prisma.jobLead.findMany({ where, select: { companyName: true, location: true } }),
  ]);

  const facets = calculateFacets(inTab, directory);

  return {
    leads: formatLeads(leads, directory, reports),
    counts: {
      ...Object.fromEntries(counts.map((c) => [c.status, c._count])),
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
