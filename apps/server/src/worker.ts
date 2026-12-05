import { acquireWorker, renewWorker, releaseWorker } from './automation/workerLease.js';
import { pumpQueue, recoverInterruptedRuns } from './engine/queue.js';
import { logger } from './lib/logger.js';

const QUEUE_PUMP_INTERVAL = 5000; // Pump queue every 5 seconds
const WORKER_RENEW_INTERVAL = 30000; // Renew worker lease every 30 seconds (TTL is 60s)

let running = true;

async function acquireWithRetry(maxMs = 70_000): Promise<boolean> {
  const end = Date.now() + maxMs;
  while (Date.now() < end) {
    if (await acquireWorker()) return true;
    await new Promise((r) => setTimeout(r, 5000));
  }
  return false;
}

async function main() {
  logger.info('[worker] Starting application worker');

  // Acquire worker lease with retry
  if (!(await acquireWithRetry())) {
    logger.error('[worker] Could not acquire worker lease');
    process.exit(1);
  }
  logger.info('[worker] Worker lease acquired');

  // Recover any interrupted runs from previous worker
  const recovered = await recoverInterruptedRuns();
  logger.info({ recovered }, '[worker] Recovered interrupted runs');

  // Set up graceful shutdown
  process.on('SIGTERM', async () => {
    logger.info('[worker] SIGTERM received, shutting down gracefully');
    running = false;
    await releaseWorker();
    process.exit(0);
  });

  process.on('SIGINT', async () => {
    logger.info('[worker] SIGINT received, shutting down gracefully');
    running = false;
    await releaseWorker();
    process.exit(0);
  });

  // Start background loops
  const queuePumpTimer = setInterval(async () => {
    if (!running) return;
    try {
      await pumpQueue();
    } catch (error) {
      logger.error({ error }, '[worker] Queue pump failed');
    }
  }, QUEUE_PUMP_INTERVAL);

  const workerRenewTimer = setInterval(async () => {
    if (!running) return;
    try {
      const renewed = await renewWorker();
      if (!renewed) {
        logger.error('[worker] Failed to renew worker lease - shutting down');
        running = false;
        clearInterval(queuePumpTimer);
        clearInterval(workerRenewTimer);
        process.exit(1);
      }
    } catch (error) {
      logger.error({ error }, '[worker] Worker lease renewal failed');
    }
  }, WORKER_RENEW_INTERVAL);

  logger.info('[worker] Worker started - pumping queue every 5s, renewing lease every 30s');

  // Keep the process alive
  await new Promise<void>((resolve) => {
    const checkInterval = setInterval(() => {
      if (!running) {
        clearInterval(checkInterval);
        clearInterval(queuePumpTimer);
        clearInterval(workerRenewTimer);
        resolve();
      }
    }, 1000);
  });

  await releaseWorker();
  logger.info('[worker] Worker stopped');
}

main().catch((error) => {
  logger.error({ error }, '[worker] Worker failed to start');
  process.exit(1);
});
