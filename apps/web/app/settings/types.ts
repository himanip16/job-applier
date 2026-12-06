export type Provider = 'gemini' | 'anthropic';

export type KeyStatus = 'active' | 'quota_reached' | 'invalid' | 'not_tested';

export interface Setting {
  key: string;
  label: string;
  help: string;
  where: string;
  secret: boolean;
  origin: 'saved' | 'env' | 'unset';
  preview: string;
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
  preview?: string;
  value?: string;
  status?: 'active' | 'quota_reached' | 'invalid' | 'not_tested';
  lastUsed?: string;
}

export interface NamedKeySet {
  activeId?: string;
  keys: NamedKey[];
}

export interface SettingsResponse {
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
  passwordLabel: string;
  saved: string;
  removeConfirm: string;
}
import type { ReactNode } from 'react';

