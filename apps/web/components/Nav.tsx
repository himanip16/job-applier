'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useOverview } from '../lib/overview';
import { useAuth } from '../lib/auth';

/**
 * Navigation that explains itself.
 *
 * A bare list of seven words tells a first-time user nothing about what this
 * app can do, so each item carries an icon, a one-line description on hover,
 * and a live count when something there needs attention. The counts are the
 * important half: a badge on "Applications" is how you find out a job application is
 * sitting waiting for an answer.
 */
type NavItem = {
  href: string;
  label: string;
  hint: string;
  icon: ReactNode;
  badgeKey?: 'runs' | 'discover';
};

const MAIN_ITEMS: NavItem[] = [
  {
    href: '/digest', label: 'Daily Matches', hint: 'New matches with verified application links',
    icon: <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>,
  },
  {
    href: '/',
    label: 'Home',
    hint: 'Your next actions and progress overview',
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 10.5 12 3l9 7.5" />
        <path d="M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5" />
      </svg>
    ),
  },
  {
    href: '/discover',
    label: 'Discover Jobs',
    hint: 'Search for openings that match you, then triage them',
    badgeKey: 'discover',
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="11" cy="11" r="7" />
        <path d="m21 21-4.3-4.3" />
      </svg>
    ),
  },
  {
    href: '/watchlist',
    label: 'Company Watchlist',
    hint: 'The companies it keeps checking for new jobs',
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
    ),
  },
  {
    href: '/runs',
    label: 'Applications',
    hint: 'Applications being filled in, live',
    badgeKey: 'runs',
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M13 3 5 13.5h6L11 21l8-10.5h-6z" />
      </svg>
    ),
  },
  {
    href: '/outreach',
    label: 'Networking',
    hint: 'LinkedIn messages, connection requests, and follow-ups',
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M16 8a6 6 0 0 1 6 6v7h-4v-7a2 2 0 0 0-2-2 2 2 0 0 0-2 2v7h-4v-7a6 6 0 0 1 6-6z" />
        <rect width="4" height="12" x="2" y="9" />
        <circle cx="4" cy="4" r="2" />
      </svg>
    ),
  },
  {
    href: '/tracker',
    label: 'Interview Tracker',
    hint: 'Outcomes, interview rounds, questions asked',
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="m4 6 2 2 4-4" /><path d="M4 14l2 2 4-4" />
        <path d="M12 6h8M12 16h8" />
      </svg>
    ),
  },
];

const TOOLS_ITEMS: NavItem[] = [
  {
    href: '/resume',
    label: 'Resume Studio',
    hint: 'Tailor your CV for one job, ATS-safe',
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M8 3h6l4 4v13a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" />
        <path d="M14 3v4h4" />
        <path d="M9 13h6M9 17h6" />
      </svg>
    ),
  },
  {
    href: '/answers',
    label: 'Answer Library',
    hint: 'Everything it has learned to answer for you',
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M21 15a2 2 0 0 1-2 2H8l-5 4V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      </svg>
    ),
  },
  {
    href: '/retro',
    label: 'Insights',
    hint: 'Recurring questions and recurring mistakes',
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" /><path d="M12 8v4l3 2" />
      </svg>
    ),
  },
  {
    href: '/profile',
    label: 'Profile & Settings',
    hint: 'You, your resume, your standing answers',
    icon: (
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="8" r="4" /><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7" />
      </svg>
    ),
  },
];

export function Nav() {
  const pathname = usePathname();
  const auth = useAuth();
  // Shares one poller with whatever else on the page wants these numbers,
  // rather than running a second interval against the same endpoint.
  // Only fetch overview if authenticated and has a profile.
  const { data } = useOverview(auth.authenticated && !!auth.profile);
  // Only questions earn a badge; walls and set-asides wait on the Applications page.
  const badges = { runs: data?.needsYou.needsInput ?? 0, discover: data?.counts.leadsNew ?? 0 };

  // Nothing here works signed out - every link bounces straight back to
  // sign-in via AuthGate - so showing it there is just a wall of dead links
  // above the form.
  if (pathname?.startsWith('/signin')) return null;

  const isActive = (href: string) => {
    if (href === '/') {
      return pathname === '/';
    }
    return pathname?.startsWith(href);
  };

  const renderBadge = (item: NavItem) => {
    if (!item.badgeKey) return null;
    const count = badges[item.badgeKey];
    if (count === 0) return null;

    const label = item.badgeKey === 'runs' ? `${count} need your input` : `${count} new`;
    return (
      <span className="nav-badge" title={label}>
        {count}
      </span>
    );
  };

  const renderNavItem = (item: NavItem) => {
    const active = isActive(item.href);
    return (
      <Link
        key={item.href}
        href={item.href}
        title={item.hint}
        aria-current={active ? 'page' : undefined}
        className={active ? 'active' : undefined}
      >
        {item.icon}
        {item.label}
        {renderBadge(item)}
      </Link>
    );
  };

  return (
    <nav>
      <div className="nav-section">
        <div className="nav-section-label">MAIN</div>
        {MAIN_ITEMS.map(renderNavItem)}
      </div>
      <div className="nav-section">
        <div className="nav-section-label">TOOLS</div>
        {TOOLS_ITEMS.map(renderNavItem)}
      </div>
    </nav>
  );
}
