import { createApp } from './app/createApp.js';
import { prepareRuntime, startBackgroundWork } from './app/startup.js';
import { config } from './lib/config.js';
import { logger } from './lib/logger.js';

const app = await createApp();
await prepareRuntime();

await app.listen({ port: config.port, host: '0.0.0.0' });
logger.info({ port: config.port }, 'API server listening');
startBackgroundWork();
