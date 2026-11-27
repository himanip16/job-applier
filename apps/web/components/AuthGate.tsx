'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { api, ApiError } from '../lib/api';

/**
 * Nothing renders until we know who is asking.
 *
 * The server is the real guard - every /api path refuses a stranger - so this
 * is not the security boundary. It exists so a signed-out visitor sees a sign-in
 * page instead of a full dashboard whose every panel has failed with 401.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [state, setState] = useState<'checking' | 'allowed' | 'redirecting'>('checking');
  const [checkedPath, setCheckedPath] = useState<string | null>(null);

  const isSignin = pathname === '/signin' || pathname?.startsWith('/signin/');

  useEffect(() => {
    if (!pathname) return;

    if (isSignin) {
      setState('allowed');
      setCheckedPath(pathname);
      return;
    }

    let live = true;
    api<{ user: { email: string } | null }>('/api/auth/me')
      .then((d) => {
        if (!live) return;
        if (d.user) {
          setState('allowed');
          setCheckedPath(pathname);
          return;
        }
        setState('redirecting');
        const here = window.location.pathname + window.location.search;
        window.location.href = `/signin?next=${encodeURIComponent(here)}`;
      })
      .catch((err) => {
        if (!live) return;

        // 401 means the user is signed out - redirect to sign-in
        if (err instanceof ApiError && err.status === 401) {
          setState('redirecting');
          const here = window.location.pathname + window.location.search;
          window.location.href = `/signin?next=${encodeURIComponent(here)}`;
          return;
        }

        // Network errors or 5xx: let the page render its own error state
        // The API is unreachable, which is a different problem from being
        // signed out. Let the page render and report its own error rather
        // than bounce to a sign-in form that also cannot reach the server.
        setState('allowed');
        setCheckedPath(pathname);
      });
    return () => {
      live = false;
    };
  }, [pathname, isSignin]);

  if (state !== 'allowed' || checkedPath !== pathname) return null;
  return <>{children}</>;
}
