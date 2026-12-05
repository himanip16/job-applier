'use client';

import { createContext, createElement, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { api } from './api';

export interface AuthState {
  loading: boolean;
  authenticated: boolean;
  user: { id: string; email: string } | null;
  profile: { id: string; fullName: string } | null;
  hasAccounts: boolean;
  error: string | null;
}

/**
 * Shared authentication state hook.
 *
 * This provides a single source of truth for authentication status across
 * the application, allowing components to distinguish between:
 * - Loading auth state
 * - Authenticated with profile
 * - Authenticated without profile
 * - Not authenticated
 * - Auth API errors
 */
const AuthContext = createContext<AuthState | null>(null);
type AuthResponse = Pick<AuthState, 'user' | 'profile' | 'hasAccounts'>;

/** One check for the layout; navigation revalidates without hiding the page. */
export function AuthProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const inFlight = useRef<Promise<AuthResponse> | null>(null);
  const [state, setState] = useState<AuthState>({
    loading: true,
    authenticated: false,
    user: null,
    profile: null,
    hasAccounts: false,
    error: null,
  });

  useEffect(() => {
    let live = true;

    // Share a pending check across rapid navigation and Strict Mode replay.
    // Provider scope also keeps state separate between server renders.
    inFlight.current ??= api<AuthResponse>('/api/auth/me').finally(() => {
      inFlight.current = null;
    });
    inFlight.current
      .then((d) => {
        if (!live) return;
        setState({
          loading: false,
          authenticated: !!d.user,
          user: d.user,
          profile: d.profile ?? null,
          hasAccounts: d.hasAccounts,
          error: null,
        });
      })
      .catch((err) => {
        if (!live) return;
        setState({
          loading: false,
          authenticated: false,
          user: null,
          profile: null,
          hasAccounts: false,
          error: err.message || 'Failed to check authentication',
        });
      });

    return () => {
      live = false;
    };
  }, [pathname]);

  return createElement(AuthContext.Provider, { value: state }, children);
}

export function useAuth(): AuthState {
  const state = useContext(AuthContext);
  if (!state) throw new Error('useAuth must be used within AuthProvider');
  return state;
}
