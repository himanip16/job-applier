import type { KeyRow, Provider, Setting, SettingsResponse } from './types';

export const PROVIDER_NAME: Record<Provider, string> = { gemini: 'Gemini', anthropic: 'Anthropic' };
const ENV_KEY: Record<Provider, string> = { gemini: 'GEMINI_API_KEY', anthropic: 'ANTHROPIC_API_KEY' };

export const maskSecret = (value: string) =>
  value.length <= 8 ? '••••' : `${value.slice(0, 4)}••••${value.slice(-4)}`;

/** Both supported providers use distinctive key prefixes. */
export function detectProvider(value: string): Provider | null {
  const trimmed = value.trim();
  if (/^sk-ant-/.test(trimmed)) return 'anthropic';
  if (/^(AIza|AQ\.)/.test(trimmed)) return 'gemini';
  return null;
}

export function keyRows(data: SettingsResponse, byKey: Map<string, Setting>): KeyRow[] {
  const rows: KeyRow[] = [];
  for (const provider of ['gemini', 'anthropic'] as Provider[]) {
    const saved = data.namedKeys[provider]?.keys ?? [];
    for (const key of saved) {
      rows.push({
        id: key.id,
        provider,
        name: key.name,
        masked: key.preview ?? (key.value ? maskSecret(key.value) : '••••'),
        fromEnv: false,
        status: key.status ?? 'not_tested',
        lastUsed: key.lastUsed,
      });
    }
    const env = byKey.get(ENV_KEY[provider]);
    if (!saved.length && env?.origin === 'env') {
      rows.push({ id: `env:${provider}`, provider, name: `${PROVIDER_NAME[provider]} key`, masked: env.preview, fromEnv: true, status: 'active' });
    }
  }
  return rows;
}

export function activeKeyRow(data: SettingsResponse, rows: KeyRow[]): KeyRow | undefined {
  if (!data.effect.modelReady) return undefined;
  const provider = data.effect.provider as Provider;
  const activeId = data.namedKeys[provider]?.activeId;
  return rows.find((row) => row.provider === provider && row.id === activeId) ?? rows.find((row) => row.provider === provider);
}
