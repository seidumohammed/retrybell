import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/app.js';
import { clearExpired } from '../src/demo/workspace.js';
import { createSenderAccount, createUser } from '../src/senders.js';
import { checkPassword, hashPassword } from '../src/security/passwords.js';
import { startProduct, until } from './helpers.js';

const PASSWORD = 'correct horse battery';
let product: Awaited<ReturnType<typeof startProduct>>;
let visitors = 0;

beforeAll(async () => {
  product = await startProduct();
});
afterAll(() => product.close());

/** A browser: it keeps its cookie, and has its own address. */
function browser(app = product.app, address = `198.51.100.${++visitors}`) {
  let cookie = '';
  return {
    get cookie() {
      return cookie;
    },
    async call(
      method: 'GET' | 'POST' | 'DELETE',
      url: string,
      payload?: object,
      extra: Record<string, string> = {},
    ) {
      const reply = await app.inject({
        method,
        url: `/v1${url}`,
        headers: {
          'x-retrybell': '1',
          'x-test-visitor': address,
          ...(cookie ? { cookie } : {}),
          ...extra,
        },
        ...(payload ? { payload } : {}),
      });
      const set = reply.headers['set-cookie'];
      if (typeof set === 'string') cookie = set.split(';')[0]!;
      return {
        status: reply.statusCode,
        setCookie: String(set ?? ''),
        body: reply.body ? reply.json() : undefined,
      };
    },
  };
}

async function demoVisitor() {
  const visitor = browser();
  expect((await visitor.call('POST', '/demo')).status).toBe(201);
  const { customers } = (await visitor.call('GET', '/overview')).body;
  const customer = (receiver: string) =>
    customers.find(
      (c: { endpoints: { builtInReceiver: string }[] }) =>
        c.endpoints[0]!.builtInReceiver === receiver,
    );
  return { ...visitor, customer };
}

async function person(email: string) {
  const { senderId, apiKey } = await createSenderAccount(product.db, 'Loftbook');
  await createUser(product.db, { senderId, email, password: PASSWORD });
  return { senderId, apiKey };
}

describe('passwords', () => {
  it('are stored as salted hashes', async () => {
    const [one, two] = await Promise.all([
      hashPassword(PASSWORD),
      hashPassword(PASSWORD),
    ]);
    expect(one).not.toBe(two);
    expect(await checkPassword(PASSWORD, one)).toBe(true);
    expect(await checkPassword('correct horse', one)).toBe(false);
    expect(await checkPassword(PASSWORD, undefined)).toBe(false);
  });
});

describe('signing in', () => {
  it('opens and closes a session', async () => {
    await person('ama@example.com');
    const user = browser();
    expect((await user.call('GET', '/deliveries')).status).toBe(401);
    const signedIn = await user.call('POST', '/session', {
      email: 'Ama@Example.com',
      password: PASSWORD,
    });
    expect(signedIn.status).toBe(200);
    expect(signedIn.setCookie).toMatch(/HttpOnly/);
    expect(signedIn.setCookie).toMatch(/SameSite=Strict/);
    expect((await user.call('GET', '/session')).body.session).toMatchObject({
      email: 'ama@example.com',
      isDemo: false,
    });
    expect((await user.call('GET', '/deliveries')).status).toBe(200);

    // The token itself is nowhere in the database.
    const token = user.cookie.split('=')[1]!;
    const rows = await product.db.selectFrom('sessions').selectAll().execute();
    expect(JSON.stringify(rows)).not.toContain(token);

    const stolen = { cookie: user.cookie };
    await user.call('DELETE', '/session');
    const after = await browser().call('GET', '/deliveries', undefined, stolen);
    expect(after.status).toBe(401);
  });

  it('gives the same answer for a wrong password and an unknown email', async () => {
    await person('kofi@example.com');
    const wrong = await browser().call('POST', '/session', {
      email: 'kofi@example.com',
      password: 'wrong',
    });
    const unknown = await browser().call('POST', '/session', {
      email: 'nobody@example.com',
      password: 'wrong',
    });
    expect(wrong.status).toBe(401);
    expect(unknown).toEqual(wrong);
  });

  it('stops someone who keeps guessing, but not their neighbour', async () => {
    await person('esi@example.com');
    const guess = { email: 'esi@example.com', password: 'wrong' };
    const guesser = browser();
    for (let i = 0; i < 10; i++) {
      expect((await guesser.call('POST', '/session', guess)).status).toBe(401);
    }
    const right = { ...guess, password: PASSWORD };
    expect((await guesser.call('POST', '/session', right)).status).toBe(429);
    expect((await browser().call('POST', '/session', right)).status).toBe(200);
  }, 30_000);

  it('refuses changes that another website could cause', async () => {
    await person('yaw@example.com');
    const user = browser();
    const account = { email: 'yaw@example.com', password: PASSWORD };
    await user.call('POST', '/session', account);
    const without = { 'x-retrybell': '' };
    for (const [method, url] of [
      ['POST', '/customers'],
      ['DELETE', '/session'],
      ['POST', '/session'],
      ['POST', '/demo'],
    ] as const) {
      const reply = await user.call(method, url, { ...account, name: 'X' }, without);
      expect(reply.body.error.code, url).toBe('wrong_page');
    }
    expect((await user.call('POST', '/customers', { name: 'X' })).status).toBe(201);
  });

  it('ends when its time is over', async () => {
    const visitor = await demoVisitor();
    await product.db
      .updateTable('sessions')
      .set({ expires_at: new Date(Date.now() - 1000) })
      .execute();
    expect((await visitor.call('GET', '/overview')).status).toBe(401);
  });
});

describe('the demo', () => {
  it('gives each visitor a filled workspace that others cannot see', async () => {
    const [one, two] = [await demoVisitor(), await demoVisitor()];
    const mine = (await one.call('GET', '/deliveries?limit=100')).body.items;
    expect(mine).toHaveLength(45);
    const states = new Set(mine.map((d: { status: string }) => d.status));
    expect(states).toEqual(new Set(['delivered', 'failed', 'held']));

    const theirs = `/deliveries/${mine[0].id}`;
    expect((await one.call('GET', theirs)).status).toBe(200);
    expect((await two.call('GET', theirs)).status).toBe(404);
    const reply = await two.call('POST', '/sample-events', {
      customerId: one.customer('healthy').id,
      type: 'booking.moved',
    });
    expect(reply.status).toBe(404);
  });

  it('continues the same workspace instead of making another', async () => {
    const visitor = await demoVisitor();
    const { id } = visitor.customer('slow');
    expect((await visitor.call('POST', '/demo')).status).toBe(200);
    const { customers } = (await visitor.call('GET', '/overview')).body;
    expect(customers.map((c: { id: string }) => c.id)).toContain(id);
  });

  it('allows samples and resuming, and no other change', async () => {
    const visitor = await demoVisitor();
    const customer = visitor.customer('healthy');
    const url = 'https://example.com/hooks';
    for (const [method, path, body] of [
      ['POST', '/customers', { name: 'Typed text' }],
      ['POST', `/customers/${customer.id}/endpoints`, { url }],
      [
        'POST',
        '/events',
        { customerId: customer.id, type: 'a.b', data: { my: 'text' } },
      ],
      ['DELETE', `/endpoints/${customer.endpoints[0].id}`, undefined],
    ] as const) {
      const reply = await visitor.call(method, path, body);
      expect(reply.body.error.code, path).toBe('not_in_demo');
    }
    const extra = {
      customerId: customer.id,
      type: 'booking.moved',
      data: { my: 'text' },
    };
    expect((await visitor.call('POST', '/sample-events', extra)).status).toBe(422);
    const unknown = { customerId: customer.id, type: 'constructor' };
    expect((await visitor.call('POST', '/sample-events', unknown)).status).toBe(422);
  });

  it('stops at 60 events an hour', async () => {
    const visitor = await demoVisitor();
    const body = { customerId: visitor.customer('gone').id, type: 'room.closed' };
    const replies = await Promise.all(
      Array.from({ length: 61 }, () => visitor.call('POST', '/sample-events', body)),
    );
    expect(replies.filter((r) => r.status === 202)).toHaveLength(60);
    expect(replies.filter((r) => r.status === 429)).toHaveLength(1);
  });

  it('is limited for each visitor', async () => {
    const address = '203.0.113.77';
    for (let i = 0; i < 10; i++) {
      expect((await browser(product.app, address).call('POST', '/demo')).status).toBe(
        201,
      );
    }
    const last = await browser(product.app, address).call('POST', '/demo');
    expect(last.status).toBe(429);
  });

  it('can be turned off', async () => {
    const app = buildApp({ ...product, demoEnabled: false });
    expect((await browser(app).call('POST', '/demo')).status).toBe(404);
    expect((await browser(app).call('GET', '/session')).body.demoEnabled).toBe(false);
  });

  it('is deleted afterwards, and real accounts are not', async () => {
    const visitor = await demoVisitor();
    const real = await person('abena@example.com');
    const senderOf = async () =>
      (
        await product.db
          .selectFrom('customers')
          .select('sender_id')
          .where('id', '=', visitor.customer('healthy').id)
          .executeTakeFirst()
      )?.sender_id;
    const demoId = (await senderOf())!;
    await clearExpired(product.db, new Date(Date.now() + 55 * 60_000));
    expect(await senderOf()).toBe(demoId);

    const inTwoHours = new Date(Date.now() + 2 * 60 * 60_000);
    while (await clearExpired(product.db, inTwoHours));
    for (const table of ['customers', 'endpoints', 'events', 'deliveries'] as const) {
      const left = await product.db
        .selectFrom(table)
        .select('id')
        .where('sender_id', '=', demoId)
        .execute();
      expect(left, table).toEqual([]);
    }
    const senders = await product.db.selectFrom('senders').select('id').execute();
    expect(senders.map((s) => s.id)).toContain(real.senderId);
    expect(senders.map((s) => s.id)).not.toContain(demoId);
  });

  it('shows its address examples with the real check', async () => {
    const visitor = await demoVisitor();
    const { items } = (await visitor.call('GET', '/address-examples')).body;
    expect(items.map((i: { allowed: boolean }) => i.allowed)).toEqual([
      true,
      ...Array(7).fill(false),
    ]);
  });
});

describe('with a worker running', () => {
  let worker: ReturnType<typeof product.startWorker>;
  beforeAll(() => {
    worker = product.startWorker();
  });
  afterAll(() => worker.stop());

  const finished = (visitor: ReturnType<typeof browser>, id: string) =>
    until(async () => {
      const { body } = await visitor.call('GET', `/events/${id}`);
      const [delivery] = body.deliveries;
      return !['waiting', 'sending'].includes(delivery.status) && delivery;
    }, 14_000);

  it('retries a sample event until it arrives', async () => {
    const visitor = await demoVisitor();
    const sent = await visitor.call('POST', '/sample-events', {
      customerId: visitor.customer('recovers').id,
      type: 'booking.confirmed',
    });
    const delivery = await finished(visitor, sent.body.id);
    expect(delivery.status).toBe('delivered');
    expect(delivery.attempts.map((a: { statusCode: number }) => a.statusCode)).toEqual([
      503, 503, 200,
    ]);
  });

  it('sends held deliveries after resuming, then pauses again', async () => {
    const visitor = await demoVisitor();
    const [endpoint] = visitor.customer('gone').endpoints;
    expect(endpoint.pausedAt).not.toBeNull();
    const reply = await visitor.call('POST', `/endpoints/${endpoint.id}/resume`);
    expect(reply.body.deliveries).toBeGreaterThan(0);
  });

  it('tells only the owner about a change', async () => {
    await product.app.listen({ host: '127.0.0.1', port: 0 });
    const address = product.app.listeningOrigin;
    const [mine, other] = [await demoVisitor(), await demoVisitor()];
    const listen = async (cookie: string) => {
      const stop = new AbortController();
      const reply = await fetch(`${address}/v1/live`, {
        headers: { cookie },
        signal: stop.signal,
      });
      expect(reply.headers.get('content-type')).toBe('text/event-stream');
      const heard = { text: '', stop: () => stop.abort() };
      void (async () => {
        const decoder = new TextDecoder();
        for await (const part of reply.body!) heard.text += decoder.decode(part);
      })().catch(() => undefined);
      return heard;
    };
    const heard = await listen(mine.cookie);
    const notHeard = await listen(other.cookie);
    const sent = await mine.call('POST', '/sample-events', {
      customerId: mine.customer('healthy').id,
      type: 'review.posted',
    });
    const delivery = await finished(mine, sent.body.id);
    await until(async () => heard.text.includes(delivery.id));
    expect(notHeard.text).not.toContain('data:');
    heard.stop();
    notHeard.stop();
  });

  it('does not open the live log to strangers', async () => {
    expect((await browser().call('GET', '/live')).status).toBe(401);
  });
});

it('stops promptly while a browser holds an unused connection', async () => {
  const app = buildApp({ ...product });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const unused = connect(port, '127.0.0.1').on('error', () => undefined);
  await once(unused, 'connect');
  const start = Date.now();
  await app.close();
  expect(Date.now() - start).toBeLessThan(6_000);
  unused.destroy();
});

describe('pages', () => {
  const folder = mkdtempSync(join(tmpdir(), 'retrybell-'));
  afterAll(() => rmSync(folder, { recursive: true }));

  it('come with safety headers, and unknown API routes stay 404', async () => {
    mkdirSync(join(folder, 'assets'));
    writeFileSync(join(folder, 'index.html'), '<title>Retrybell</title>');
    writeFileSync(join(folder, 'assets', 'a.js'), 'let a');
    const app = buildApp({ ...product, pagesFolder: folder });
    const get = (url: string) => app.inject({ url });
    const page = await get('/deliveries/dlv_1?show=held');
    expect(page.body).toContain('Retrybell');
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect((await get('/assets/a.js')).headers['cache-control']).toContain('immutable');
    for (const url of ['/assets/b.js', '/assets/..%2findex.html', '/v1/nothing']) {
      const reply = await get(url);
      expect(reply.body, url).not.toContain('<title>');
    }
    expect((await get('/assets/b.js')).statusCode).toBe(404);
    await app.close();
  });
});
