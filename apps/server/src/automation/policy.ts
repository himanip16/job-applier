import { z } from 'zod';

export const scheduleInput = z.object({
  enabled: z.boolean(),
  allowSubmit: z.boolean(),
  cadenceMinutes: z.number().int().min(60).max(10_080),
  timezone: z.string().max(100).refine(value => {
    try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
  }, 'Use a valid IANA timezone'),
  minScore: z.number().min(0).max(100),
  maxPerRun: z.number().int().min(1).max(20),
  dailyLimit: z.number().int().min(1).max(100),
  requireResearch: z.boolean(),
});

/** Cadences are elapsed intervals; timezone controls display and daily budgets. */
export function nextOccurrence(due: Date, cadenceMinutes: number, now: Date): Date {
  const interval = cadenceMinutes * 60_000;
  const steps = Math.max(1, Math.floor((now.getTime() - due.getTime()) / interval) + 1);
  return new Date(due.getTime() + steps * interval);
}

export function localDay(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

export function retryableFailure(message: string): boolean {
  return /timeout|timed out|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|network|429|rate limit|503|502|temporarily unavailable/i.test(message);
}
