import 'dotenv/config';
import { config } from 'dotenv';
import { fileURLToPath } from 'node:url';

// The workspace command starts in apps/server, while setup uses the root .env.
// Keep shell variables and an explicitly selected dotenv file authoritative.
if (!process.env.DOTENV_CONFIG_PATH) {
  config({ path: fileURLToPath(new URL('../../../../.env', import.meta.url)) });
}
