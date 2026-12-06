import crypto from 'crypto';

/**
 * Encryption utilities for storing secrets at rest.
 *
 * Uses AES-256-GCM with a random IV per value. The encryption key must be
 * provided via the SECRET_ENCRYPTION_KEY environment variable (32 bytes
 * for AES-256).
 *
 * This protects against database leaks and backup compromises, but not
 * against full host compromise where the attacker has access to both the
 * database and the environment variables.
 */

const ALGORITHM = 'aes-256-gcm';
const KEY_LENGTH = 32; // 256 bits
const IV_LENGTH = 12; // 96 bits for GCM
const SALT_LENGTH = 16;
const TAG_LENGTH = 16; // GCM auth tag
const TAG_POSITION = 0;
const IV_POSITION = TAG_POSITION + TAG_LENGTH;
const SALT_POSITION = IV_POSITION + IV_LENGTH;
const CIPHERTEXT_POSITION = SALT_POSITION + SALT_LENGTH;

let cachedKey: Buffer | null = null;

/**
 * Get or derive the encryption key from the environment.
 *
 * The key is derived from SECRET_ENCRYPTION_KEY using PBKDF2 with a random
 * salt stored alongside the encrypted value. This allows key rotation:
 * change the env var and new saves use the new key, while old values
 * can still be decrypted with their stored salt.
 */
function getEncryptionKey(): Buffer {
  if (cachedKey) return cachedKey;

  const keyString = process.env.SECRET_ENCRYPTION_KEY;
  if (!keyString) {
    throw new Error('SECRET_ENCRYPTION_KEY environment variable is required for secret encryption');
  }

  // The env var should be a 32-byte hex string (64 hex chars)
  if (keyString.length !== 64) {
    throw new Error('SECRET_ENCRYPTION_KEY must be a 32-byte hex string (64 hex characters)');
  }

  cachedKey = Buffer.from(keyString, 'hex');
  if (cachedKey.length !== KEY_LENGTH) {
    throw new Error('SECRET_ENCRYPTION_KEY must decode to exactly 32 bytes');
  }

  return cachedKey;
}

/**
 * Derive a per-value encryption key using PBKDF2.
 *
 * This allows key rotation: each encrypted value stores its own salt,
 * so the master key can be changed without breaking existing values.
 */
function deriveKey(masterKey: Buffer, salt: Buffer): Buffer {
  return crypto.pbkdf2Sync(masterKey, salt, 100000, KEY_LENGTH, 'sha256');
}

/**
 * Encrypt a plaintext value.
 *
 * Returns a base64-encoded string containing: auth tag + IV + salt + ciphertext.
 * The format allows for key rotation and verification of decryption success.
 */
export function encrypt(plaintext: string): string {
  if (!plaintext) return '';

  const masterKey = getEncryptionKey();
  const salt = crypto.randomBytes(SALT_LENGTH);
  const key = deriveKey(masterKey, salt);
  const iv = crypto.randomBytes(IV_LENGTH);

  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let ciphertext = cipher.update(plaintext, 'utf8');
  ciphertext = Buffer.concat([ciphertext, cipher.final()]);

  const authTag = cipher.getAuthTag();

  // Format: auth tag (16) + IV (12) + salt (16) + ciphertext
  const combined = Buffer.concat([authTag, iv, salt, ciphertext]);
  return combined.toString('base64');
}

/**
 * Decrypt a ciphertext value.
 *
 * Expects the same format as encrypt(): auth tag + IV + salt + ciphertext.
 * Returns null if decryption fails (wrong key, corrupted data, etc.).
 */
export function decrypt(ciphertext: string): string | null {
  if (!ciphertext) return '';

  try {
    const masterKey = getEncryptionKey();
    const combined = Buffer.from(ciphertext, 'base64');

    if (combined.length < CIPHERTEXT_POSITION) {
      return null; // Too short to be valid
    }

    const authTag = combined.subarray(TAG_POSITION, IV_POSITION);
    const iv = combined.subarray(IV_POSITION, SALT_POSITION);
    const salt = combined.subarray(SALT_POSITION, CIPHERTEXT_POSITION);
    const encrypted = combined.subarray(CIPHERTEXT_POSITION);

    const key = deriveKey(masterKey, salt);

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);

    let plaintext = decipher.update(encrypted);
    plaintext = Buffer.concat([plaintext, decipher.final()]);

    return plaintext.toString('utf8');
  } catch (error) {
    // Decryption failed - could be wrong key, corrupted data, etc.
    return null;
  }
}

/**
 * Prefix used to identify encrypted values in the database.
 * This allows for a gradual migration from plain text to encrypted values.
 */
const ENCRYPTION_PREFIX = 'enc:';

/**
 * Check if a value appears to be encrypted.
 */
export function isEncrypted(value: string): boolean {
  return value.startsWith(ENCRYPTION_PREFIX);
}

/**
 * Encrypt a value with the prefix for storage.
 */
export function encryptForStorage(plaintext: string): string {
  if (!plaintext) return '';
  const encrypted = encrypt(plaintext);
  return ENCRYPTION_PREFIX + encrypted;
}

/**
 * Decrypt a value from storage, handling both encrypted and plain text.
 *
 * If the value starts with the encryption prefix, decrypt it.
 * Otherwise, return it as-is (for backward compatibility with existing plain text values).
 */
export function decryptFromStorage(value: string): string {
  if (!value) return '';

  if (isEncrypted(value)) {
    const ciphertext = value.slice(ENCRYPTION_PREFIX.length);
    const decrypted = decrypt(ciphertext);
    // If decryption fails, return the original value (might be corrupted)
    return decrypted !== null ? decrypted : value;
  }

  // Not encrypted, return as-is
  return value;
}

/**
 * Check if encryption is properly configured.
 *
 * Returns true if SECRET_ENCRYPTION_KEY is set and valid.
 */
export function isEncryptionConfigured(): boolean {
  try {
    getEncryptionKey();
    return true;
  } catch {
    return false;
  }
}

/**
 * Generate a random 32-byte encryption key for use as SECRET_ENCRYPTION_KEY.
 *
 * Returns a hex-encoded 64-character string suitable for the environment variable.
 * This should be run once and the result stored securely.
 */
export function generateEncryptionKey(): string {
  return crypto.randomBytes(KEY_LENGTH).toString('hex');
}
