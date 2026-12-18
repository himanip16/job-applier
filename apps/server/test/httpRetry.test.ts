import { describe, expect, it } from 'vitest';
import { jittered, parseRetryAfter } from '../src/discovery/sources/http.js';

describe('rate-limit hints', () => {
  it('reads Retry-After as seconds', () => {
    expect(parseRetryAfter('120')).toBe(120_000);
    expect(parseRetryAfter('0')).toBe(0);
  });

  it('reads Retry-After as an HTTP date', () => {
    const at = new Date(Date.now() + 30_000);
    const ms = parseRetryAfter(at.toUTCString());
    expect(ms).toBeGreaterThan(25_000);
    expect(ms).toBeLessThanOrEqual(30_000);
  });

  it('has nothing to say when the header is absent or nonsense', () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('soon')).toBeNull();
  });

  it('spreads a backoff instead of retrying in lockstep', () => {
    const values = Array.from({ length: 50 }, () => jittered(10_000));
    expect(new Set(values).size).toBeGreaterThan(1);
    expect(Math.min(...values)).toBeGreaterThanOrEqual(5000);
    expect(Math.max(...values)).toBeLessThanOrEqual(15_000);
  });
});
