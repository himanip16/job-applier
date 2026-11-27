'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { api } from '../lib/api';

/**
 * Who you are signed in as, and the way out.
 *
 * Deliberately just an avatar until you click it. Spelled out in full, an
 * email address is a couple of hundred pixels of chrome that never changes
 * and that nobody reads twice - and it was taking those pixels from the nav,
 * which then had to wrap onto a second line. Identity is a thing you check
 * occasionally; navigation is a thing you use constantly, so navigation wins
 * the space and the address moves one click away.
 */
export function AccountMenu() {
  const pathname = usePathname();
  const [email, setEmail] = useState<string | null>(null);
  const [fullName, setFullName] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (pathname?.startsWith('/signin')) {
      setEmail(null);
      setFullName(null);
      return;
    }

    const abortController = new AbortController();

    api<{ user: { email: string } | null; profile: { fullName: string } | null }>(
      '/api/auth/me',
      { signal: abortController.signal }
    )
      .then((d) => {
        setEmail(d.user?.email ?? null);
        setFullName(d.profile?.fullName ?? null);
      })
      .catch(() => {
        setEmail(null);
        setFullName(null);
      });

    return () => {
      abortController.abort();
    };
  }, [pathname]);

  // Close on an outside click or Escape, the two things a person tries.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Focus management when menu opens
  useEffect(() => {
    if (open) {
      const firstItem = menuRef.current?.querySelector('a, button') as HTMLElement;
      firstItem?.focus();
    }
  }, [open]);

  // Keyboard navigation within menu
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!open) return;

    const items = Array.from(menuRef.current?.querySelectorAll('a, button') || []) as HTMLElement[];
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const nextIndex = (currentIndex + 1) % items.length;
      items[nextIndex]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prevIndex = (currentIndex - 1 + items.length) % items.length;
      items[prevIndex]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  if (!email) return null;

  // Generate avatar initials: use name initials if available, fall back to email initial
  const getAvatarInitials = () => {
    if (fullName) {
      const parts = fullName.trim().split(' ');
      if (parts.length >= 2) {
        const first = parts[0]?.[0];
        const last = parts[parts.length - 1]?.[0];
        if (first && last) {
          return (first + last).toUpperCase();
        }
      }
      return fullName[0]?.toUpperCase() || email[0]?.toUpperCase();
    }
    return email[0]?.toUpperCase();
  };

  const handleLogout = async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
      window.location.href = '/signin';
    } catch (err) {
      console.error('Logout failed:', err);
      // Even if logout fails, redirect to signin to clear client state
      window.location.href = '/signin';
    }
  };

  return (
    <div ref={box} className="account">
      <button
        ref={triggerRef}
        className="account-btn"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Open account menu"
        title={email}
      >
        <span className="account-avatar" aria-hidden="true">
          {getAvatarInitials()}
        </span>
        <span className="account-caret" aria-hidden="true" />
        <span className="sr-only">Account: {email}</span>
      </button>

      {open && (
        <div
          ref={menuRef}
          className="account-menu"
          role="menu"
          onKeyDown={handleKeyDown}
        >
          <div className="account-menu-head">
            <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>
              Signed in as
            </div>
            {fullName && (
              <div className="truncate" title={fullName} style={{ fontWeight: 600 }}>
                {fullName}
              </div>
            )}
            <div className="truncate" title={email}>
              {email}
            </div>
          </div>
          <a className="account-menu-item" href="/settings" role="menuitem">
            Settings
          </a>
          <button
            className="account-menu-item danger"
            role="menuitem"
            onClick={handleLogout}
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}
