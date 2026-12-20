'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useOverview } from '../lib/overview';
import { useAuth } from '../lib/auth';
import s from './nav.module.css';

type NavItem = {
  href: string;
  label: string;
  hint: string;
  badge?: number;
};

const MAIN_ITEMS: NavItem[] = [
  { href: '/discover', label: 'Discover', hint: 'Find openings that match you, then sort them' },
  { href: '/watchlist', label: 'Watchlist', hint: 'Companies we keep checking for new jobs' },
  { href: '/runs', label: 'Auto-apply', hint: 'Applications being filled in, live' },
  { href: '/questions', label: 'Questions', hint: 'Questions still needing your answer' },
  { href: '/tracker', label: 'Interviews', hint: 'Outcomes, rounds and questions asked' },
  { href: '/answers', label: 'Answers', hint: 'Saved answers reused on future applications' },
  { href: '/resume', label: 'Tools', hint: 'Resume Studio' },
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
