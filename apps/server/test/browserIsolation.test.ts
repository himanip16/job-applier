import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/config.js', () => ({ config: { browserProfileDir: '/tmp/browser-isolation', headless: true }, artifactsDir: '/tmp/artifacts' }));
vi.mock('node:fs/promises', () => ({ default: { mkdir: vi.fn() } }));
const launch = vi.hoisted(() => vi.fn());
vi.mock('playwright', () => ({ chromium: { launchPersistentContext: launch } }));
const { getContext, closeContext, getContextSync } = await import('../src/browser/session.js');
function context() {
  const ctx = new EventEmitter() as any;
  ctx.addInitScript = vi.fn(async () => {});
  ctx.setDefaultTimeout = vi.fn();
  ctx.setDefaultNavigationTimeout = vi.fn();
  ctx.close = vi.fn(async () => ctx.emit('close'));
  return ctx;
}
afterEach(async () => { await closeContext(); launch.mockReset(); });

describe('browser profile isolation', () => {
  it('shares one in-flight launch only within the same profile', async () => {
    launch.mockImplementation(async () => context());
    const [a1, a2, b, publicContext] = await Promise.all([getContext('a'), getContext('a'), getContext('b'), getContext()]);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(publicContext).not.toBe(a1);
    expect(launch.mock.calls.map(([dir]) => dir).sort()).toEqual([
      '/tmp/browser-isolation/profile-a', '/tmp/browser-isolation/profile-b', '/tmp/browser-isolation/public',
    ]);
  });

  it('closing one profile leaves the other intact and allows a fresh launch', async () => {
    launch.mockImplementation(async () => context());
    const a = await getContext('a');
    const b = await getContext('b');
    await closeContext('a');
    expect(getContextSync('a')).toBeNull();
    expect(getContextSync('b')).toBe(b);
    expect(await getContext('a')).not.toBe(a);
  });

  it('rejects traversal and retries a failed launch', async () => {
    await expect(getContext('../other-user')).rejects.toThrow('Invalid browser profile');
    launch.mockRejectedValueOnce(new Error('launch failed')).mockResolvedValueOnce(context());
    await expect(getContext('a')).rejects.toThrow('launch failed');
    expect(await getContext('a')).toBeTruthy();
  });
});
