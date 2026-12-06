# Security and Bug Fixes - Settings Page

This document summarizes the security improvements and bug fixes applied to the settings page based on the security review.

## High-Priority Security Fixes

### 1. Secret Encryption at Rest ✅
**Problem:** Passwords and API keys were stored in plain text in the database, exposing them to SQL injection, database dumps, backups, and DB admin tools.

**Solution:** Implemented AES-256-GCM encryption for all secret values:
- Created `/apps/server/src/lib/encryption.ts` with encryption utilities
- Encryption uses a random IV per value with PBKDF2 key derivation
- Backward compatible: existing plain text values are decrypted on read, new writes are encrypted
- The encryption key is stored in the `SECRET_ENCRYPTION_KEY` environment variable (outside the database)

**How to enable:**
1. Generate an encryption key:
   ```bash
   npx tsx apps/server/scripts/generate-encryption-key.ts
   ```
2. Add the output to your `.env` file:
   ```
   SECRET_ENCRYPTION_KEY=<64-character hex string>
   ```
3. Restart the server

**Important notes:**
- This protects against database leaks and backup compromises, not full host compromise
- Keep the encryption key secure - if lost, encrypted values cannot be decrypted
- Consider not storing Apple/Microsoft passwords at all; use browser profiles or sessions instead

### 2. Fixed Footer Claim About Protection ✅
**Problem:** Footer claimed "same protection as .env", which is false (.env has OS permissions and is not in git/backups).

**Solution:** Updated footer copy to be honest: "Keys are stored in plain text in the settings table of your own Postgres database. This protects against casual access but not against a database leak or backup compromise."

With encryption enabled, the protection level improves significantly.

### 3. Fixed maskSecret for Short Secrets ✅
**Problem:** For a 9-character secret, showing first 4 + last 4 reveals 8 of 9 characters.

**Solution:** Changed threshold from 12 to 16 characters. Secrets under 16 chars now show only dots (`••••`).

### 4. Server Allow-List for PUT /api/settings ✅
**Problem:** Generic endpoint could accept any key name, allowing clients to overwrite arbitrary settings.

**Solution:** The endpoint already had an allow-list check via `isSettingKey()`. Added a comment to make this explicit and ensure it remains.

**Additional security consideration:** This app should only run on localhost. If deployed elsewhere, these endpoints need authentication and CSRF protection.

## Bug Fixes

### 5. Fixed load() Race Condition ✅
**Problem:** Multiple simultaneous actions could trigger multiple fetches. If an older response arrived last, it would overwrite newer data.

**Solution:** Added sequence number with `useRef` to ignore stale responses:
```typescript
const seq = useRef(0);
const load = useCallback(async () => {
  const id = ++seq.current;
  const next = await api<SettingsResponse>('/api/settings');
  if (id === seq.current) setData(next);
}, []);
```

### 6. Fixed WhatWorks Contradiction ✅
**Problem:** Tile could show green dot with "Add an AI key below" (modelReady true but no key), or show "Add an AI key" when a key exists but is invalid.

**Solution:** Split logic to properly handle three states:
- No keys: "Add an AI key below"
- Keys exist but selected key is invalid: "The selected key does not work. Check below."
- Key works: Show key name and model

### 7. Fixed Gmail Copy ✅
**Problem:** Claimed "It can only read mail", but app passwords work for both IMAP and SMTP (full mail access).

**Solution:** Updated copy: "This gives the app full mail access. You can revoke it at any time from the same link."

**Note:** For true least privilege, consider OAuth with `gmail.readonly` scope instead of app passwords.

### 8. Fixed env Row Visibility ✅
**Problem:** Footer said env keys keep working and are labeled, but the env row was hidden as soon as one saved key existed.

**Solution:** Changed `keyRows` to always show env row if it exists, even when saved keys are present.

### 9. Added Retry Button for Load Errors ✅
**Problem:** If initial load failed, user had to reload the browser page to retry.

**Solution:** Added a Retry button that calls `load()` again when clicked.

### 10. Refactored to Config-Driven Cards ✅
**Problem:** Six repeated blocks with non-null assertions, easy to break during edits.

**Solution:** Created `SECRET_CARDS` configuration array and map over it instead of repeating code. Eliminates non-null assertions and makes adding new secret cards easier.

### 11. Moved UI Copy to Separate File ✅
**Problem:** Long JSX paragraphs in the page file made logic hard to read and review.

**Solution:** Created `/apps/web/app/settings/copy.tsx` with `APPLE_COPY`, `MICROSOFT_COPY`, and `FOOTER_COPY`. Copy is now in one place for easier review and updates.

## Files Modified

### Server-side
- `/apps/server/src/lib/encryption.ts` (new) - Encryption utilities
- `/apps/server/src/lib/secrets.ts` - Added encryption support for all secret operations
- `/apps/server/src/routes/settings.ts` - Imported encryption utilities, added allow-list comment
- `/apps/server/scripts/generate-encryption-key.ts` (new) - Utility to generate encryption keys

### Client-side
- `/apps/web/app/settings/page.tsx` - Multiple bug fixes and refactoring
- `/apps/web/app/settings/utils.ts` - Fixed env row visibility
- `/apps/web/app/settings/copy.tsx` (new) - Centralized UI copy
- `/apps/web/app/settings/settings.module.css` - Added retry button styles

## Testing Recommendations

1. **Encryption:**
   - Generate and set `SECRET_ENCRYPTION_KEY`
   - Save a secret setting
   - Verify it's encrypted in the database (starts with `enc:`)
   - Restart server and verify it decrypts correctly
   - Test without the key set (should still work with plain text values)

2. **Masking:**
   - Test with short secrets (<16 chars) - should show only dots
   - Test with long secrets - should show first 2 and last 2 chars

3. **Race condition:**
   - Trigger multiple actions quickly (save, activate, remove)
   - Verify UI doesn't flicker or show stale state

4. **WhatWorks tile:**
   - Test with no keys
   - Test with an invalid key
   - Test with a valid key
   - Verify text is correct in all cases

5. **Env row:**
   - Set a key in .env
   - Add a saved key via UI
   - Verify both rows are visible

## Future Improvements (Not Implemented)

The following improvements were identified but not implemented in this round:

1. **Typed server response:** Server could return a typed list of "secret fields" with metadata, making the client a simple loop instead of hardcoding key names.

2. **Health state tracking:** Store last check time for Firecrawl and AI keys, so tiles can show when verification last happened rather than just "connected".

3. **Optimistic updates:** Return updated resource from mutations to patch local state instead of refetching entire page (would require more substantial refactoring).

4. **OAuth for Gmail:** Replace app passwords with OAuth using `gmail.readonly` scope for true least privilege.

5. **Split SecretSettingCard:** Component has ~15 props - could be split by behavior or options grouped in a single `behavior` object.

6. **Memoization:** Wrap `byKey`, `rows`, and `inUse` in `useMemo` if the lists grow significantly.

7. **Apple/Microsoft passwords:** Consider not storing these at all; use browser profiles or sessions instead (footer already mentions "Trust" and "Stay signed in").
