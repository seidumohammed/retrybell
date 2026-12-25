import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp, ENDPOINTS_PER_CUSTOMER } from '../src/api/app.js';
import { startProduct } from './helpers.js';

let product: Awaited<ReturnType<typeof startProduct>>;
type Account = Awaited<ReturnType<typeof product.account>>;
let loftbook: Account;
let other: Account;

beforeAll(async () => {
  product = await startProduct();
  loftbook = await product.account('Loftbook');
  other = await product.account('Tidy Tickets');
});
afterAll(() => product.close());

async function customerWithEndpoint(account: Account, eventTypes: string[] = []) {
  const customer = (await account.call('POST', '/customers', { name: 'Harbour Rooms' }))
    .body;
  const endpoint = (
    await account.call('POST', `/customers/${customer.id}/endpoints`, {
      url: 'https://harbour.example/hooks',
      eventTypes,
    })
  ).body;
  return { customer, endpoint };
}

describe('API keys', () => {
  it.each([undefined, 'Bearer nonsense', `Bearer rbk_${'a'.repeat(43)}`, 'Basic abc'])(
    'refuses %s',
    async (authorization) => {
      const reply = await product.app.inject({
        url: '/v1/customers',
        headers: authorization ? { authorization } : {},
      });
      expect(reply.statusCode).toBe(401);
    },
  );

  it('stops working when revoked, and is never stored', async () => {
    const account = await product.account('Short Stay');
    expect((await account.call('GET', '/customers')).status).toBe(200);
    const rows = await product.db.selectFrom('api_keys').selectAll().execute();
    expect(JSON.stringify(rows)).not.toContain(account.apiKey);
    await product.db
      .updateTable('api_keys')
      .set({ revoked_at: new Date() })
      .where('sender_id', '=', account.senderId)
      .execute();
    expect((await account.call('GET', '/customers')).status).toBe(401);
  });
});

describe('endpoints', () => {
  it('shows the secret once and stores it encrypted', async () => {
    const { customer, endpoint } = await customerWithEndpoint(loftbook);
    expect(endpoint.secret).toMatch(/^whsec_/);
    const list = await loftbook.call('GET', `/customers/${customer.id}/endpoints`);
    expect(list.body.items).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain('secret');
    const rows = await product.db.selectFrom('endpoints').selectAll().execute();
    expect(JSON.stringify(rows)).not.toContain(endpoint.secret.slice(6));
  });

  it.each([
    ['http://harbour.example/', 'address_refused'],
    ['https://127.0.0.1/', 'address_refused'],
    ['https://169.254.169.254/latest/meta-data/', 'address_refused'],
    ['https://private.example/', 'address_refused'],
  ])('refuses %s', async (url, code) => {
    const { customer } = await customerWithEndpoint(loftbook);
    const reply = await loftbook.call('POST', `/customers/${customer.id}/endpoints`, {
      url,
    });
    expect(reply).toMatchObject({ status: 422, body: { error: { code } } });
  });

  it('holds the limit when requests arrive together', async () => {
    const { customer } = await customerWithEndpoint(loftbook);
    const replies = await Promise.all(
      Array.from({ length: ENDPOINTS_PER_CUSTOMER + 4 }, () =>
        loftbook.call('POST', `/customers/${customer.id}/endpoints`, {
          url: 'https://harbour.example/',
        }),
      ),
    );
    // Shows an overloaded computer for what it is, and not as a broken limit.
    expect(replies.filter((reply) => reply.status >= 500)).toEqual([]);
    const made = replies.filter((reply) => reply.status === 201).length;
    expect(made).toBe(ENDPOINTS_PER_CUSTOMER - 1); // One existed already.
    expect(replies.filter((reply) => reply.status === 409)).toHaveLength(5);
  });
});

describe('events', () => {
  it('goes to endpoints that asked for its type', async () => {
    const { customer } = await customerWithEndpoint(loftbook, ['booking.moved']);
    await loftbook.call('POST', `/customers/${customer.id}/endpoints`, {
      url: 'https://all.example/',
    });
    const send = (type: string) =>
      loftbook.call('POST', '/events', { customerId: customer.id, type, data: {} });
    expect(await send('booking.moved')).toMatchObject({
      status: 202,
      body: { deliveries: 2 },
    });
    expect(await send('payment.refunded')).toMatchObject({ body: { deliveries: 1 } });
  });

  it('keeps the exact text and the time the event happened', async () => {
    const { customer } = await customerWithEndpoint(loftbook);
    const { body } = await loftbook.call('POST', '/events', {
      customerId: customer.id,
      type: 'booking.confirmed',
      occurredAt: '2026-12-25T10:00:00+01:00',
      data: { z: 1, a: 'é \u0000' },
    });
    const event = (await loftbook.call('GET', `/events/${body.id}`)).body;
    expect(event.body).toBe(
      '{"type":"booking.confirmed","timestamp":"2026-12-25T09:00:00.000Z","data":{"z":1,"a":"é \\u0000"}}',
    );
    expect(event.deliveries).toMatchObject([{ status: 'waiting' }]);
  });

  it('refuses events that are too large or not valid', async () => {
    const { customer } = await customerWithEndpoint(loftbook);
    const send = (changes: object) =>
      loftbook.call('POST', '/events', {
        customerId: customer.id,
        type: 'a.b',
        data: {},
        ...changes,
      });
    expect((await send({ data: { text: 'x'.repeat(256 * 1024) } })).status).toBe(413);
    expect((await send({ data: { text: 'x'.repeat(300 * 1024) } })).status).toBe(413);
    expect((await send({ data: { text: 'x'.repeat(255 * 1024) } })).status).toBe(202);
    expect((await send({ type: 'Not Valid' })).status).toBe(422);
    expect((await send({ data: 'text' })).status).toBe(422);
    expect((await send({ extra: 1 })).status).toBe(422);
    expect((await send({ occurredAt: 'yesterday' })).status).toBe(422);
  });

  it('is still accepted and saved while Redis is down', async () => {
    const { customer } = await customerWithEndpoint(loftbook);
    const down = async () => {
      throw new Error('Redis is down');
    };
    const app = buildApp({
      db: product.db,
      encryptionKey: product.encryptionKey,
      queue: { ...product.queue, add: down, countUse: down },
    });
    const reply = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { authorization: `Bearer ${loftbook.apiKey}` },
      payload: { customerId: customer.id, type: 'a.b', data: {} },
    });
    expect(reply.statusCode).toBe(202);
    const event = (await loftbook.call('GET', `/events/${reply.json().id}`)).body;
    expect(event.deliveries).toMatchObject([{ status: 'waiting' }]);
    await app.close();
  });
});

describe('request limits', () => {
  it('stop one sender without touching another, and say when to return', async () => {
    const app = buildApp({ ...product, requestsPerMinute: 3 });
    const busy = await product.account('Busy');
    const calm = await product.account('Calm');
    const ask = (apiKey: string) =>
      app.inject({
        url: '/v1/customers',
        headers: { authorization: `Bearer ${apiKey}` },
      });
    // Start early in a minute, so that the count cannot restart half way.
    while (Date.now() % 60_000 > 55_000) await new Promise((r) => setTimeout(r, 200));
    const codes = [];
    for (let i = 0; i < 4; i += 1) codes.push((await ask(busy.apiKey)).statusCode);
    expect(codes).toEqual([200, 200, 200, 429]);
    const refused = await ask(busy.apiKey);
    expect(refused.json().error.code).toBe('too_many');
    const wait = Number(refused.headers['retry-after']);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(60);
    expect((await ask(calm.apiKey)).statusCode).toBe(200);
    await app.close();
  });
});

describe('repeat keys', () => {
  const event = (customerId: string, data = {}) => ({ customerId, type: 'a.b', data });
  const key = (value: string) => ({ 'idempotency-key': value });

  it('adds one event when the same request arrives many times at once', async () => {
    const { customer } = await customerWithEndpoint(loftbook);
    const replies = await Promise.all(
      Array.from({ length: 8 }, () =>
        loftbook.call('POST', '/events', event(customer.id), key('order-1')),
      ),
    );
    expect(replies.map((reply) => reply.status)).toEqual(Array(8).fill(202));
    expect(new Set(replies.map((reply) => reply.body.id)).size).toBe(1);
    expect(replies.every((reply) => reply.body.deliveries === 1)).toBe(true);
    const repeated = replies.filter((reply) => reply.headers['idempotent-replayed']);
    expect(repeated).toHaveLength(7);
    const { rows } = await sql<{ count: number }>`
      SELECT count(*)::int AS count FROM events WHERE customer_id = ${customer.id}
    `.execute(product.db);
    expect(rows[0]!.count).toBe(1);
  });

  it('refuses the same key with different content', async () => {
    const { customer } = await customerWithEndpoint(loftbook);
    await loftbook.call(
      'POST',
      '/events',
      event(customer.id, { a: 1 }),
      key('order-2'),
    );
    expect(
      await loftbook.call(
        'POST',
        '/events',
        event(customer.id, { a: 2 }),
        key('order-2'),
      ),
    ).toMatchObject({ status: 409, body: { error: { code: 'key_already_used' } } });
  });

  it('can be used again after 24 hours, and by other senders at any time', async () => {
    const { customer } = await customerWithEndpoint(loftbook);
    const send = () =>
      loftbook.call('POST', '/events', event(customer.id), key('order-3'));
    const first = (await send()).body.id;
    expect((await send()).body.id).toBe(first);

    const third = await product.account('Third');
    const theirs = await customerWithEndpoint(third);
    const reply = await third.call(
      'POST',
      '/events',
      event(theirs.customer.id),
      key('order-3'),
    );
    expect(reply.status).toBe(202);
    expect(reply.body.id).not.toBe(first);

    const row = await product.db
      .selectFrom('repeat_keys')
      .select('expires_at')
      .where('event_id', '=', first)
      .executeTakeFirstOrThrow();
    const hours = (row.expires_at.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
    await product.db
      .updateTable('repeat_keys')
      .set({ expires_at: new Date() })
      .where('event_id', '=', first)
      .execute();
    expect((await send()).body.id).not.toBe(first);
  });

  it('is not used up by a request that was refused', async () => {
    const { customer } = await customerWithEndpoint(loftbook);
    const wrong = event('cus_00000000000000000000000000');
    expect((await loftbook.call('POST', '/events', wrong, key('order-4'))).status).toBe(
      404,
    );
    expect(
      (await loftbook.call('POST', '/events', event(customer.id), key('order-4')))
        .status,
    ).toBe(202);
    expect(
      (await loftbook.call('POST', '/events', event(customer.id), key('has space')))
        .status,
    ).toBe(422);
  });
});

describe('one sender', () => {
  it('cannot see or use anything that belongs to another', async () => {
    const { customer, endpoint } = await customerWithEndpoint(loftbook);
    const event = (
      await loftbook.call('POST', '/events', {
        customerId: customer.id,
        type: 'a.b',
        data: {},
      })
    ).body;
    const [delivery] = (await loftbook.call('GET', `/events/${event.id}`)).body
      .deliveries;

    const attempts = await Promise.all([
      other.call('GET', `/customers/${customer.id}/endpoints`),
      other.call('POST', `/customers/${customer.id}/endpoints`, {
        url: 'https://x.example/',
      }),
      other.call('DELETE', `/endpoints/${endpoint.id}`),
      other.call('POST', `/endpoints/${endpoint.id}/resume`),
      other.call('POST', '/events', { customerId: customer.id, type: 'a.b', data: {} }),
      other.call('GET', `/events/${event.id}`),
      other.call('GET', `/deliveries/${delivery.id}`),
    ]);
    expect(attempts.map((reply) => reply.status)).toEqual(Array(7).fill(404));
    expect((await other.call('GET', '/customers')).body.items).toEqual([]);
    expect((await other.call('GET', '/deliveries')).body.items).toEqual([]);
    // Nothing changed for the owner.
    expect((await loftbook.call('GET', `/deliveries/${delivery.id}`)).status).toBe(200);
  });

  it('is kept apart by the database too', async () => {
    const { customer } = await customerWithEndpoint(loftbook);
    await expect(
      product.db
        .insertInto('events')
        .values({
          id: 'msg_wrong',
          sender_id: other.senderId,
          customer_id: customer.id,
          type: 'a.b',
          occurred_at: new Date(),
          body: '{}',
        })
        .execute(),
    ).rejects.toThrow(/foreign key/);
  });
});

describe('lists and odd requests', () => {
  it('gives every row once across pages', async () => {
    const account = await product.account('Pages');
    for (let i = 0; i < 7; i += 1) {
      await account.call('POST', '/customers', { name: `Customer ${i}` });
    }
    const names: string[] = [];
    let next: string | null = '';
    while (next !== null) {
      const url: string = `/customers?limit=3${next && `&before=${next}`}`;
      const { body } = await account.call('GET', url);
      names.push(...body.items.map((item: { name: string }) => item.name));
      next = body.next;
    }
    expect(new Set(names).size).toBe(7);
    expect(names).toHaveLength(7);
    expect((await account.call('GET', '/customers?limit=1000')).status).toBe(422);
  });

  it('answers strange input with a clear refusal, not a server error', async () => {
    const statuses = [
      (await loftbook.call('GET', '/events/%00')).status,
      (await loftbook.call('GET', "/events/x'--")).status,
      (await loftbook.call('GET', '/nowhere')).status,
      (await loftbook.call('POST', '/customers', { name: 'a\u0000b' })).status,
      (await loftbook.call('POST', '/customers', { name: '  ' })).status,
      (await loftbook.call('POST', '/customers')).status,
    ];
    expect(statuses).toEqual([404, 404, 404, 422, 422, 422]);
  });
});

describe('the database', () => {
  it('runs each migration once', async () => {
    expect(await product.migrateAgain()).toEqual([]);
  });

  it('refuses to edit an attempt', async () => {
    const { customer } = await customerWithEndpoint(loftbook);
    const { body } = await loftbook.call('POST', '/events', {
      customerId: customer.id,
      type: 'a.b',
      data: {},
    });
    const [delivery] = (await loftbook.call('GET', `/events/${body.id}`)).body
      .deliveries;
    await product.db
      .insertInto('attempts')
      .values({
        delivery_id: delivery.id,
        number: 1,
        started_at: new Date(),
        duration_ms: 1,
        result: 'timeout',
        status_code: null,
        reply: null,
      })
      .execute();
    await expect(
      sql`UPDATE attempts SET result = 'delivered'`.execute(product.db),
    ).rejects.toThrow(/never edited/);
  });
});
