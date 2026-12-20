export type Provider = 'gemini' | 'anthropic' | 'subq';

export type KeyStatus = 'active' | 'quota_reached' | 'invalid' | 'not_tested';

export interface Setting {
  key: string;
  label: string;
  help: string;
  where: string;
  secret: boolean;
  origin: 'saved' | 'env' | 'unset';
  preview: string;
  /** Passwords only: length of the saved value, so it can be verified without revealing it. */
  valueLength?: number;
  set: boolean;
}

export interface Effect {
  modelReady: boolean;
  searchReady: boolean;
  provider: string;
  writing: string;
  judgement: string;
}

export interface NamedKey {
  id: string;
  name: string;
  preview: string;
  status?: 'active' | 'quota_reached' | 'invalid' | 'not_tested';
  lastUsed?: string;
}

export interface NamedKeySet {
  activeId?: string;
  keys: NamedKey[];
}

export interface SettingsResponse {
  /** Email job-site account walls are filled with, shown next to the saved password. */
  profileEmail: string;
  settings: Setting[];
  namedKeys: Record<Provider, NamedKeySet>;
  effect: Effect;
}

export interface KeyRow {
  id: string;
  provider: Provider;
  name: string;
  masked: string;
  fromEnv: boolean;
  status: KeyStatus;
  lastUsed?: string;
}

export interface SignInCopy {
  title: string;
  body: ReactNode;
  idLabel: string;
  /** Full placeholder for the ID input; labels alone can't say "email or phone number". */
  idPlaceholder: string;
  passwordLabel: string;
  saved: string;
  removeConfirm: string;
}
import type { ReactNode } from 'react';

