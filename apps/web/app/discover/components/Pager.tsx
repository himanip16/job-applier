'use client';

const PAGE_SIZES = [10, 25, 50, 100];

/**
 * 1 … c-1 c c+1 … last, collapsing the middle once the run would be long.
 * First and last are dropped on purpose: the numbered ends already reach
 * them in one click, so « and » would only add width.
 */
function pageList(page: number, pages: number): (number | '…')[] {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const out: (number | '…')[] = [1];
  const lo = Math.max(2, page - 1);
  const hi = Math.min(pages - 1, page + 1);
  if (lo > 2) out.push('…');
  for (let p = lo; p <= hi; p++) out.push(p);
  if (hi < pages - 1) out.push('…');
  out.push(pages);
  return out;
}

export function Pager({
  page,
  pages,
  total,
  limit,
  shown,
  onPage,
  onLimit,
}: {
  page: number;
  pages: number;
  total: number;
  limit: number;
  /** Rows actually on this page; lets client-paged callers report an exact range. */
  shown?: number;
  onPage: (p: number) => void;
  /** Omit to hide the per-page picker (fixed page size). */
  onLimit?: (n: number) => void;
}) {
  if (total === 0) return null;
  const from = (page - 1) * limit + 1;
  const to = shown !== undefined ? from + shown - 1 : Math.min(page * limit, total);

  // Paging down a long list otherwise leaves the viewport at the bottom,
  // staring at the pager instead of the first card of the new page.
  const go = (p: number) => {
    onPage(p);
    document.querySelector('.discover-results')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <nav className="pager" aria-label="Pagination">
      <p className="pager-status">
        Showing <strong>{from}–{to}</strong> of {total}
      </p>

      <div className="pager-nav">
        <button type="button" className="pager-btn" disabled={page <= 1} onClick={() => go(page - 1)} aria-label="Previous page">
          ‹
        </button>
        {pageList(page, pages).map((p, i) =>
          p === '…' ? (
            <span key={`gap${i}`} className="pager-gap" aria-hidden>…</span>
          ) : (
            <button
              key={p}
              type="button"
              className={`pager-btn${p === page ? ' current' : ''}`}
              aria-current={p === page ? 'page' : undefined}
              aria-label={`Page ${p}`}
              onClick={() => go(p)}
            >
              {p}
            </button>
          ),
        )}
        <button type="button" className="pager-btn" disabled={page >= pages} onClick={() => go(page + 1)} aria-label="Next page">
          ›
        </button>
      </div>

      {onLimit && (
        <label className="pager-size">
          Per page
          <select value={limit} onChange={(e) => onLimit(Number(e.target.value))} aria-label="Jobs per page">
            {PAGE_SIZES.map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </label>
      )}
    </nav>
  );
}
