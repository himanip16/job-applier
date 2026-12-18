import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { prisma } from './db.js';

/**
 * Does the generated Prisma client actually match the schema on disk?
 *
 * `generated/` is gitignored, so pulling a branch that adds a model leaves you
 * with a client that has never heard of it. Every call then fails as
 * `Cannot read properties of undefined (reading 'count')` from whichever
 * endpoint touched it first - which names neither the model nor the fix, and
 * repeats on every poll until you go and read the source.
 *
 * Checking at boot turns that into one sentence with the command in it.
 *
 * The model list is read from schema.prisma rather than hardcoded, so this
 * keeps working for models added later without anyone remembering to update
 * it.
 */
export interface SchemaCheck {
  ok: boolean;
  missingModels: string[];
  message?: string;
}

export async function checkGeneratedClient(
  /**
   * The client to inspect. Injectable so the check itself can be tested:
   * the Prisma client exposes models through getters, so a test cannot
   * simulate a stale one by deleting properties off the real object.
   */
  client: Record<string, unknown> = prisma as unknown as Record<string, unknown>,
): Promise<SchemaCheck> {
  let schema: string;
  try {
    schema = await readFile(path.join(config.repoRoot, 'prisma', 'schema.prisma'), 'utf8');
  } catch {
    // No schema to compare against - not our problem to diagnose.
    return { ok: true, missingModels: [] };
  }

  const declared = [...schema.matchAll(/^model\s+(\w+)\s*\{/gm)].map((m) => m[1]!);

  const missingModels = declared.filter((name) => {
    // Prisma exposes `model Foo` as `prisma.foo`, lower-casing only the first
    // character: `InterviewRound` -> `interviewRound`.
    const accessor = name.charAt(0).toLowerCase() + name.slice(1);
    return typeof client[accessor] !== 'object' || client[accessor] === null;
  });

  if (!missingModels.length) return { ok: true, missingModels: [] };

  return {
    ok: false,
    missingModels,
    message:
      `The generated Prisma client is out of date: it has no ${missingModels
        .map((m) => `\`${m}\``)
        .join(', ')}. ` +
      'This happens after pulling a branch that adds a model, because generated/ is not committed. ' +
      'Run `pnpm db:push` to regenerate the client and create the matching tables ' +
      '(or `pnpm db:generate` alone if the database is already up to date).',
  };
}

/**
 * Do the tables actually exist?
 *
 * A regenerated client still fails if `db push` was never run - differently,
 * and later, with a Prisma P2021. Cheap to rule out at boot with one query
 * against a table only the newer migrations create.
 */
export async function checkTablesExist(): Promise<{ ok: boolean; message?: string }> {
  try {
    await prisma.company.count();
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/does not exist|P2021|relation .* does not exist/i.test(message)) {
      return {
        ok: false,
        message:
          'The database is missing tables the schema declares. Run `pnpm db:push` to create them.',
      };
    }
    // Anything else (no connection, bad credentials) is reported verbatim -
    // guessing at it would be worse than the real message.
    return { ok: false, message: `Could not reach the database: ${message}` };
  }
}

/** Migration folders on disk that the database has not recorded as applied. */
export function pendingMigrations(available: string[], applied: string[]): string[] {
  const done = new Set(applied);
  return available.filter((dir) => !done.has(dir));
}

/**
 * Have all the migrations in prisma/migrations been applied?
 *
 * The client and schema can be ahead of the database after pulling a branch:
 * the column is in schema.prisma, the generated client expects it, and the
 * first query that touches it fails in the middle of a search with a Prisma
 * error. Comparing the migration folders with `_prisma_migrations` turns that
 * into one sentence at boot.
 *
 * Databases created with `db push` have no `_prisma_migrations` table at all;
 * there is nothing to compare, so they are left to the table check.
 */
export async function checkMigrationsApplied(): Promise<{ ok: boolean; pending: string[]; message?: string }> {
  let dirs: string[];
  try {
    const entries = await readdir(path.join(config.repoRoot, 'prisma', 'migrations'), { withFileTypes: true });
    dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch {
    // No migrations folder - nothing to check.
    return { ok: true, pending: [] };
  }
  if (!dirs.length) return { ok: true, pending: [] };

  let applied: string[];
  try {
    const rows = await prisma.$queryRaw<Array<{ migration_name: string }>>`
      SELECT migration_name FROM "_prisma_migrations"
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
    `;
    applied = rows.map((row) => row.migration_name);
  } catch {
    // No migration history (db push) or no connection yet - say nothing here.
    return { ok: true, pending: [] };
  }

  const pending = pendingMigrations(dirs, applied);
  if (!pending.length) return { ok: true, pending: [] };
  return {
    ok: false,
    pending,
    message:
      `The database has ${pending.length === 1 ? 'a pending migration' : 'pending migrations'} (${pending.join(', ')}). ` +
      'Run `pnpm prisma migrate deploy` before starting the server.',
  };
}

/**
 * The first thing wrong with the install, as one actionable sentence.
 *
 * Both checks describe the same class of problem - "you pulled code and did
 * not run db:push" - and the caller almost never cares which of the two
 * tripped, only what to type. Ordered deliberately: a stale client makes the
 * table check meaningless, so it is reported first.
 */
export async function schemaProblem(): Promise<string | null> {
  const client = await checkGeneratedClient();
  if (!client.ok) return client.message!;
  const tables = await checkTablesExist();
  if (!tables.ok) return tables.message!;
  const migrations = await checkMigrationsApplied();
  if (!migrations.ok) return migrations.message!;
  return null;
}

/**
 * The same answer, cached.
 *
 * /api/overview is polled while the dashboard is open, and it calls this on
 * every request - a file read and a database round-trip to re-derive something
 * that only changes when someone runs `db:push`. Thirty seconds is short
 * enough that the fix is reflected almost immediately and long enough that
 * polling costs nothing.
 */
let cached: { at: number; problem: string | null } | null = null;
const CACHE_MS = 30_000;

export async function cachedSchemaProblem(): Promise<string | null> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.problem;
  const problem = await schemaProblem();
  cached = { at: Date.now(), problem };
  return problem;
}
