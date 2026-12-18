import { describe, expect, it } from 'vitest';

const { requireTestDatabase } = await import('./testDb.js');
requireTestDatabase();

const { summarizeRunError, isStaleRun } = await import('../src/discovery/findRun.js');

describe('summarizing a failed find run', () => {
  it('turns a missing column into a schema code, not driver text', () => {
    const summary = summarizeRunError(
      new Error('The column `profile_facts.userEdited` does not exist in the current database.'),
    );
    expect(summary.code).toBe('DB_SCHEMA_MISMATCH');
    // The row is read by the browser; it must not carry the Prisma message.
    expect(summary.message).not.toMatch(/prisma|profile_facts|userEdited/i);
  });

  it('recognizes a Prisma missing-table code', () => {
    expect(summarizeRunError(new Error('P2021: table does not exist'))).toMatchObject({
      code: 'DB_SCHEMA_MISMATCH',
    });
  });

  it('recognizes a database that is down', () => {
    expect(summarizeRunError(new Error('connect ECONNREFUSED 127.0.0.1:5432'))).toMatchObject({
      code: 'DB_UNAVAILABLE',
    });
  });

  it('falls back to a generic code and keeps the original message out', () => {
    const summary = summarizeRunError(new Error('something very specific broke'));
    expect(summary.code).toBe('SEARCH_FAILED');
    expect(summary.message).not.toMatch(/something very specific broke/);
  });
});

describe('telling a dead find run from a live one', () => {
  it('treats a row with no recent heartbeat as leftovers from a dead process', () => {
    const now = Date.now();
    expect(isStaleRun({ updatedAt: new Date(now - 5 * 60_000) }, now)).toBe(true);
  });

  it('keeps a row that is still being heartbeated alive', () => {
    const now = Date.now();
    expect(isStaleRun({ updatedAt: new Date(now - 10_000) }, now)).toBe(false);
  });
});
