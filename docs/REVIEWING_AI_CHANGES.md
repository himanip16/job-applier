# Reviewing AI-Made Changes

A repeatable process for reviewing any change produced by an AI agent (Codex,
Claude, SubQ, Copilot, ...) before it lands. The goal is not to re-read every
line, but to verify the things AI gets wrong most often: scope, invented APIs,
silent deletions, and unverified claims.

## 1. Start with the claim, not the code

Ask the agent (or read its summary) and write down:

- What problem was it asked to solve?
- What does it claim it changed?
- What does it claim it verified (tests run, commands executed)?

Treat the summary as a hypothesis. Every claim must be checked against the diff
or the terminal output, never trusted.

## 2. Check scope first

Run `git status` and `git diff --stat` before reading any code.

- Only the files you expected are touched?
- No unrelated formatting, renames, or "while I was there" refactors?
- No deleted files, dependencies, or config entries that were not requested?
- No new dependencies added without justification?
- Nothing written to `.env`, `storage/`, `generated/`, or `prisma/` that should
  not be committed?

If the scope is wrong, stop and send it back. Do not review further.

## 3. Read the diff, not the file

Review `git diff` hunk by hunk. For each change, ask:

- **Does it solve the stated problem?** Minimal change, minimal surface.
- **Is it real?** AI often invents functions, options, or imports that do not
  exist. Check every unfamiliar symbol with `grep`/go-to-definition in the repo,
  and every external API against the installed version (`node_modules/...`),
  not against memory.
- **Is anything silently removed?** Error handling, validation, edge cases,
  `finally` cleanup, locks, retries.
- **Are the types honest?** Watch for `as`, `any`, `!`, and ignored errors used
  to make the compiler stop complaining instead of fixing the problem.
- **Does it match local style?** Naming, file layout, and patterns of
  surrounding code should be unchanged.

## 4. Run it

Never accept "tests pass" without seeing it. From the repo root:

```bash
pnpm typecheck        # both apps
pnpm test             # server tests (vitest)
pnpm build            # production build
```

Then exercise the actual behavior:

- Server changes: `pnpm dev:server` and hit the affected route (or run the
  relevant script, e.g. `pnpm --filter @ja/server apply`).
- Web changes: `pnpm dev:web` and click through the affected page.
- Discovery / LLM changes: use a cheap provider/model first and check the
  server log for the request ID flow described in `AGENTS.md`.
- Prisma schema changes: check the migration or `db push` output, and confirm
  no destructive change (dropped column, changed type) slipped in.

If the change claims a fix for a bug, reproduce the bug first, then confirm it
is gone. A passing test suite is evidence, not proof.

## 5. Risk-based deep dive

Not every change deserves the same attention. Escalate review depth for:

| Area | Examples | What to check |
|---|---|---|
| Secrets & auth | `secrets.ts`, `logger.ts`, session/routes | No key logged or committed; redaction intact |
| Data & schema | `prisma/`, queue, worker | Migrations reversible; no data loss; transactions |
| External side effects | `browser/`, apply flow, email | Playwright actions limited; no double-submit; timeouts |
| LLM provider seam | `llm/*`, `models.ts`, `usageTracker.ts` | Zod re-validation; provider quirks from `AGENTS.md` respected |
| Error handling | `errorHandler.ts`, routes | Dev vs prod messages; request ID preserved |
| Locks & concurrency | `findJobs.ts` | Lock released in `finally`; TTL logic untouched |

Changes in these areas need a second look and a manual test, even if small.

## 6. Think about what is missing

AI tends to under-deliver on the boring parts. Check for:

- Tests added or updated for the new behavior (and not just snapshot noise).
- Error paths handled: empty input, `null` from the LLM, network failure, 409.
- Input validation at the boundary (Zod schemas, route params).
- Documentation updated when behavior, env vars, or scripts changed
  (`README.md`, `AGENTS.md`, `.env.example`).
- No leftover debug code: `console.log`, commented-out blocks, TODOs, temp
  files, sample data committed.

## 7. Verify the story before merging

Before accepting:

1. `git diff` reviewed completely - no hunk skipped.
2. Commands actually run by you (or shown in output), not just claimed.
3. Behavior exercised in the running app for anything user-visible.
4. High-risk areas above double-checked.
5. Commit message / PR description says what really changed, not what was
   intended.

## Quick checklist

```text
[ ] Scope matches the request (git diff --stat)
[ ] No invented APIs, imports, or options
[ ] No silent deletions of logic or error handling
[ ] No secrets, debug logs, or temp files
[ ] pnpm typecheck passes
[ ] pnpm test passes
[ ] pnpm build passes
[ ] Behavior manually verified where user-visible
[ ] High-risk area (auth/data/browser/LLM) double-checked
[ ] Docs and .env.example updated if needed
```
