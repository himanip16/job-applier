#!/usr/bin/env tsx
/**
 * Generate a random encryption key for SECRET_ENCRYPTION_KEY.
 *
 * Run this script to generate a new key:
 *   npx tsx scripts/generate-encryption-key.ts
 *
 * Add the output to your .env file:
 *   SECRET_ENCRYPTION_KEY=<output from this script>
 *
 * IMPORTANT: Store this key securely. If you lose it, you will not be able
 * to decrypt encrypted values in your database.
 */

import { generateEncryptionKey } from '../src/lib/encryption.js';

const key = generateEncryptionKey();
console.log('SECRET_ENCRYPTION_KEY=' + key);
console.log('\nAdd this to your .env file to enable secret encryption.');
console.log('WARNING: Keep this key secure. If lost, encrypted values cannot be decrypted.');
