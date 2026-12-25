import { randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { buildApp } from '../src/api/app.js';
import { openDatabase } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { openQueue } from '../src/queue/queue.js';
import { createSenderAccount } from '../src/senders.js';
import { startBuiltInReceivers } from '../src/sending/built-in.js';
import { createSender } from '../src/sending/send.js';
import { startWorker } from '../src/worker/worker.js';

export const DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://retrybell:retrybell_dev@127.0.0.1:5441/retrybell_test';
export const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6391/1';

export const silent = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** Real PostgreSQL and Redis. Each test file gets its own corner of both. */
export async function openStores() {
  const name = `t_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${name}`);
  const options = `-c search_path=${name}`;
  await migrate(DATABASE_URL, { options });
  const db = openDatabase(DATABASE_URL, { options });
  const queue = await openQueue(REDIS_URL, name);
  return {
    db,
    queue,
    migrateAgain: () => migrate(DATABASE_URL, { options }),
    name,
    async close() {
      await queue.forgetEverything().catch(() => undefined);
      queue.close();
      await db.destroy();
      await admin.query(`DROP SCHEMA ${name} CASCADE`);
      await admin.end();
    },
  };
}

export interface Received {
  headers: IncomingHttpHeaders;
  body: string;
}

/** A receiver on this computer that remembers what it was sent. */
export async function startReceiver(
  answer: (response: ServerResponse, request: Received) => void = (r) => r.end('ok'),
) {
  const received: Received[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (part: string) => (body += part));
    request.on('end', () => {
      const item = { headers: request.headers, body };
      received.push(item);
      answer(response, item);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    received,
    origin: `http://127.0.0.1:${port}`,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** The whole product: API, queue and worker, allowed to call one receiver. */
export async function startProduct(localTestReceiver?: string) {
  const stores = await openStores();
  const encryptionKey = randomBytes(32);
  const receivers = await startBuiltInReceivers(300);
  const app = buildApp({
    ...stores,
    encryptionKey,
    localTestReceiver,
    demoEnabled: true,
    visitorAddressHeader: 'x-test-visitor',
    // Names in tests lead to a fixed public address, or to a private one.
    resolve: async (name) =>
      name.startsWith('private.') ? ['93.184.215.14', '10.0.0.5'] : ['93.184.215.14'],
  });
  const sender = createSender({ localTestReceiver, builtInOrigin: receivers.origin });
  const workerParts = { ...stores, sender, encryptionKey, log: silent, concurrency: 5 };

  async function account(name: string) {
    const { senderId, apiKey } = await createSenderAccount(stores.db, name);
    const call = async (
      method: 'GET' | 'POST' | 'DELETE',
      url: string,
      payload?: object,
      extra: Record<string, string> = {},
    ) => {
      const reply = await app.inject({
        method,
        url: `/v1${url}`,
        headers: { authorization: `Bearer ${apiKey}`, ...extra },
        ...(payload ? { payload } : {}),
      });
      return {
        status: reply.statusCode,
        headers: reply.headers,
        body: reply.body ? reply.json() : undefined,
      };
    };
    return { senderId, apiKey, call };
  }

  return {
    ...stores,
    app,
    encryptionKey,
    workerParts,
    account,
    startWorker: () => startWorker(workerParts),
    async close() {
      await app.close();
      await sender.close();
      receivers.close();
      await stores.close();
    },
  };
}

export async function until<T>(
  read: () => Promise<T | false | undefined>,
  forMs = 8_000,
): Promise<T> {
  const end = Date.now() + forMs;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error('This did not happen in time');
}
