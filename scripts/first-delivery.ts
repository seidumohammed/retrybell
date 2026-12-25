// See stage 1 working from outside, through the real API.
//
//   npm run dev               in one terminal
//   npm run first-delivery    in another
//
// It starts a test receiver, sends one event, checks the signature with the
// public Standard Webhooks library, then tries addresses that must be refused.

import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { Webhook } from 'standardwebhooks';
import { readConfig } from '../src/config.js';
import { openDatabase } from '../src/db/index.js';
import { createSenderAccount } from '../src/senders.js';

const config = readConfig();
if (!config.LOCAL_TEST_RECEIVER) throw new Error('Set LOCAL_TEST_RECEIVER in .env');
const db = openDatabase(config.DATABASE_URL);
const { apiKey } = await createSenderAccount(db, 'Loftbook (walk-through)');
await db.destroy();

// Only the fields this script reads.
interface Reply {
  id: string;
  secret: string;
  status: string;
  finishedAt: string | null;
  attempts: object[];
  deliveries: { id: string }[];
  error?: { message: string };
}

async function call(method: string, path: string, body?: object) {
  const reply = await fetch(`http://${config.HOST}:${config.PORT}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: reply.status, body: (await reply.json()) as Reply };
}

let secret = '';
const receiver = createServer((request, response) => {
  let body = '';
  request.on('data', (part) => (body += part));
  request.on('end', () => {
    try {
      new Webhook(secret).verify(body, request.headers as Record<string, string>);
      console.log(
        `   Receiver got ${request.headers['webhook-id']}. Signature is good.`,
      );
      console.log(`   ${body}`);
      response.end('Thank you');
    } catch {
      console.log('   Receiver got a message with a BAD signature');
      response.writeHead(400).end('Bad signature');
    }
  });
});
await new Promise<void>((done) =>
  receiver.listen(Number(new URL(config.LOCAL_TEST_RECEIVER!).port), '127.0.0.1', done),
);

console.log('1. Add a customer and an endpoint');
const customer = await call('POST', '/customers', { name: 'Harbour Rooms' });
const endpoints = `/customers/${customer.body.id}/endpoints`;
const endpoint = await call('POST', endpoints, {
  url: `${config.LOCAL_TEST_RECEIVER}/hooks`,
  eventTypes: ['booking.confirmed'],
});
secret = endpoint.body.secret;

console.log('2. Send one event');
const event = await call('POST', '/events', {
  customerId: customer.body.id,
  type: 'booking.confirmed',
  data: { bookingId: 'booking_1042', room: 'Pier Studio', guests: 4 },
});
console.log(`   API answered ${event.status}`, event.body);

console.log('3. Read the record');
let delivery: Reply | undefined;
for (let i = 0; i < 50 && !delivery?.finishedAt; i += 1) {
  await sleep(100);
  const { body } = await call('GET', `/events/${event.body.id}`);
  delivery = (await call('GET', `/deliveries/${body.deliveries[0]!.id}`)).body;
}
console.log(`   ${delivery?.status}`, delivery?.attempts);

console.log('4. Try addresses that must be refused');
let allRefused = true;
for (const url of [
  'http://example.com/',
  'https://localhost/',
  'https://2130706433/',
  'https://[::ffff:10.0.0.1]/',
  'https://169.254.169.254/latest/meta-data/',
]) {
  const { status, body } = await call('POST', endpoints, { url });
  allRefused &&= status === 422;
  console.log(`   ${status} ${url}  ${body.error?.message ?? 'ACCEPTED'}`);
}

receiver.closeAllConnections();
receiver.close();
const good = delivery?.status === 'delivered' && allRefused;
console.log(good ? 'Everything worked.' : 'Something is wrong.');
process.exitCode = good ? 0 : 1;
