'use client';

import { useEffect, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useAuth } from '../lib/auth';
import { Loading } from './Loading';

/** Routes reachable without a session. Add new public pages here. */
const PUBLIC_PATHS = ['/signin', '/reset-request', '/reset-complete'];

/** The API enforces authorization; this gate avoids a signed-out dashboard. */
export function AuthGate({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const auth = useAuth();
  const isPublic = PUBLIC_PATHS.some(
    (p) => pathname === p || pathname?.startsWith(`${p}/`),
  );

  useEffect(() => {
    if (isPublic || auth.status === 'loading' || auth.status === 'authenticated' || auth.status === 'error') return;
    const here = window.location.pathname + window.location.search;
    router.replace(`/signin?next=${encodeURIComponent(here)}`);
  }, [pathname, isPublic, auth.status, router]);

  if (isPublic) return <>{children}</>;
  // 'error' means the auth check itself failed (network, 5xx): let the page
  // report it rather than treating it as a logout. 'unauthenticated' is
  // heading to sign-in, so hold a spinner instead of a blank screen.
  if (auth.status !== 'authenticated' && auth.status !== 'error') return <Loading />;
  return <>{children}</>;
}
