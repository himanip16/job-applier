/**
 * Politeness gates for source reads.
 *
 * Three limits, applied together:
 *  - one read per host at a time,
 *  - a minimum gap between requests to the same host,
 *  - a platform-family cap, for sites that throttle a caller across tenants
 *    (Workday: six different myworkdayjobs.com hosts at once still arrive as
 *    six fast streams from one IP).
 */

/** A counting gate: at most `limit` holders at a time. */
export class Semaphore {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
    // The slot was handed over by release(), so active already counts it.
  }

  release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
}

export interface HostGateOptions {
  /** Reads allowed per host at once. */
  hostConcurrency?: number;
  /** Minimum gap between reads of the same host (ms). */
  requestDelayMs?: number;
  /** Reads allowed per platform family at once. */
  familyConcurrency?: Record<string, number>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class HostGate {
  private readonly hostLastRequest = new Map<string, number>();
  private readonly hostSlots = new Map<string, Semaphore>();
  private readonly familySlots = new Map<string, Semaphore>();
  private readonly hostConcurrency: number;
  private readonly requestDelayMs: number;
  private readonly familyConcurrency: Record<string, number>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: HostGateOptions = {}) {
    this.hostConcurrency = opts.hostConcurrency ?? 1;
    this.requestDelayMs = opts.requestDelayMs ?? 0;
    this.familyConcurrency = opts.familyConcurrency ?? {};
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private slotFor(slots: Map<string, Semaphore>, key: string, limit: number): Semaphore {
    let slot = slots.get(key);
    if (!slot) {
      slot = new Semaphore(limit);
      slots.set(key, slot);
    }
    return slot;
  }

  /**
   * Take a slot for one read: its platform family first, then the host itself,
   * then the polite gap since the last request to that host. The returned
   * function gives both slots back.
   */
  async acquire(host: string, family?: string | null): Promise<() => void> {
    const familySlot = family
      ? this.slotFor(this.familySlots, family, this.familyConcurrency[family] ?? 1)
      : null;
    if (familySlot) await familySlot.acquire();
    const hostSlot = this.slotFor(this.hostSlots, host, this.hostConcurrency);
    let hostHeld = false;
    try {
      await hostSlot.acquire();
      hostHeld = true;
      const lastRequest = this.hostLastRequest.get(host);
      const delay = lastRequest === undefined ? 0 : Math.max(0, lastRequest + this.requestDelayMs - this.now());
      if (delay > 0) await this.sleep(delay);
      this.hostLastRequest.set(host, this.now());
    } catch (err) {
      if (hostHeld) hostSlot.release();
      familySlot?.release();
      throw err;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      hostSlot.release();
      familySlot?.release();
    };
  }
}

/** The platform family sharing a rate limit, if this source has one. */
export function hostFamily(source: string): string | null {
  return source === 'workday' ? 'workday' : null;
}
