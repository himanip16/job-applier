import { createApp } from './app/createApp.js';
import { prepareRuntime, startBackgroundWork } from './app/startup.js';
import { config } from './lib/config.js';
import { logger } from './lib/logger.js';
import { stopScheduler } from './lib/scheduler.js';

if (!config.databaseUrl.trim()) {
  logger.fatal('DATABASE_URL is required. Set it in the repository root .env or export it before starting the API.');
  process.exit(1);
}

const app = await createApp();
await prepareRuntime();

let stopWorker = () => {};
app.addHook('onClose', async () => {
  stopWorker();
  stopScheduler();
});
await app.listen({ port: config.port, host: '0.0.0.0' });
logger.info({ port: config.port }, 'API server listening');
stopWorker = startBackgroundWork();
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    stopWorker();
    stopScheduler();
    process.exit(0);
  });
}
