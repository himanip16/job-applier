'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useOverview } from '../lib/overview';
import { useAuth } from '../lib/auth';
import s from './nav.module.css';

type BadgeKey = 'runs';

type NavItem = {
  href: string;
  label: string;
  hint: string;
  icon: ReactNode;
  badgeKey?: BadgeKey;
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
  { href: '/runs', label: 'Applications', hint: 'Applications being filled in, live', badgeKey: 'runs',
    icon: <Icon><path d="M13 3 5 13.5h6L11 21l8-10.5h-6z" /></Icon> },
  { href: '/outreach', label: 'Networking', hint: 'LinkedIn messages, requests and follow-ups',
    icon: <Icon><path d="M16 8a6 6 0 0 1 6 6v7h-4v-7a2 2 0 0 0-2-2 2 2 0 0 0-2 2v7h-4v-7a6 6 0 0 1 6-6z" /><rect width="4" height="12" x="2" y="9" /><circle cx="4" cy="4" r="2" /></Icon> },
  { href: '/tracker', label: 'Interviews', hint: 'Outcomes, rounds and questions asked',
    icon: <Icon><path d="m4 6 2 2 4-4" /><path d="M4 14l2 2 4-4" /><path d="M12 6h8M12 16h8" /></Icon> },
];

const TOOLS_ITEMS: NavItem[] = [
  { href: '/resume', label: 'Resume Studio', hint: 'Tailor your CV for one job, ATS-safe',
    icon: <Icon><path d="M8 3h6l4 4v13a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z" /><path d="M14 3v4h4" /><path d="M9 13h6M9 17h6" /></Icon> },
  { href: '/answers', label: 'Answer Library', hint: 'Every answer we saved for you',
    icon: <Icon><path d="M21 15a2 2 0 0 1-2 2H8l-5 4V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></Icon> },
  { href: '/retro', label: 'Insights', hint: 'Repeated questions and repeated mistakes',
    icon: <Icon><path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v5h5" /><path d="M12 8v4l3 2" /></Icon> },
  { href: '/profile', label: 'Profile & Settings', hint: 'You, your resume and your standing answers',
    icon: <Icon><circle cx="12" cy="8" r="4" /><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7" /></Icon> },
];

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function Nav() {
  const pathname = usePathname() ?? '';
  const auth = useAuth();
  // Same shared poller as before. Only runs when signed in with a profile.
  const { data } = useOverview(auth.authenticated && !!auth.profile);

  const badges: Record<BadgeKey, number> = {
    // The Applications badge counts runs needing attention - a real alert,
    // unlike the Discover count, which the For you tab already shows.
    runs: data?.needsYou?.total ?? 0,
  };
  const badgeText: Record<BadgeKey, (n: number) => string> = {
    runs: (n) => `${plural(n, 'application needs', 'applications need')} your attention`,
  };

  // Every link bounces to sign-in when signed out, so show nothing there.
  if (pathname.startsWith('/signin')) return null;

  // "/answers" must not match "/answers-old", so compare whole segments.
  const isActive = (href: string) => pathname === href || pathname.startsWith(`${href}/`);

  const renderItem = (item: NavItem, role?: 'menuitem') => {
    const active = isActive(item.href);
    const count = item.badgeKey ? badges[item.badgeKey] : 0;
    return (
      <li key={item.href} role={role ? 'none' : undefined}>
        <Link
          href={item.href}
          title={item.hint}
          role={role}
          aria-current={active ? 'page' : undefined}
          className={`${s.link} ${active ? s.active : ''}`}
        >
          {item.icon}
          <span className={s.label}>{item.label}</span>
          {count > 0 && item.badgeKey && (
            <span className={s.badge}>
              <span aria-hidden>{count > 99 ? '99+' : count}</span>
              <span className={s.srOnly}>{badgeText[item.badgeKey](count)}</span>
            </span>
          )}
        </Link>
      </li>
    );
  };

  const toolsActive = TOOLS_ITEMS.some((item) => isActive(item.href));

  return (
    <>
      <nav className={s.nav} aria-label="Main">
        <ul className={s.group}>{MAIN_ITEMS.map((item) => renderItem(item))}</ul>
      </nav>
      <ToolsMenu active={toolsActive} items={TOOLS_ITEMS} renderItem={(item) => renderItem(item, 'menuitem')} />
    </>
  );
}

function ToolsMenu({
  active,
  items,
  renderItem,
}: {
  active: boolean;
  items: NavItem[];
  renderItem: (item: NavItem) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname() ?? '';
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => setOpen(false), [pathname]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className={s.tools} ref={box}>
      <button
        type="button"
        className={`${s.toolsButton} ${active ? s.active : ''}`}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <Icon>
          <rect x="3" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" />
        </Icon>
        Tools
        <Icon>
          <path d="m6 9 6 6 6-6" />
        </Icon>
      </button>
      {open && (
        <div className={s.toolsMenu} role="menu" aria-label="Tools">
          <ul className={s.toolsList}>{items.map(renderItem)}</ul>
        </div>
      )}
    </div>
  );
}
