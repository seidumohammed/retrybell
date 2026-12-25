import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  DATABASE_URL,
  REDIS_URL,
  startProduct,
  startReceiver,
  until,
} from './helpers.js';

// The claim of this project, tested with real programs: kill workers without
// warning, empty Redis, and everything that was accepted still arrives.

const EVENTS = 200;
const CONCURRENCY = 5;

let receiver: Awaited<ReturnType<typeof startReceiver>>;
let product: Awaited<ReturnType<typeof startProduct>>;
const programs: ChildProcess[] = [];

beforeAll(async () => {
  // Compiled code starts faster, and it is what runs in production.
  execFileSync(process.execPath, [
    'node_modules/typescript/bin/tsc',
    '-p',
    'tsconfig.build.json',
  ]);
  receiver = await startReceiver((response) =>
    setTimeout(() => response.end('ok'), 40),
  );
  product = await startProduct(receiver.origin);
}, 150_000); // Compiling can be slow on a busy computer.
afterAll(async () => {
  for (const program of programs) program.kill('SIGKILL');
  await product?.close();
  receiver?.close();
});

async function startWorkerProgram() {
  const url = new URL(DATABASE_URL);
  url.searchParams.set('options', `-c search_path=${product.name}`);
  const program = spawn(process.execPath, ['dist/main.js', 'worker'], {
    env: {
      ...process.env,
      NODE_ENV: 'development',
      DATABASE_URL: url.href,
      REDIS_URL,
      QUEUE_PREFIX: product.name,
      ENCRYPTION_KEY: product.encryptionKey.toString('base64'),
      LOCAL_TEST_RECEIVER: receiver.origin,
      WORKER_CONCURRENCY: String(CONCURRENCY),
      ATTEMPT_TIMEOUT_SECONDS: '1',
      LOAN_SECONDS: '3',
      SWEEP_SECONDS: '1',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  programs.push(program);
  let output = '';
  program.stdout!.on('data', (part: Buffer) => (output += part.toString()));
  await until(async () => output.includes('Retrybell is running'), 60_000);
  return program;
}

const kill = (program: ChildProcess) =>
  new Promise<void>((done) => {
    program.once('exit', () => done());
    program.kill('SIGKILL');
  });

it('loses nothing when workers are killed and Redis is emptied', async () => {
  const account = await product.account('Loftbook');
  const customer = (await account.call('POST', '/customers', { name: 'Hall' })).body;
  await account.call('POST', `/customers/${customer.id}/endpoints`, {
    url: `${receiver.origin}/hooks`,
  });
  const accepted: string[] = [];
  const send = async (count: number) => {
    for (let i = 0; i < count; i += 1) {
      const { status, body } = await account.call('POST', '/events', {
        customerId: customer.id,
        type: 'a.b',
        data: { i },
      });
      expect(status).toBe(202);
      accepted.push(body.id);
    }
  };
  // Count what the receiver saw, not what our own records claim.
  const arrived = () => receiver.received.map((item) => item.headers['webhook-id']);

  // The third is the only one that survives.
  const [first, second] = await Promise.all([
    startWorkerProgram(),
    startWorkerProgram(),
    startWorkerProgram(),
  ]);
  const sending = send(EVENTS);
  await until(async () => arrived().length >= EVENTS / 5, 30_000);
  await kill(first);
  await until(async () => arrived().length >= EVENTS / 3, 30_000);
  await product.queue.forgetEverything();
  await until(async () => arrived().length >= EVENTS / 2, 30_000);
  await kill(second);
  await sending;
  const seenBefore = arrived().length;
  expect(new Set(arrived()).size).toBeLessThan(EVENTS); // The crash came mid-run.

  await until(async () => {
    const { rows } = await sql<{ left: number }>`
      SELECT count(*)::int AS left FROM deliveries WHERE finished_at IS NULL
    `.execute(product.db);
    return rows[0]!.left === 0;
  }, 60_000);

  const missing = accepted.filter((id) => !arrived().includes(id));
  const repeats = arrived().length - new Set(arrived()).size;
  console.log(
    `${accepted.length} accepted, ${seenBefore} seen before the last crash, ` +
      `${missing.length} missing, ${repeats} sent twice`,
  );
  expect(missing).toEqual([]);
  // Only messages that were in the air during a crash may arrive twice.
  expect(repeats).toBeLessThanOrEqual(2 * CONCURRENCY);
  const attempts = await product.db.selectFrom('attempts').select('result').execute();
  expect(attempts.some((a) => a.result === 'interrupted')).toBe(true);
}, 170_000);
