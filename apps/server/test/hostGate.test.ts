import { describe, expect, it } from 'vitest';
import { HostGate, hostFamily } from '../src/discovery/hostGate.js';

/**
 * The Workday rate limit is a platform-wide one: reading six different
 * myworkdayjobs.com tenants at once is still six fast streams from one caller.
 * These pin the gates that keep that from happening.
 */

describe('host gates', () => {
  it('caps a platform family across different hosts', async () => {
    const gate = new HostGate({ familyConcurrency: { workday: 2 } });
    let active = 0;
    let max = 0;
    const read = async (host: string) => {
      const release = await gate.acquire(host, 'workday');
      active++;
      max = Math.max(max, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      release();
    };
    await Promise.all(['a.wd1', 'b.wd1', 'c.wd1', 'd.wd1', 'e.wd1'].map(read));
    expect(max).toBe(2);
  });

  it('still allows only one read per host', async () => {
    const gate = new HostGate({ familyConcurrency: { workday: 4 } });
    let active = 0;
    let max = 0;
    const read = async () => {
      const release = await gate.acquire('same.wd1', 'workday');
      active++;
      max = Math.max(max, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active--;
      release();
    };
    await Promise.all([read(), read(), read()]);
    expect(max).toBe(1);
  });

  it('waits out the polite gap between reads of the same host', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const gate = new HostGate({
      requestDelayMs: 2000,
      now: () => now,
      sleep: async (ms) => { sleeps.push(ms); now += ms; },
    });
    const release1 = await gate.acquire('host.example');
    release1();
    const release2 = await gate.acquire('host.example');
    release2();
    expect(sleeps).toEqual([2000]);
  });

  it('names Workday as the only family capped today', () => {
    expect(hostFamily('workday')).toBe('workday');
    expect(hostFamily('greenhouse')).toBeNull();
  });
});
