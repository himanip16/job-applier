import type { KeyRow, Setting, SettingsResponse } from './types';

type ProviderConfig = {
  name: string;
  envVar: string;
  keyUrl: string;
  domain: string;
  prefixes: RegExp[];
};

export const PROVIDERS = {
  gemini: {
    name: 'Gemini',
    envVar: 'GEMINI_API_KEY',
    keyUrl: 'https://aistudio.google.com/apikey',
    domain: 'aistudio.google.com',
    prefixes: [/^AIza/, /^AQ\./],
  },
  anthropic: {
    name: 'Anthropic',
    envVar: 'ANTHROPIC_API_KEY',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    domain: 'console.anthropic.com',
    prefixes: [/^sk-ant-/],
  },
  subq: {
    name: 'SubQ',
    envVar: 'SUBQ_API_KEY',
    keyUrl: 'https://console.subq.ai/api-keys',
    domain: 'console.subq.ai',
    // SubQ does not document a key prefix, so it cannot be auto-detected;
    // pick SubQ from the provider list instead.
    prefixes: [],
  },
} as const satisfies Record<string, ProviderConfig>;

export type Provider = keyof typeof PROVIDERS;
export const PROVIDER_IDS = Object.keys(PROVIDERS) as Provider[];

// Object.hasOwn, not `in`: 'toString' in obj is true because of the prototype
export const isProvider = (v: unknown): v is Provider =>
  typeof v === 'string' && Object.hasOwn(PROVIDERS, v);

export function detectProvider(value: string): Provider | null {
  const v = value.trim();
  return PROVIDER_IDS.find((id) => PROVIDERS[id].prefixes.some((re) => re.test(v))) ?? null;
}

export function keyRows(data: SettingsResponse, byKey: Map<string, Setting>): KeyRow[] {
  const rows: KeyRow[] = [];
  for (const provider of PROVIDER_IDS) {
    const saved = data.namedKeys[provider]?.keys ?? [];
    for (const key of saved) {
      rows.push({
        id: key.id,
        provider,
        name: key.name,
        masked: key.preview,
        fromEnv: false,
        status: key.status ?? 'not_tested',
        lastUsed: key.lastUsed,
      });
    }
    // Always show env row if it exists, even when saved keys are present
    const env = byKey.get(PROVIDERS[provider].envVar);
    if (env?.origin === 'env') {
      rows.push({ id: `env:${provider}`, provider, name: `${PROVIDERS[provider].name} key`, masked: env.preview, fromEnv: true, status: 'not_tested' });
    }
  }
  return rows;
}

export function activeKeyRow(data: SettingsResponse, rows: KeyRow[]): KeyRow | undefined {
  const { provider } = data.effect;
  if (!isProvider(provider)) return undefined;
  const activeId = data.namedKeys[provider]?.activeId;
  return rows.find((row) => row.provider === provider && row.id === activeId);
}
