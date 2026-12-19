# Job Applier - Debugging Guide

## Error Handling Improvements

The application has been updated to provide better error debugging information:

### Changes Made

1. **Server-side error handler** (`apps/server/src/app/errorHandler.ts`):
   - In development: Returns actual error messages to the client for easier debugging
   - In production: Returns generic "Internal server error" to avoid exposing sensitive information
   - Includes request ID in error responses for log correlation
   - Logs full error details with request context (URL, method, request ID)

2. **Client-side API error handling** (`apps/web/lib/api.ts`):
   - `ApiError` class now includes `requestId` field
   - Request ID is extracted from server error responses
   - Error responses include the request ID for correlation

3. **Frontend error display** (`apps/web/app/discover/page.tsx`):
   - Error notices now include request ID in the "Details" section
   - Users can expand "Details" to see the request ID and full error message
   - Request ID helps correlate client errors with server logs

### How to Debug Errors

#### When a 500 Error Occurs:

1. **Check the UI error notice**:
   - Click "Details" to expand the error information
   - Note the Request ID (e.g., `Request ID: abc123-def456-...`)

2. **Check server logs**:
   - In development: Look at your server terminal - logs are pretty-printed
   - In production: Check your log aggregation service
   - Search for the Request ID to find the corresponding log entry
   - The log entry will include:
     - Full error message and stack trace
     - Request URL and method
     - Request ID for correlation
     - Any additional context

3. **Common error locations**:
   - Job discovery: `apps/server/src/discovery/findJobs.ts`
   - Lead intake: `apps/server/src/discovery/leadIntake.ts`
   - API routes: `apps/server/src/routes/discovery.ts`

#### Server Log Levels

The logger uses pino with the following levels:
- `trace`: Most detailed (usually disabled)
- `debug`: Detailed debugging information
- `info`: General informational messages (default)
- `warn`: Warning messages
- `error`: Error messages
- `fatal`: Critical errors

Set `LOG_LEVEL` environment variable to adjust verbosity:
```bash
export LOG_LEVEL=debug  # For more detailed logs
```

#### Example Error Flow

1. User clicks "Find new jobs"
2. Server encounters an error (e.g., database connection issue)
3. Server logs:
   ```
   [find] reading 50 companies for "Software Engineer", "Frontend Engineer"
   {"level":"error","time":"2024-01-15T10:30:00.000Z","requestId":"abc123","url":"/api/discovery/find","method":"POST","err":{"message":"Connection timeout","stack":"..."},"msg":"Request failed"}
   ```
4. Client receives response: `{ "error": "Connection timeout", "requestId": "abc123" }`
5. UI shows: "Couldn't refresh new jobs" with expandable Details showing the request ID
6. Developer searches server logs for `abc123` to find the full error context

### Adding New Error Logging

When adding new features, follow this pattern:

```typescript
// In server routes
try {
  // Your code
} catch (error) {
  req.log.error({ err: error, context: 'additional context' }, 'Operation failed');
  throw error; // Let the error handler handle the response
}
```

The error handler will automatically:
- Log the error with request context
- Include the request ID in the response
- Return appropriate error message based on environment

## 409 Conflict Error - "A search is already running"

### Problem

When users see the error `[http · 409] A search is already running for this profile. Please wait for it to complete.`, it means the in-memory search lock is held. This can happen in two scenarios:

1. **Real concurrent search**: A previous search is still legitimately running
2. **Stale lock**: A previous search crashed, hung, or the server restarted without properly releasing the lock

### Root Cause

The in-memory lock `activeSearchesByProfile` in `apps/server/src/discovery/findJobs.ts` was a simple `Set<string>` with no TTL mechanism. If a search hung or crashed without reaching the `finally` block, the lock would persist indefinitely.

### Fix Applied

**Date**: 2026-12-15

**Changes**:
1. Changed `activeSearchesByProfile` from `Set<string>` to `Map<string, number>` to store timestamps alongside profile IDs
2. Added `SEARCH_LOCK_TTL_MS = 30 * 60 * 1000` (30 minutes) as the lock timeout
3. Modified the lock check to validate the timestamp and clear stale locks before throwing the error
4. Added `clearStaleSearchLocks()` function to clean up expired locks
5. Called `clearStaleSearchLocks()` in server startup (`apps/server/src/app/startup.ts`)

**Files modified**:
- `apps/server/src/discovery/findJobs.ts` - Lock mechanism with TTL
- `apps/server/src/app/startup.ts` - Startup cleanup

### How the Fix Works

1. When a search starts, it stores `profileId -> timestamp` in the Map
2. Before blocking a new search, the code checks if the existing lock is older than 30 minutes
3. If the lock is stale (older than TTL), it's automatically cleared and the new search proceeds
4. On server startup, any stale locks are cleared as a safety measure

### How to Debug if Issue Persists

If you still see 409 errors after the fix:

1. **Check if a search is actually running**:
   - Look at the server logs for `[find] reading X companies for ...`
   - Check the database for `DiscoveryRun` rows with `status: 'running'`

2. **Check the in-memory lock state** (add temporary logging):
   ```typescript
   console.log('Active locks:', Array.from(activeSearchesByProfile.entries()));
   ```

3. **Force clear the lock** (if needed during development):
   - Restart the server (clears in-memory locks)
   - Or manually call `clearStaleSearchLocks()` from a debug endpoint

4. **Reduce TTL temporarily** (if debugging):
   - Change `SEARCH_LOCK_TTL_MS` to a smaller value (e.g., 1 minute) in `findJobs.ts`

## Screening Memory - `screened_postings`

A catalog posting that is screened out never becomes a lead, so nothing in the
queue remembers it. Without a marker, the recovery sweep (`admitUndecidedCatalog`)
and ordinary re-reads screen the same posting again: wasted work, inflated
rejection counts, and reports that look like more jobs were newly evaluated
than really were.

`ScreenedPosting` (one row per profile + catalog posting) records the rejection
reason. It is per profile because the rules that rejected it - country, role
titles, years - are per profile. Entries are honoured for 30 days
(`SCREEN_MEMORY_DAYS` in `apps/server/src/discovery/screenMemory.ts`), matching
the 30-day expiry of decided leads, then pruned at startup.

- Skipped silently in `leadIntake.ts` (before the rules run) and in
  `admitUndecidedCatalog` - they are not counted as rejections again.
- Only merit rejections are stored: rule rejections and `scoreBelow40`.
  `alreadySeen` is already covered by leads/decisions; `queueFull` may get a
  slot on the next run.
- To debug: `SELECT * FROM screened_postings WHERE "profileId" = '...'`.
  Delete a row to force one posting through screening again. Changing the
  profile's search country/titles does not clear markers; they expire.

## Resume files - one row, one file, one default

`ResumeFile` is the only pointer to a resume on disk, so a row and its file
must agree. The upload path (`services/resumeService.ts`) enforces that:

- **Duplicates**: every upload is hashed (SHA-256, stored in `sha256`) and
  `@@unique([profileId, sha256])` makes a re-upload idempotent: it returns the
  existing row (`duplicate: true`) instead of copying the file again. If the
  existing row's file is missing, the upload *repairs* it (new path, same row).
- **One default**: `uploadResume` and `setDefaultResume` both take
  `SELECT ... FROM profiles WHERE id = $1 FOR UPDATE` for the rest of their
  transaction. That row lock is the mutex across requests, workers and server
  processes; an in-memory lock would not survive more than one process. A
  partial unique index (`resume_files_one_default_per_profile`, in
  `20261219140000_resume_file_integrity`) is the database-level backstop.
  Prisma cannot express it, so `prisma db push` on a fresh database will not
  create it - run `prisma migrate deploy` for a fully constrained database.
- **Paths**: `path` is unique and absolute. Files are written under a random
  name with `wx` (never overwriting), and are unlinked if the row is not kept.
- **Missing files**: `fileAttacher.ts` stats the file before handing it to
  Playwright, falls back to another resume that exists (default first) and logs
  it; `prepareRuntime` hashes legacy rows and warns about rows whose file is
  gone. Queries: `SELECT id, filename, path FROM resume_files;`.
- **Tailored resumes**: `TailoredResume.baseResumeId` is nullable (tailoring
  from pasted text has no base) and `ON DELETE SET NULL` - deleting a resume
  must not delete the tailored versions made from it.
- The upload route upserts the profile (concurrent first uploads used to race
  the unique `userId`), and maps `ResumeUploadError` to its 4xx status instead
  of a blanket 500.

## LLM Providers - Gemini, Anthropic, SubQ

### Where Providers Live

The provider seam is one method wide: `LlmProvider.generate()` in
`apps/server/src/llm/provider.ts` returns an object matching a Zod schema, or
`null` (meaning "ask the human", never an error).

| Provider | File | Transport |
|---|---|---|
| Gemini | `apps/server/src/llm/geminiProvider.ts` | `@google/genai` SDK |
| Anthropic | `apps/server/src/llm/anthropicProvider.ts` | `@anthropic-ai/sdk` |
| SubQ | `apps/server/src/llm/subqProvider.ts` | `fetch` (OpenAI-compatible REST) |

SubQ is OpenAI-compatible: base URL `https://api.subq.ai/v1` (override with
`SUBQ_BASE_URL`), bearer auth, `POST /chat/completions` and `GET /models`.
Savant (`subq-savant-1.4`) generates text; Snap (`subq-snap-1.3`) is the
Decisions API and is not used here.

SubQ-specific rules that will bite if forgotten:

- `temperature` is fixed at 1 - omit it, anything else is a 400.
- `reasoning_effort` is `low` | `high` | `max`; reasoning cannot be disabled.
- `max_tokens` covers reasoning **and** answer, so a response can come back
  with `content: null` and `finish_reason: "length"`.
- Structured output requires a root object, every property in `required`, and
  `additionalProperties: false`. `toSubqSchema()` normalises Zod output for
  this, and the reply is still re-validated against the Zod schema.

### Selecting a Provider

`apps/server/src/llm/client.ts` → `chooseProvider()`:

1. `LLM_PROVIDER` if set (`gemini`, `anthropic` or `subq`).
2. Otherwise the first key present: Gemini → SubQ → Anthropic.

`config.ts` mirrors this in `activeProvider()`, which `models.ts` uses to pick
model slots (`GEMINI_MODEL`, `ANTHROPIC_MODEL`, `SUBQ_MODEL`, and the `_CHEAP`
variants).

### Adding or Debugging a Provider

1. Implement `LlmProvider` in `apps/server/src/llm/` (lazy client, `listModels`
   returning `[]` on failure, `describeError` never leaking the key).
2. Extend the unions: `provider.ts` (`id`), `config.ts` (`llmProvider`,
   `activeProvider`), `secrets.ts` (`ApiProvider`, `EDITABLE_SETTINGS`,
   `NAMED_API_KEY_KEYS`, `NAMED_API_KEY_ACTIVE_KEYS`, `secretOrigin`), the
   `z.enum` in `routes/settings.ts`, and the web `Provider` type.
3. Add `modelFor()`/`RATES` in `models.ts` and pricing in `usageTracker.ts`.
4. Redact the key in `logger.ts`.
5. Update `.env.example`, `README.md` and this file.

Keys are resolved through `secrets.ts` (named key → saved setting → env), so a
key saved in the UI takes effect after `resetProvider()` without a restart.
Rotate a stuck "search already running"-style lock with the same 409 routine
above; a bad model id shows up as a 404 from `GET /api/models`.
