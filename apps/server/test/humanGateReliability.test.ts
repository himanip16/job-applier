import { beforeEach, describe, expect, it, vi } from 'vitest';
import { park, release, abandon, blockerKey, isParked } from '../src/engine/waiters.js';
import { give, tryTake, whileWaitingOnHuman, CONCURRENCY } from '../src/engine/slots.js';

describe('Human Gate Reliability Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Waiters - duplicate gate prevention', () => {
    it('allows parking multiple different keys', () => {
      const key1 = blockerKey('app-1');
      const key2 = blockerKey('app-2');
      const first = park(key1);
      const second = park(key2);

      expect(first).toBeDefined();
      expect(second).toBeDefined();
      expect(first).not.toBe(second);
    });

    it('abandon removes parked promise', () => {
      const key = blockerKey('app-1');
      park(key);
      expect(isParked(key)).toBe(true);
      abandon(key);
      expect(isParked(key)).toBe(false);
    });

    it('release resolves parked promise and removes it', () => {
      const key = blockerKey('app-1');
      const promise = park<{ carryOn: boolean }>(key);
      const resolved = release(key, { carryOn: true });

      expect(resolved).toBe(true);
      expect(isParked(key)).toBe(false);
    });

    it('release returns false when nothing parked', () => {
      const key = blockerKey('app-1');
      const resolved = release(key, { carryOn: true });
      expect(resolved).toBe(false);
    });
  });

  describe('Slots - timeout state consistency', () => {
    it('give is idempotent - safe to call when not holding', () => {
      const applicationId = 'unique-app-1';
      expect(() => give(applicationId)).not.toThrow();
    });

    it('tryTake can take slot', () => {
      const applicationId = 'unique-app-2';
      const taken = tryTake(applicationId);
      expect(taken).toBe(true);
      give(applicationId);
    });

    it('whileWaitingOnHuman returns result from wait', async () => {
      const applicationId = 'unique-app-3';
      const wait = Promise.resolve('done');
      const result = await whileWaitingOnHuman(applicationId, wait);
      expect(result).toBe('done');
    });
  });

  describe('Concurrent scenarios', () => {
    it('handles simultaneous release and abandon', () => {
      const key = blockerKey('app-1');
      park(key);

      abandon(key);
      const resolved = release(key, { carryOn: true });

      expect(resolved).toBe(false);
    });

    it('handles park and abandon in sequence', () => {
      const key = blockerKey('app-1');
      park(key);
      abandon(key);
      park(key);
      abandon(key);

      expect(isParked(key)).toBe(false);
    });
  });
});
