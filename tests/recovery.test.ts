import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Sender } from '../src/sending/send.js';
import {
  DAY,
  readRetryAfter,
  STANDARD_WAITS,
  waitAfter,
} from '../src/worker/retries.js';
import { deliver, sweep, type WorkerParts } from '../src/worker/worker.js';
import { silent, startProduct, startReceiver } from './helpers.js';

const LOAN = 60_000;

describe('waits', () => {
  it('grow for nine retries, then end', () => {
    const waits = STANDARD_WAITS.map((_, i) =>
      waitAfter(i + 1, null, undefined, () => 0),
    );
    expect(waits).toEqual(STANDARD_WAITS);
    expect(STANDARD_WAITS).toHaveLength(9);
    expect(waitAfter(10, null)).toBeNull();
    // Being asked to wait does not add an extra attempt.
    expect(waitAfter(10, 60_000)).toBeNull();
  });

  it('get up to 20 percent added, never less', () => {
    const waits = Array.from({ length: 500 }, () => waitAfter(2, null)!);
    expect(Math.min(...waits)).toBeGreaterThanOrEqual(300_000);
    expect(Math.max(...waits)).toBeLessThanOrEqual(360_000);
    expect(new Set(waits).size).toBeGreaterThan(100);
  });

  it('use the longer of our wait and the receiver’s', () => {
    expect(waitAfter(1, 90_000, undefined, () => 0)).toBe(90_000);
    expect(waitAfter(2, 1_000, undefined, () => 0)).toBe(300_000);
  });

  it('understand Retry-After, and ignore nonsense', () => {
    const now = Date.parse('2026-12-25T10:00:00Z');
    expect(readRetryAfter('120', now)).toBe(120_000);
    expect(readRetryAfter('Fri, 25 Dec 2026 10:01:00 GMT', now)).toBe(60_000);
    expect(readRetryAfter('999999999999999999999999', now)).toBe(DAY);
    expect(readRetryAfter('Fri, 25 Dec 2099 10:01:00 GMT', now)).toBe(DAY);
    for (const text of [
      undefined,
      '',
      '0',
      '-5',
      'soon',
      'Fri, 25 Dec 2020 10:00:00 GMT',
    ]) {
      expect(readRetryAfter(text, now)).toBeNull();
    }
  });
});

describe('recovery', () => {
  let receiver: Awaited<ReturnType<typeof startReceiver>>;
  let product: Awaited<ReturnType<typeof startProduct>>;
  let account: Awaited<ReturnType<typeof product.account>>;
  let answer: Parameters<typeof startReceiver>[0];
  let parts: WorkerParts;
  let clock: number;
  let warnings: string[];

  beforeAll(async () => {
    receiver = await startReceiver((response, request) => answer!(response, request));
    product = await startProduct(receiver.origin);
    account = await product.account('Loftbook');
  });
  afterAll(async () => {
    await product.close();
    receiver.close();
  });
  beforeEach(async () => {
    // Finish whatever an earlier test left, so tests cannot affect each other.
    await product.db
      .updateTable('deliveries')
      .set({ status: 'cancelled', due_at: null, finished_at: new Date() })
      .where('finished_at', 'is', null)
      .execute();
    await product.queue.forgetEverything();
    receiver.received.length = 0;
    answer = (response) => response.end('ok');
    // A minute ahead, so that what the API saves is always due already, however
    // slow the computer is.
    clock = Date.now() + 60_000;
    warnings = [];
    parts = {
      ...product.workerParts,
      loanMs: LOAN,
      now: () => clock,
      random: () => 0,
      log: {
        ...silent,
        warn: (_: unknown, text?: string) => void warnings.push(text!),
      },
    };
  });

  async function newEndpoint() {
    const customer = (await account.call('POST', '/customers', { name: 'Hall' })).body;
    const endpoint = (
      await account.call('POST', `/customers/${customer.id}/endpoints`, {
        url: `${receiver.origin}/hooks`,
      })
    ).body;
    return { customerId: customer.id as string, endpointId: endpoint.id as string };
  }
  async function sendEvent(customerId: string) {
    const { body } = await account.call('POST', '/events', {
      customerId,
      type: 'a.b',
      data: {},
    });
    const [delivery] = (await account.call('GET', `/events/${body.id}`)).body
      .deliveries;
    return delivery.id as string;
  }
  const read = async (id: string) =>
    (await account.call('GET', `/deliveries/${id}`)).body;
  /** What a free worker would do now. Returns the delivery it took, if any. */
  async function workOnce(using = parts) {
    const { item } = await product.queue.take(clock, LOAN);
    if (item) await deliver(using, item);
    return item?.id ?? null;
  }

  /** A worker that borrows a delivery and then waits until the test answers. */
  function hangingWorker() {
    let answer!: (statusCode: number) => void;
    let started!: () => void;
    const isSending = new Promise<void>((done) => (started = done));
    const send: Sender['send'] = () =>
      new Promise((done) => {
        answer = (statusCode) =>
          done({
            result: statusCode === 200 ? 'delivered' : 'bad_reply',
            statusCode,
            reply: '',
            retryAfterMs: null,
            startedAt: new Date(),
            durationMs: 1,
          });
        started();
      });
    return {
      parts: { ...parts, sender: { ...parts.sender, send } },
      isSending,
      answer: (statusCode: number) => answer(statusCode),
    };
  }

  it('makes ten attempts over three days, never early, then gives up', async () => {
    answer = (response) => response.writeHead(503).end();
    const { customerId } = await newEndpoint();
    const id = await sendEvent(customerId);
    const start = clock;
    for (const wait of STANDARD_WAITS) {
      expect(await workOnce()).toBe(id);
      const { status, dueAt } = await read(id);
      expect(status).toBe('waiting');
      expect(Date.parse(dueAt) - clock).toBe(wait);
      clock += wait - 1;
      expect(await workOnce()).toBeNull();
      clock += 1;
    }
    expect(await workOnce()).toBe(id);
    const delivery = await read(id);
    expect(delivery).toMatchObject({
      status: 'failed',
      attemptsStarted: 10,
      dueAt: null,
    });
    expect(delivery.attempts.map((a: { number: number }) => a.number)).toEqual(
      Array.from({ length: 10 }, (_, i) => i + 1),
    );
    expect((clock - start) / 3_600_000).toBeCloseTo(75.58, 1);
    expect(await product.queue.size()).toBe(0);
    // The same message ID every time, so a receiver can ignore repeats.
    const ids = receiver.received.map((item) => item.headers['webhook-id']);
    expect(ids).toHaveLength(10);
    expect(new Set(ids).size).toBe(1);
  });

  it('stops trying after a success', async () => {
    let calls = 0;
    answer = (response) => response.writeHead(++calls < 3 ? 500 : 200).end();
    const { customerId } = await newEndpoint();
    const id = await sendEvent(customerId);
    for (let i = 0; i < 3; i += 1) {
      await workOnce();
      clock += DAY;
    }
    expect(await workOnce()).toBeNull();
    expect(await read(id)).toMatchObject({ status: 'delivered', attemptsStarted: 3 });
  });

  it('waits as long as the receiver asks', async () => {
    answer = (response) => response.writeHead(429, { 'retry-after': '3600' }).end();
    const { customerId } = await newEndpoint();
    const id = await sendEvent(customerId);
    await workOnce();
    expect(Date.parse((await read(id)).dueAt) - clock).toBe(3_600_000);
  });

  it('takes over from a dead worker, and ignores that worker if it wakes up', async () => {
    const { customerId } = await newEndpoint();
    const id = await sendEvent(customerId);

    const first = hangingWorker();
    const { item: taken } = await product.queue.take(clock, LOAN);
    const late = deliver(first.parts, taken!);
    await first.isSending;

    clock += LOAN - 1;
    await sweep(parts);
    expect(await workOnce()).toBeNull(); // Still on loan.
    clock += 1;
    expect(await workOnce()).toBe(id);

    const after = await read(id);
    expect(after).toMatchObject({
      status: 'delivered',
      attempts: [
        { number: 1, result: 'interrupted', durationMs: null },
        { number: 2, result: 'delivered' },
      ],
    });
    first.answer(500);
    await late;
    expect(await read(id)).toEqual(after);
    expect(warnings).toEqual(['Too late, another worker took over']);
  });

  it('ignores a late result while the next worker is still sending', async () => {
    const { customerId } = await newEndpoint();
    const id = await sendEvent(customerId);
    const first = hangingWorker();
    const second = hangingWorker();
    const late = workOnce(first.parts);
    await first.isSending;
    clock += LOAN;
    const current = workOnce(second.parts);
    await second.isSending;

    first.answer(200);
    await late;
    expect(await read(id)).toMatchObject({
      status: 'sending',
      attempts: [{ number: 1, result: 'interrupted' }],
    });
    second.answer(503);
    await current;
    expect(await read(id)).toMatchObject({
      status: 'waiting',
      attempts: [{ result: 'interrupted' }, { number: 2, statusCode: 503 }],
    });
  });

  it('gives up on a message that kills every worker', async () => {
    const { customerId } = await newEndpoint();
    const id = await sendEvent(customerId);
    const dying: Sender = {
      ...parts.sender,
      send: () => Promise.reject(new Error('crash')),
    };
    for (let i = 0; i < 10; i += 1) {
      await expect(workOnce({ ...parts, sender: dying })).rejects.toThrow('crash');
      clock += LOAN;
    }
    expect(await workOnce()).toBe(id);
    const delivery = await read(id);
    expect(delivery.status).toBe('failed');
    expect(delivery.attempts).toHaveLength(10);
    expect(await workOnce()).toBeNull();
    expect(receiver.received).toHaveLength(0);
  });

  it('refills the queue after Redis loses everything', async () => {
    let healthy = false;
    answer = (response) => response.writeHead(healthy ? 200 : 503).end();
    const { customerId } = await newEndpoint();
    const retrying = await sendEvent(customerId);
    await workOnce(); // Now waiting five seconds.
    const fresh = await sendEvent(customerId);
    await product.queue.forgetEverything();
    expect(await workOnce()).toBeNull();

    healthy = true;
    clock += 1_000;
    expect(await sweep(parts)).toBe(1); // The retry is not due yet.
    expect(await workOnce()).toBe(fresh);
    clock += 10_000;
    expect(await sweep(parts)).toBe(1);
    expect(await workOnce()).toBe(retrying);
    expect((await read(retrying)).status).toBe('delivered');
    expect((await read(fresh)).status).toBe('delivered');
  });

  it('corrects the queue when it says "now" too early', async () => {
    answer = (response) => response.writeHead(503).end();
    const { customerId, endpointId } = await newEndpoint();
    const id = await sendEvent(customerId);
    await workOnce();
    const { senderId } = account;
    await product.queue.finish({ id, senderId, endpointId }, clock, undefined, clock);
    expect(await workOnce()).toBe(id);
    expect(receiver.received).toHaveLength(1); // Taken, but not sent.
    expect((await product.queue.take(clock, LOAN)).nextAt).toBe(clock + 5_000);
  });

  it('sweeps more than one page, and each delivery only once', async () => {
    const { customerId, endpointId } = await newEndpoint();
    const senderId = account.senderId;
    await sql`
      WITH e AS (
        INSERT INTO events (id, sender_id, customer_id, type, occurred_at, body)
        SELECT 'msg_bulk' || n, ${senderId}, ${customerId}, 'a.b', now(), '{}'
        FROM generate_series(1, 2500) n RETURNING id
      )
      SELECT 1 FROM e
    `.execute(product.db);
    await sql`
      INSERT INTO deliveries (id, sender_id, event_id, endpoint_id, due_at)
      SELECT 'dlv_bulk' || n, ${senderId}, 'msg_bulk' || n, ${endpointId},
        ${new Date(clock - 5_000)}::timestamptz + (n % 3) * interval '1 millisecond'
      FROM generate_series(1, 2500) n
    `.execute(product.db);
    expect(await sweep(parts)).toBe(2500);
    expect(await product.queue.size()).toBe(2500);
    await sweep(parts);
    expect(await product.queue.size()).toBe(2500);
  });

  it('holds deliveries after 410, and sends them all when resumed', async () => {
    answer = (response) => response.writeHead(410).end();
    const { customerId, endpointId } = await newEndpoint();
    const ids = [await sendEvent(customerId), await sendEvent(customerId)];
    await workOnce();
    ids.push(await sendEvent(customerId)); // Arrives while paused.
    for (const id of ids) expect((await read(id)).status).toBe('held');
    clock += DAY;
    await sweep(parts);
    while (await workOnce());
    expect(receiver.received).toHaveLength(1);
    const list = await account.call('GET', `/customers/${customerId}/endpoints`);
    expect(list.body.items[0].pauseReason).toMatch(/410/);

    answer = (response) => response.end('back');
    expect(
      (await account.call('POST', `/endpoints/${endpointId}/resume`)).body,
    ).toMatchObject({ deliveries: 3 });
    await sweep(parts);
    while (await workOnce());
    for (const id of ids) expect((await read(id)).status).toBe('delivered');
  });

  it('survives sending, pausing and resuming all at the same time', async () => {
    let calls = 0;
    answer = (response) => response.writeHead(++calls % 4 === 0 ? 410 : 200).end();
    const { customerId, endpointId } = await newEndpoint();
    const ids = await Promise.all(
      Array.from({ length: 24 }, () => sendEvent(customerId)),
    );
    const isDone = async () =>
      (await Promise.all(ids.map(read))).every((d) => d.status === 'delivered');
    for (let round = 0; round < 40 && !(await isDone()); round += 1) {
      await sweep(parts);
      const replies = await Promise.all([
        ...Array.from({ length: 8 }, () => workOnce()),
        account.call('POST', `/endpoints/${endpointId}/resume`),
        account.call('POST', `/endpoints/${endpointId}/resume`),
      ]);
      for (const reply of replies.slice(8))
        expect(reply).toMatchObject({ status: 200 });
      clock += DAY; // Long enough for any retry to be due.
    }
    const left = (await Promise.all(ids.map(read)))
      .filter((d) => d.status !== 'delivered')
      .map((d) => [d.status, d.attemptsStarted, (Date.parse(d.dueAt) - clock) / 1000]);
    expect(left).toEqual([]);
  });
});
