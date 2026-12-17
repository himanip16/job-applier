'use client';

import { type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useOverview } from '../lib/overview';
import { useAuth } from '../lib/auth';
import s from './nav.module.css';

type NavItem = {
  href: string;
  label: string;
  hint: string;
  icon: ReactNode;
  badge?: number;
};

// One shared icon wrapper, so each item only lists its paths.
const Icon = ({ children }: { children: ReactNode }) => (
  <svg className={s.icon} width="18" height="18" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {children}
  </svg>
);

const MAIN_ITEMS: NavItem[] = [
  { href: '/discover', label: 'Discover', hint: 'Find openings that match you, then sort them',
    icon: <Icon><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></Icon> },
  { href: '/watchlist', label: 'Watchlist', hint: 'Companies we keep checking for new jobs',
    icon: <Icon><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" /></Icon> },
  { href: '/runs', label: 'Auto-apply', hint: 'Applications being filled in, live',
    icon: <Icon><path d="M13 3 5 13.5h6L11 21l8-10.5h-6z" /></Icon> },
  { href: '/tracker', label: 'Interviews', hint: 'Outcomes, rounds and questions asked',
    icon: <Icon><path d="m4 6 2 2 4-4" /><path d="M4 14l2 2 4-4" /><path d="M12 6h8M12 16h8" /></Icon> },
  { href: '/answers', label: 'Answers', hint: 'Your saved answers to common questions',
    icon: <Icon><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></Icon> },
  { href: '/resume', label: 'Tools', hint: 'Resume Studio',
    icon: <Icon><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></Icon> },
];

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function Nav() {
  const pathname = usePathname() ?? '';
  const auth = useAuth();
  // Shared poller. Only runs when signed in with a profile.
  const { data } = useOverview(auth.authenticated && !!auth.profile);

  // Show the nav only when signed in; every link bounces to sign-in otherwise.
  if (!auth.authenticated) return null;

  // "/answers" must not match "/answers-old", so compare whole segments.
  const isActive = (href: string) => pathname === href || pathname.startsWith(`${href}/`);

  // Add dynamic badges to items that need them.
  const itemsWithBadges: NavItem[] = MAIN_ITEMS.map((item) => {
    if (item.href === '/runs') {
      return { ...item, badge: data?.needsYou.total ?? 0 };
    }
    return item;
  });

  const renderItem = (item: NavItem) => {
    const active = isActive(item.href);
    const count = item.badge ?? 0;
    return (
      <li key={item.href}>
        <Link
          href={item.href}
          title={item.hint}
          aria-current={active ? 'page' : undefined}
          className={`${s.link} ${active ? s.active : ''}`}
        >
          {item.icon}
          <span className={s.label}>{item.label}</span>
          {count > 0 && (
            <span className={s.badge}>
              <span aria-hidden>{count > 99 ? '99+' : count}</span>
              <span className={s.srOnly}>{plural(count, 'application', 'applications')} waiting</span>
            </span>
          )}
        </Link>
      </li>
    );
  };

  return (
    <nav className={s.nav} aria-label="Main">
      <ul className={s.group}>{itemsWithBadges.map((item) => renderItem(item))}</ul>
    </nav>
  );
}
