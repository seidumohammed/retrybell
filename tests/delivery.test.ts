import { Webhook } from 'standardwebhooks';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { deliver } from '../src/worker/worker.js';
import { startProduct, startReceiver, until } from './helpers.js';

let receiver: Awaited<ReturnType<typeof startReceiver>>;
let product: Awaited<ReturnType<typeof startProduct>>;
let account: Awaited<ReturnType<typeof product.account>>;
let answer: Parameters<typeof startReceiver>[0];

beforeAll(async () => {
  receiver = await startReceiver((response, request) => answer!(response, request));
  product = await startProduct(receiver.origin);
  account = await product.account('Loftbook');
});
afterAll(async () => {
  await product.close();
  receiver.close();
});
beforeEach(() => {
  receiver.received.length = 0;
  answer = (response) => response.end('thank you');
});

async function newEndpoint() {
  const customer = (await account.call('POST', '/customers', { name: 'Studio Nine' }))
    .body;
  const endpoint = (
    await account.call('POST', `/customers/${customer.id}/endpoints`, {
      url: `${receiver.origin}/hooks`,
    })
  ).body;
  return { customer, endpoint };
}

async function sendEvent(customerId: string, data = {}) {
  const { body } = await account.call('POST', '/events', {
    customerId,
    type: 'booking.confirmed',
    data,
  });
  const [delivery] = (await account.call('GET', `/events/${body.id}`)).body.deliveries;
  return { eventId: body.id as string, deliveryId: delivery.id as string };
}

const itemOf = (id: string, endpointId: string) => ({
  id,
  endpointId,
  senderId: account.senderId,
});

const finished = (deliveryId: string) =>
  until(async () => {
    const { body } = await account.call('GET', `/deliveries/${deliveryId}`);
    return body.finishedAt && body;
  });

const attempted = (deliveryId: string) =>
  until(async () => {
    const { body } = await account.call('GET', `/deliveries/${deliveryId}`);
    return body.attempts.length > 0 && body;
  });

describe('with a running worker', () => {
  let worker: ReturnType<typeof product.startWorker>;
  beforeEach(() => void (worker = product.startWorker()));
  afterEach(() => worker.stop());

  it('delivers a signed event from the API to the receiver', async () => {
    const { customer, endpoint } = await newEndpoint();
    const { eventId, deliveryId } = await sendEvent(customer.id, { room: 'Höfn ✓' });
    expect(await finished(deliveryId)).toMatchObject({
      status: 'delivered',
      attempts: [
        { number: 1, result: 'delivered', statusCode: 200, reply: 'thank you' },
      ],
    });
    expect(receiver.received).toHaveLength(1);
    const { headers, body } = receiver.received[0]!;
    expect(headers['webhook-id']).toBe(eventId);
    expect(headers['content-type']).toBe('application/json');
    const checked = new Webhook(endpoint.secret).verify(
      body,
      headers as Record<string, string>,
    );
    expect(checked).toMatchObject({
      type: 'booking.confirmed',
      data: { room: 'Höfn ✓' },
    });
  });

  it('records why an attempt failed, and waits to try again', async () => {
    answer = (response) => response.writeHead(503).end('closed for cleaning');
    const { customer } = await newEndpoint();
    const { deliveryId } = await sendEvent(customer.id);
    expect(await attempted(deliveryId)).toMatchObject({
      status: 'waiting',
      attempts: [
        { result: 'bad_reply', statusCode: 503, reply: 'closed for cleaning' },
      ],
    });
  });

  it('delivers many events once each', async () => {
    const { customer } = await newEndpoint();
    const sent = await Promise.all(
      Array.from({ length: 40 }, (_, i) => sendEvent(customer.id, { i })),
    );
    await Promise.all(sent.map((item) => finished(item.deliveryId)));
    // A retry from the test before may arrive here too, so look only at ours.
    const ours = sent.map((item) => item.eventId);
    const ids = receiver.received
      .map((item) => String(item.headers['webhook-id']))
      .filter((id) => ours.includes(id));
    expect(ids.sort()).toEqual(ours.sort());
  });
});

describe('without a running worker', () => {
  it('cancels waiting deliveries when the endpoint is deleted', async () => {
    const { customer, endpoint } = await newEndpoint();
    const { deliveryId } = await sendEvent(customer.id);
    expect((await account.call('DELETE', `/endpoints/${endpoint.id}`)).status).toBe(
      204,
    );
    await deliver(product.workerParts, itemOf(deliveryId, endpoint.id));
    expect(await finished(deliveryId)).toMatchObject({
      status: 'cancelled',
      attempts: [],
    });
    expect(receiver.received).toHaveLength(0);
  });

  it('sends once when the same delivery is taken five times', async () => {
    const { customer, endpoint } = await newEndpoint();
    const { deliveryId } = await sendEvent(customer.id);
    await Promise.all(
      Array.from({ length: 5 }, () =>
        deliver(product.workerParts, itemOf(deliveryId, endpoint.id)),
      ),
    );
    expect(receiver.received).toHaveLength(1);
  });

  it('checks the address again when sending, not only when saving', async () => {
    const { customer, endpoint } = await newEndpoint();
    await product.db
      .updateTable('endpoints')
      .set({ url: 'https://169.254.169.254/latest/meta-data/' })
      .where('id', '=', endpoint.id)
      .execute();
    const { deliveryId } = await sendEvent(customer.id);
    await deliver(product.workerParts, itemOf(deliveryId, endpoint.id));
    expect(await attempted(deliveryId)).toMatchObject({
      status: 'waiting',
      attempts: [{ result: 'address_refused', statusCode: null }],
    });
  });

  it('lets a running attempt finish when the worker stops', async () => {
    let reached = false;
    answer = (response) => {
      reached = true;
      setTimeout(() => response.end('slow but fine'), 400);
    };
    const { customer } = await newEndpoint();
    const { deliveryId } = await sendEvent(customer.id);
    const worker = product.startWorker();
    await until(async () => reached);
    await worker.stop();
    const { body } = await account.call('GET', `/deliveries/${deliveryId}`);
    expect(body.status).toBe('delivered');
  });
});
