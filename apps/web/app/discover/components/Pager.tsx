'use client';

const PAGE_SIZES = [10, 25, 50, 100];

export function Pager({
  page,
  pages,
  total,
  limit,
  onPage,
  onLimit,
}: {
  page: number;
  pages: number;
  total: number;
  limit: number;
  onPage: (p: number) => void;
  onLimit: (n: number) => void;
}) {
  if (total === 0) return null;
  // First/last only earn their space once the middle controls cannot reach
  // the ends in a few clicks.
  const showEnds = pages > 20;
  return (
    <div className="pager">
      {pages > 1 && (
        <div className="pager-nav">
          {showEnds && (
            <button type="button" disabled={page <= 1} onClick={() => onPage(1)} aria-label="First page">
              «
            </button>
          )}
          <button type="button" disabled={page <= 1} onClick={() => onPage(page - 1)} aria-label="Previous page">
            ‹
          </button>
          <span className="pager-pos">
            {page} / {pages}
          </span>
          <button type="button" disabled={page >= pages} onClick={() => onPage(page + 1)} aria-label="Next page">
            ›
          </button>
          {showEnds && (
            <button type="button" disabled={page >= pages} onClick={() => onPage(pages)} aria-label="Last page">
              »
            </button>
          )}
        </div>
      )}
      <label className="pager-size">
        Per page
        <select value={limit} onChange={(e) => onLimit(Number(e.target.value))} aria-label="Jobs per page">
          {PAGE_SIZES.map((n) => (
            <option key={n} value={n}>{n}</option>
          ))}
        </select>
      </label>
    </div>
  );
}
