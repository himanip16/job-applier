import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => {
  const rows = new Map<string, string>();
  const setting = {
    findUnique: vi.fn(async ({ where }: any) => rows.has(where.key) ? { key: where.key, value: rows.get(where.key) } : null),
    findMany: vi.fn(async () => [...rows].map(([key, value]) => ({ key, value }))),
    upsert: vi.fn(async ({ where, create }: any) => { rows.set(where.key, create.value); }),
    deleteMany: vi.fn(async ({ where }: any) => { rows.delete(where.key); }),
  };
  return { rows, setting, application: { findUnique: vi.fn(async ({ where }: any) => ({ profileId: where.id === 'app-a' ? 'a' : 'b' })) } };
});
vi.mock('../src/lib/db.js', () => ({ prisma: { ...db, $transaction: (fn: any) => fn(db) } }));
const { setSetting, clearSetting, profileSecret, applicationSecret, secret, secretOrigin, loadSettings } = await import('../src/lib/secrets.js');

beforeEach(() => db.rows.clear());
afterEach(() => vi.unstubAllEnvs());

describe('personal credentials', () => {
  it('separates simultaneous profile writes and application reads', async () => {
    await Promise.all([setSetting('JOB_SITE_PASSWORD', 'alice-password', 'a'), setSetting('JOB_SITE_PASSWORD', 'bob-password', 'b')]);
    expect(await applicationSecret('app-a', 'JOB_SITE_PASSWORD')).toBe('alice-password');
    expect(await applicationSecret('app-b', 'JOB_SITE_PASSWORD')).toBe('bob-password');
    await clearSetting('JOB_SITE_PASSWORD', 'a');
    expect(await profileSecret('a', 'JOB_SITE_PASSWORD')).toBe('');
    expect(await profileSecret('b', 'JOB_SITE_PASSWORD')).toBe('bob-password');
  });

  it('never adopts legacy global credentials or environment passwords', async () => {
    vi.stubEnv('EMAIL_APP_PASSWORD', 'legacy-env-password');
    db.rows.set('EMAIL_APP_PASSWORD', 'legacy-global-password');
    await loadSettings();
    expect(secret('EMAIL_APP_PASSWORD')).toBe('');
    expect(secretOrigin('EMAIL_APP_PASSWORD')).toBe('unset');
    expect(await profileSecret('new-user', 'EMAIL_APP_PASSWORD')).toBe('');
    await expect(setSetting('EMAIL_APP_PASSWORD', 'password')).rejects.toThrow('profile is required');
  });

  it('reads changes from another worker without a stale credential cache', async () => {
    await setSetting('APPLE_ID_PASSWORD', 'old', 'a');
    db.rows.set('profile:a:APPLE_ID_PASSWORD', 'rotated-by-api-process');
    expect(await applicationSecret('app-a', 'APPLE_ID_PASSWORD')).toBe('rotated-by-api-process');
  });
});
