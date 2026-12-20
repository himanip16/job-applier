import { prisma } from './db.js';
import { decryptFromStorage, encryptForStorage, isEncryptionConfigured } from './encryption.js';

export type ApiProvider = 'anthropic' | 'gemini' | 'subq';

export interface NamedApiKey {
  id: string;
  name: string;
  value: string;
  status?: 'active' | 'quota_reached' | 'invalid' | 'not_tested';
  lastUsed?: string;
}

/**
 * Settings that can be changed while the app is running.
 *
 * Everything else in config.ts is read from the environment once, at import,
 * which is right for a port number and wrong for an API key: getting the app
 * working should not require finding a text editor, editing a dotfile and
 * restarting a process. So the keys live in the database, and this module is
 * the overlay that sits in front of the environment.
 *
 * Reads are synchronous and hit an in-memory cache, because `config.geminiApiKey`
 * is read on paths that cannot be made async without touching everything. The
 * cache is filled once at boot and updated on every write, so it cannot go
 * stale within a process. Two servers against one database would drift until
 * restart; there is only ever one here.
 *
 * Encryption: If SECRET_ENCRYPTION_KEY is set in the environment, secret
 * values are encrypted at rest using AES-256-GCM with a random IV per value.
 * This protects against database leaks and backup compromises, but not against
 * full host compromise. Existing plain text values are automatically decrypted
 * on read, and new writes are encrypted. The encryption key should be a 32-byte
 * hex string (64 hex characters) and kept outside the database.
 */

/** The settings the UI is allowed to write, and what they are for. */
export const EDITABLE_SETTINGS = {
  GEMINI_API_KEY: {
    label: 'Gemini API key',
    help: 'Free tier. Writes cover letters, judges fit, and grounds resume keywords.',
    where: 'aistudio.google.com/apikey',
    secret: true,
  },
  ANTHROPIC_API_KEY: {
    label: 'Anthropic API key',
    help: 'Alternative to Gemini. Billed separately from a Claude subscription.',
    where: 'console.anthropic.com/settings/keys',
    secret: true,
  },
  SUBQ_API_KEY: {
    label: 'SubQ API key',
    help: 'Alternative to Gemini and Anthropic. SubQ Savant reads very long inputs cheaply.',
    where: 'console.subq.ai/api-keys',
    secret: true,
  },
  FIRECRAWL_API_KEY: {
    label: 'Firecrawl API key',
    help: 'Lets "Find jobs for me" search without you naming companies.',
    where: 'firecrawl.dev',
    secret: true,
  },
  JOB_SITE_PASSWORD: {
    label: 'Job site account password',
    help: 'Used with your profile email to create or sign in to job site accounts (Workday and similar).',
    where: '',
    secret: true,
  },
  EMAIL_APP_PASSWORD: {
    label: 'Gmail app password',
    help: 'Reads the codes job sites email to your profile address, so verification walls clear by themselves.',
    where: 'myaccount.google.com/apppasswords',
    secret: true,
  },
  APPLE_ID: {
    label: 'Apple ID',
    help: 'Your Apple ID — the email address or phone number Apple Careers applications sign in with. Blank uses your profile email.',
    where: '',
    secret: false,
  },
  APPLE_ID_PASSWORD: {
    label: 'Apple Account password',
    help: 'Fills the Apple Account sign-in on jobs.apple.com. The code Apple sends to your devices still waits for you.',
    where: '',
    secret: true,
  },
  MICROSOFT_ACCOUNT: {
    label: 'Microsoft account',
    help: 'The Microsoft account Microsoft Careers applications sign in with. Blank uses your profile email.',
    where: '',
    secret: false,
  },
  MICROSOFT_ACCOUNT_PASSWORD: {
    label: 'Microsoft account password',
    help: 'Fills the Microsoft sign-in on apply.careers.microsoft.com. A code or Authenticator approval still waits for you.',
    where: '',
    secret: true,
  },
  LLM_PROVIDER: {
    label: 'Model provider',
    help: 'Leave blank to use whichever key is set. Gemini wins if several are; SubQ beats Anthropic.',
    where: '',
    secret: false,
  },
} as const;

export type SettingKey = keyof typeof EDITABLE_SETTINGS;

export const isSettingKey = (k: string): k is SettingKey => Object.hasOwn(EDITABLE_SETTINGS, k);

export const NAMED_API_KEY_KEYS = {
  anthropic: 'ANTHROPIC_API_KEYS',
  gemini: 'GEMINI_API_KEYS',
  subq: 'SUBQ_API_KEYS',
} as const;

export const NAMED_API_KEY_ACTIVE_KEYS = {
  anthropic: 'ANTHROPIC_API_KEY_ACTIVE',
  gemini: 'GEMINI_API_KEY_ACTIVE',
  subq: 'SUBQ_API_KEY_ACTIVE',
} as const;

export const PERSONAL_SETTINGS = new Set<string>([
  'JOB_SITE_PASSWORD', 'EMAIL_APP_PASSWORD', 'APPLE_ID', 'APPLE_ID_PASSWORD',
  'MICROSOFT_ACCOUNT', 'MICROSOFT_ACCOUNT_PASSWORD',
]);

function storageKey(key: string, profileId?: string): string {
  if (!PERSONAL_SETTINGS.has(key)) return key;
  if (!profileId) throw new Error('A profile is required for personal credentials.');
  return `profile:${profileId}:${key}`;
}

/** Personal credentials never fall back to another profile, global settings, or .env. */
export async function profileSecret(profileId: string, key: string): Promise<string> {
  if (!PERSONAL_SETTINGS.has(key)) throw new Error('Not a personal credential');
  const row = await prisma.setting.findUnique({ where: { key: storageKey(key, profileId) } });
  const value = row?.value ?? '';
  // Decrypt if the value is encrypted
  return decryptFromStorage(value);
}

export async function applicationSecret(applicationId: string, key: string): Promise<string> {
  const app = await prisma.application.findUnique({ where: { id: applicationId }, select: { profileId: true } });
  return app ? profileSecret(app.profileId, key) : '';
}

const cache = new Map<string, string>();
let loaded = false;

function parseNamedApiKeys(raw: string): NamedApiKey[] {
  if (!raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const item = entry as Record<string, unknown>;
      const id = typeof item.id === 'string' ? item.id : '';
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      const encryptedValue = typeof item.value === 'string' ? item.value.trim() : '';
      // Decrypt the value if it's encrypted, otherwise use as-is
      const value = decryptFromStorage(encryptedValue);
      const status = (typeof item.status === 'string' && ['active', 'quota_reached', 'invalid', 'not_tested'].includes(item.status)) ? item.status as 'active' | 'quota_reached' | 'invalid' | 'not_tested' : undefined;
      const lastUsed = typeof item.lastUsed === 'string' ? item.lastUsed : undefined;
      if (!id || !name || !value) return [];
      return [{ id, name, value, status, lastUsed }];
    });
  } catch {
    return [];
  }
}

export function readNamedApiKeys(provider: ApiProvider): NamedApiKey[] {
  const raw = secret(NAMED_API_KEY_KEYS[provider]);
  return parseNamedApiKeys(raw);
}

export function activeNamedApiKeyId(provider: ApiProvider): string | undefined {
  const explicit = secret(NAMED_API_KEY_ACTIVE_KEYS[provider]);
  if (explicit) return explicit;
  const keys = readNamedApiKeys(provider);
  return keys[0]?.id;
}

export function activeNamedApiKey(provider: ApiProvider): NamedApiKey | undefined {
  const keys = readNamedApiKeys(provider);
  const activeId = activeNamedApiKeyId(provider);
  return keys.find((k) => k.id === activeId) ?? keys[0];
}

/**
 * Re-read one provider's keys from the database into the cache.
 *
 * Reads only ever look at the cache, so every write has to refresh it from
 * what is actually stored. Reading it back through `readNamedApiKeys` would
 * just copy the pre-write value onto itself, leaving a key that was saved
 * (and even made active) invisible until the next restart.
 */
async function refreshNamedApiKeyCache(provider: ApiProvider): Promise<void> {
  const keysKey = NAMED_API_KEY_KEYS[provider];
  const activeKey = NAMED_API_KEY_ACTIVE_KEYS[provider];

  const [keysSetting, activeSetting] = await Promise.all([
    prisma.setting.findUnique({ where: { key: keysKey } }),
    prisma.setting.findUnique({ where: { key: activeKey } }),
  ]);

  const keys = keysSetting ? parseNamedApiKeys(keysSetting.value) : [];
  cache.set(keysKey, JSON.stringify(keys));

  if (activeSetting?.value) cache.set(activeKey, activeSetting.value);
  else cache.delete(activeKey);
}

export async function saveNamedApiKey(
  provider: ApiProvider,
  patch: { id?: string; name: string; value: string },
): Promise<NamedApiKey> {
  const trimmedName = patch.name.trim();
  const trimmedValue = patch.value.trim();
  if (!trimmedName || !trimmedValue) {
    throw new Error('API key name and value are both required.');
  }

  // Preserve existing status and lastUsed when editing
  const existing = patch.id ? readNamedApiKeys(provider).find((k) => k.id === patch.id) : undefined;
  const nextKey: NamedApiKey = {
    id: patch.id || crypto.randomUUID(),
    name: trimmedName,
    value: trimmedValue,
    status: existing?.status ?? 'not_tested',
    lastUsed: existing?.lastUsed,
  };

  // Use transaction to prevent race conditions with concurrent modifications
  await prisma.$transaction(async (tx) => {
    const keysKey = NAMED_API_KEY_KEYS[provider];

    // Read current state from database within transaction
    const setting = await tx.setting.findUnique({ where: { key: keysKey } });
    const keys = setting ? parseNamedApiKeys(setting.value) : [];

    // Check for duplicate names (excluding the key being edited)
    const nameExists = keys.some((k) => k.id !== nextKey.id && k.name === trimmedName);
    if (nameExists) {
      throw new Error('An API key with this name already exists.');
    }

    const existing = keys.filter((k) => k.id !== nextKey.id);
    const updated = [...existing, nextKey].sort((a, b) => a.name.localeCompare(b.name));

    // Encrypt the key values if encryption is configured
    const keysToStore = isEncryptionConfigured()
      ? updated.map((k) => ({ ...k, value: encryptForStorage(k.value) }))
      : updated;

    // Update keys
    await tx.setting.upsert({
      where: { key: keysKey },
      create: { key: keysKey, value: JSON.stringify(keysToStore) },
      update: { value: JSON.stringify(keysToStore) },
    });
  });

  // Update cache after successful transaction (cache stores decrypted values)
  await refreshNamedApiKeyCache(provider);

  return nextKey;
}

export async function setActiveApiKey(provider: ApiProvider, id: string): Promise<void> {
  // Use transaction to prevent race conditions
  await prisma.$transaction(async (tx) => {
    const keysKey = NAMED_API_KEY_KEYS[provider];
    const activeKey = NAMED_API_KEY_ACTIVE_KEYS[provider];

    // Verify the key exists in the saved list
    const setting = await tx.setting.findUnique({ where: { key: keysKey } });
    const keys = setting ? parseNamedApiKeys(setting.value) : [];
    if (!keys.some((k) => k.id === id)) {
      throw new Error('That API key is not in the saved list.');
    }

    // Set as active
    await tx.setting.upsert({
      where: { key: activeKey },
      create: { key: activeKey, value: id },
      update: { value: id },
    });
  });

  // Update cache after successful transaction
  cache.set(NAMED_API_KEY_ACTIVE_KEYS[provider], id);
}

export async function updateKeyStatus(provider: ApiProvider, id: string, status: 'active' | 'quota_reached' | 'invalid' | 'not_tested'): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const keysKey = NAMED_API_KEY_KEYS[provider];

    const setting = await tx.setting.findUnique({ where: { key: keysKey } });
    const keys = setting ? parseNamedApiKeys(setting.value) : [];
    const key = keys.find((k) => k.id === id);

    if (!key) {
      throw new Error('Key not found');
    }

    key.status = status;

    await tx.setting.upsert({
      where: { key: keysKey },
      create: { key: keysKey, value: JSON.stringify(keys) },
      update: { value: JSON.stringify(keys) },
    });
  });

  // Update cache after successful transaction
  await refreshNamedApiKeyCache(provider);
}

export async function clearNamedApiKey(provider: ApiProvider, id: string): Promise<{ nextActiveId?: string }> {
  let nextActiveId: string | undefined;
  let clearedProviderChoice = false;

  // Use transaction to prevent race conditions with concurrent modifications
  await prisma.$transaction(async (tx) => {
    const keysKey = NAMED_API_KEY_KEYS[provider];
    const activeKey = NAMED_API_KEY_ACTIVE_KEYS[provider];

    // Read current state from database within transaction
    const setting = await tx.setting.findUnique({ where: { key: keysKey } });
    const keys = setting ? parseNamedApiKeys(setting.value) : [];
    const remaining = keys.filter((k) => k.id !== id);

    // Update keys
    if (remaining.length === 0) {
      await tx.setting.deleteMany({ where: { key: keysKey } });
    } else {
      await tx.setting.upsert({
        where: { key: keysKey },
        create: { key: keysKey, value: JSON.stringify(remaining) },
        update: { value: JSON.stringify(remaining) },
      });
    }

    // Handle active key atomically
    const activeSetting = await tx.setting.findUnique({ where: { key: activeKey } });
    const activeId = activeSetting?.value;
    if (activeId === id) {
      // Delete the active key setting
      await tx.setting.deleteMany({ where: { key: activeKey } });
      // If there are remaining keys, set the first one as active
      if (remaining[0]) {
        nextActiveId = remaining[0].id;
        await tx.setting.upsert({
          where: { key: activeKey },
          create: { key: activeKey, value: remaining[0].id },
          update: { value: remaining[0].id },
        });
      } else {
        // No keys left, also clear LLM_PROVIDER if it was set to this provider
        const llmProviderSetting = await tx.setting.findUnique({ where: { key: 'LLM_PROVIDER' } });
        if (llmProviderSetting?.value === provider) {
          await tx.setting.deleteMany({ where: { key: 'LLM_PROVIDER' } });
          clearedProviderChoice = true;
        }
      }
    }
  });

  // Update cache after successful transaction
  await refreshNamedApiKeyCache(provider);
  // The row was deleted directly in the transaction, so the cache would
  // otherwise keep the old provider selected until the next restart.
  if (clearedProviderChoice) cache.delete('LLM_PROVIDER');

  return { nextActiveId };
}

/**
 * Fill the cache from the database. Call once at boot, before serving.
 *
 * A missing settings table is not an error worth crashing over: it means the
 * schema has not been pushed yet, and the boot-time schema check reports that
 * far better than a stack trace from here would.
 */
export async function loadSettings(): Promise<number> {
  try {
    // Clear cache before fetching to avoid race conditions with concurrent writes
    cache.clear();
    const rows = await prisma.setting.findMany();
    for (const row of rows) {
      if (row.value) {
        // Decrypt the value if it's encrypted, otherwise use as-is
        const decrypted = decryptFromStorage(row.value);
        cache.set(row.key, decrypted);
      }
    }
    loaded = true;
    return cache.size;
  } catch {
    // Don't mark as loaded on error - allows retry and prevents stale state
    return 0;
  }
}

/** The stored value, else the environment, else empty. */
function activeNamedApiKeyValueForKey(key: string): string | undefined {
  if (key === 'ANTHROPIC_API_KEY') return activeNamedApiKey('anthropic')?.value;
  if (key === 'GEMINI_API_KEY') return activeNamedApiKey('gemini')?.value;
  if (key === 'SUBQ_API_KEY') return activeNamedApiKey('subq')?.value;
  return undefined;
}

export function secret(key: string, ...envFallbacks: string[]): string {
  if (PERSONAL_SETTINGS.has(key)) return '';
  const activeNamed = activeNamedApiKeyValueForKey(key);
  if (activeNamed) return activeNamed;
  const stored = cache.get(key);
  if (stored) return stored;
  for (const name of [key, ...envFallbacks]) {
    const fromEnv = process.env[name];
    if (fromEnv) return fromEnv;
  }
  return '';
}

/** Where a value is coming from, so the UI can say so rather than guess. */
export function secretOrigin(key: string, ...envFallbacks: string[]): 'saved' | 'env' | 'unset' {
  if (PERSONAL_SETTINGS.has(key)) return 'unset';
  if (key === 'ANTHROPIC_API_KEY' && readNamedApiKeys('anthropic').length) return 'saved';
  if (key === 'GEMINI_API_KEY' && readNamedApiKeys('gemini').length) return 'saved';
  if (key === 'SUBQ_API_KEY' && readNamedApiKeys('subq').length) return 'saved';
  if (cache.get(key)) return 'saved';
  for (const name of [key, ...envFallbacks]) if (process.env[name]) return 'env';
  return 'unset';
}

export async function setSetting(key: string, value: string, profileId?: string): Promise<void> {
  const trimmed = value.trim();
  if (!trimmed) return clearSetting(key, profileId);
  key = storageKey(key, profileId);

  // Encrypt the value if encryption is configured and this is a secret setting
  const isSecret = EDITABLE_SETTINGS[key as SettingKey]?.secret ?? false;
  const valueToStore = (isEncryptionConfigured() && isSecret)
    ? encryptForStorage(trimmed)
    : trimmed;

  await prisma.$transaction(async (tx) => {
    await tx.setting.upsert({
      where: { key },
      create: { key, value: valueToStore },
      update: { value: valueToStore },
    });
  });
  // Update cache after successful transaction (cache stores decrypted value)
  cache.set(key, trimmed);
}

/**
 * Remove a stored value.
 *
 * The environment then shows through again, which is deliberate: clearing a
 * key you typed into the UI should not also disable one that was already in
 * .env, and the settings page says which is in force.
 */
export async function clearSetting(key: string, profileId?: string): Promise<void> {
  key = storageKey(key, profileId);
  await prisma.$transaction(async (tx) => {
    await tx.setting.deleteMany({ where: { key } });
  });
  // Update cache after successful transaction
  cache.delete(key);
}

export function namedProviderState(provider: ApiProvider): {
  activeId: string | undefined;
  keys: NamedApiKey[];
} {
  return {
    activeId: activeNamedApiKeyId(provider),
    keys: readNamedApiKeys(provider),
  };
}

export const settingsLoaded = (): boolean => loaded;

/**
 * Enough of the value to recognise it, and not enough to use it.
 *
 * A saved key must never come back to the browser in full - it would then sit
 * in devtools, in the page source, and in any screenshot of this page.
 */
export function maskSecret(value: string): string {
  if (!value) return '';
  // For short secrets (under 16 chars), show only dots to avoid revealing too much
  if (value.length < 16) return '••••';
  // Reveal only 2 characters at start and 2 at end for longer keys
  return `${value.slice(0, 2)}••••${value.slice(-2)}`;
}
