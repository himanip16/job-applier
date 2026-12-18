'use client';

import { useEffect } from 'react';
import { describeError } from '../lib/errors';

/**
 * The screen a crash in any page lands on.
 *
 * Without this, a render error shows Next's default overlay - a stack trace
 * in development and a bare "Application error" in production. Keep the same
 * shape as every other failure in the app: what happened, what it means, the
 * technical text behind Details, and a way forward.
 */
export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[app] unhandled error', error);
  }, [error]);

  const described = describeError(error);
  const raw = [described.raw, error.digest ? `Digest: ${error.digest}` : '']
    .filter(Boolean)
    .join('\n');

  return (
    <div style={{ display: 'grid', placeItems: 'center', minHeight: '70vh', padding: '2rem 1rem' }}>
      <div className="panel" role="alert" style={{ width: 'min(32rem, 100%)', margin: 0 }}>
        <h2 style={{ marginTop: 0 }}>{described.title}</h2>
        <p className="muted" style={{ marginTop: '.25rem' }}>
          {described.detail}
        </p>
        {raw && (
          <details style={{ marginTop: '.75rem' }}>
            <summary className="small muted" style={{ cursor: 'pointer' }}>
              Details
            </summary>
            <code
              className="small muted"
              style={{ display: 'block', marginTop: '.4rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
            >
              {raw}
            </code>
          </details>
        )}
        <div className="row" style={{ gap: '.5rem', marginTop: '1rem' }}>
          <button type="button" className="primary" onClick={reset}>
            Try again
          </button>
          <a href="/">
            <button type="button" className="ghost">
              Go to the start page
            </button>
          </a>
        </div>
      </div>
    </div>
  );
}
