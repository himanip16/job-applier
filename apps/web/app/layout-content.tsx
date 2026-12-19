'use client';

import type { ReactNode } from 'react';
import { useEffect } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Nav } from '../components/Nav';
import { AuthGate } from '../components/AuthGate';
import { AccountMenu } from '../components/AccountMenu';
import { ErrorProvider, useError } from '../contexts/ErrorContext';
import { RateLimitModal } from '../components/RateLimitModal';
import { setRateLimitModalHandler } from '../lib/api';
import { ToastProvider } from '../components/Toast';
import { AuthProvider } from '../lib/auth';

// Browser tabs all read "Job Applier" without this; name each page instead.
const PAGE_TITLES: Record<string, string> = {
  discover: 'Find work',
  watchlist: 'Watchlist',
  runs: 'Applications',
  applications: 'Application',
  tracker: 'Interviews',
  resume: 'Tools',
  answers: 'Answer Library',
  retro: 'Insights',
  profile: 'Profile & Settings',
  questions: 'Questions',
  settings: 'Keys and settings',
  signin: 'Sign in',
  jobs: 'Job',
};

function pageTitle(pathname: string): string {
  const segment = pathname.split('/')[1] ?? '';
  const key = segment.replace(/-redesign$/, '');
  const label = PAGE_TITLES[key];
  return label ? `${label} · Job Applier` : 'Job Applier';
}

function ClientLayout({ children }: { children: ReactNode }) {
  const { rateLimitError, showRateLimitModal, hideRateLimitModal } = useError();
  const pathname = usePathname() ?? '';

  useEffect(() => {
    setRateLimitModalHandler(showRateLimitModal);
  }, [showRateLimitModal]);

  useEffect(() => {
    document.title = pageTitle(pathname);
  }, [pathname]);

  return (
    <>
      <header className="top">
        <div className="inner">
          <Link href="/discover" className="brand">
            <span className="brand-mark" aria-hidden="true">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                <path d="M13 3 5 13.5h6L11 21l8-10.5h-6z" />
              </svg>
            </span>
            Job Applier
          </Link>
          <Nav />
          {pathname !== '/answers' && <AccountMenu />}
        </div>
      </header>
      <AuthGate>
        <div className="wrap">{children}</div>
      </AuthGate>
      <RateLimitModal
        isOpen={rateLimitError !== null}
        onClose={hideRateLimitModal}
        provider={rateLimitError?.provider ?? null}
      />
    </>
  );
}

export function LayoutContent({ children }: { children: ReactNode }) {
  return (
    <ErrorProvider>
      <ToastProvider>
        <AuthProvider>
          <ClientLayout>{children}</ClientLayout>
        </AuthProvider>
      </ToastProvider>
    </ErrorProvider>
  );
}
