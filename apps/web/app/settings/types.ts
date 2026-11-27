export type Provider = 'gemini' | 'anthropic';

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

