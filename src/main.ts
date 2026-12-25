import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { buildApp } from './api/app.js';
import { readConfig } from './config.js';
import { openDatabase } from './db/index.js';
import { openQueue } from './queue/queue.js';
import { startBuiltInReceivers } from './sending/built-in.js';
import { createSender } from './sending/send.js';
import { startWorker } from './worker/worker.js';

// node main.js api | worker | all
// A paid setup runs the API and several workers apart. "all" puts both in one
// program for development and for the free demo.
const role = process.argv[2] ?? 'all';
if (!['api', 'worker', 'all'].includes(role)) {
  throw new Error('Use api, worker or all');
}

const config = readConfig();
const log = pino({ redact: ['req.headers.authorization', 'req.headers.cookie'] });
const db = openDatabase(config.DATABASE_URL);
const queue = await openQueue(config.REDIS_URL, config.QUEUE_PREFIX);
const parts = {
  db,
  queue,
  encryptionKey: config.ENCRYPTION_KEY,
  localTestReceiver: config.LOCAL_TEST_RECEIVER,
};

// The same place from src/ during development and from dist/ afterwards.
const pages = fileURLToPath(new URL('../dist/web', import.meta.url));
const app =
  role === 'worker'
    ? undefined
    : buildApp({
        ...parts,
        waits: config.RETRY_WAITS_SECONDS,
        requestsPerMinute: config.API_REQUESTS_PER_MINUTE,
        demoEnabled: config.DEMO_ENABLED,
        secureCookies: config.NODE_ENV === 'production',
        visitorAddressHeader: config.VISITOR_ADDRESS_HEADER,
        pagesFolder: existsSync(pages) ? pages : undefined,
        logger: log,
      });
await app?.listen({ host: config.HOST, port: config.PORT });

const receivers =
  role !== 'api' && config.DEMO_ENABLED ? await startBuiltInReceivers() : undefined;
const sender = createSender({
  builtInOrigin: receivers?.origin,
  localTestReceiver: config.LOCAL_TEST_RECEIVER,
  timeoutMs: config.ATTEMPT_TIMEOUT_SECONDS * 1000,
});
const worker =
  role === 'api'
    ? undefined
    : startWorker({
        ...parts,
        sender,
        log,
        concurrency: config.WORKER_CONCURRENCY,
        loanMs: config.LOAN_SECONDS * 1000,
        sweepMs: config.SWEEP_SECONDS * 1000,
        ...(config.RETRY_WAITS_SECONDS ? { waits: config.RETRY_WAITS_SECONDS } : {}),
      });
log.info({ role }, 'Retrybell is running');

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  log.info('Stopping. Running attempts may finish first.');
  await Promise.all([app?.close(), worker?.stop()]);
  await sender.close();
  receivers?.close();
  queue.close();
  await db.destroy();
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
