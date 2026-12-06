/**
 * Transitional read view for existing application/queue code. New matches store
 * a posting reference; legacy leads without one keep working during backfill.
 * Only this boundary merges employer data into the old API response shape.
 */
const fields: Record<string, string> = {
  title: 'title', location: 'location', descriptionText: 'descriptionText', postedAt: 'postedAt',
  url: 'url', remote: 'workMode', companyName: 'company', ats: 'company',
};

export function catalogWhere(where: any): any {
  if (!where || typeof where !== 'object') return where;
  const clauses: any[] = [];
  const direct: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(where)) {
    if (['AND', 'OR', 'NOT'].includes(key)) {
      direct[key] = Array.isArray(value) ? value.map(catalogWhere) : catalogWhere(value);
    } else if (fields[key]) {
      const filter = key === 'remote'
        ? { workMode: value === true ? 'remote' : { not: 'remote' } }
        : key === 'companyName' || key === 'ats'
          ? { company: { is: { [key === 'ats' ? 'source' : 'name']: value } } }
          : { [key]: value };
      clauses.push({ OR: [{ posting: { is: filter } }, { ...(key === 'url' ? {} : { postingId: null }), [key]: value }] });
    } else direct[key] = value;
  }
  return clauses.length ? { AND: [direct, ...clauses] } : direct;
}

export const catalogLeadView = {
  name: 'catalog-lead-view',
  query: {
    jobLead: {
      async $allOperations({ operation, args, query }: any) {
        // Unique lookups retain their unique selector at the top level.
        if (args.where && !operation.startsWith('findUnique') && !['update', 'delete', 'upsert'].includes(operation)) args.where = catalogWhere(args.where);
        const readable = ['findMany', 'findFirst', 'findUnique', 'findFirstOrThrow', 'findUniqueOrThrow', 'update'].includes(operation);
        const selected = args.select;
        const wantsPosting = Boolean(selected?.posting || args.include?.posting);
        const hydrate = readable && (!selected || Object.keys(fields).some(key => selected[key]));
        if (hydrate) {
          if (selected && !wantsPosting) {
            const postingSelect: Record<string, unknown> = {};
            const companySelect: Record<string, boolean> = {};
            for (const key of Object.keys(fields)) {
              if (!selected[key]) continue;
              if (key === 'companyName') companySelect.name = true;
              else if (key === 'ats') companySelect.source = true;
              else postingSelect[fields[key]!] = true;
            }
            if (Object.keys(companySelect).length) postingSelect.company = { select: companySelect };
            args.select = { ...selected, posting: { select: postingSelect } };
          } else if (selected) args.select = { ...selected, posting: { include: { company: true } } };
          else args.include = { ...args.include, posting: { include: { company: true } } };
        }
        const result = await query(args);
        if (!hydrate) return result;
        const merge = (row: any) => {
          if (!row) return row;
          const p = row.posting;
          if (p) {
            const shared = { title: p.title, url: p.url, location: p.location, descriptionText: p.descriptionText, postedAt: p.postedAt, remote: p.workMode === 'remote', companyName: p.company?.name, ats: p.company?.source };
            for (const [key, value] of Object.entries(shared)) if (!selected || selected[key]) row[key] = value;
          }
          if (!wantsPosting) delete row.posting;
          return row;
        };
        return Array.isArray(result) ? result.map(merge) : merge(result);
      },
    },
  },
};
