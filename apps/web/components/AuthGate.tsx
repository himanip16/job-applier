'use client';

import { useEffect, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { useAuth } from '../lib/auth';
import { Loading } from './Loading';

/** The API enforces authorization; this gate avoids a signed-out dashboard. */
export function AuthGate({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const auth = useAuth();
  const isPublic = pathname === '/signin' || pathname?.startsWith('/signin/') ||
    pathname === '/reset-request' || pathname === '/reset-complete';

  useEffect(() => {
    if (isPublic || auth.loading || auth.authenticated || auth.error) return;
    const here = window.location.pathname + window.location.search;
    window.location.href = `/signin?next=${encodeURIComponent(here)}`;
  }, [pathname, isPublic, auth.loading, auth.authenticated, auth.error]);

  if (isPublic) return <>{children}</>;
  if (auth.loading) return <Loading />;
  // Let pages report network/server errors instead of treating them as logout.
  if (!auth.authenticated && !auth.error) return null;
  return <>{children}</>;
}
