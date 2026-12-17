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
