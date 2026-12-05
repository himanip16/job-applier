import { startApplicationWorker } from './automation/workerRuntime.js';
import { loadSettings } from './lib/secrets.js';
import { logger } from './lib/logger.js';

// The API starts the same runtime. The database lease elects one owner.
await loadSettings();
const stop = startApplicationWorker();
logger.info('[worker] Waiting for application worker ownership');

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    stop();
    process.exit(0);
  });
}
