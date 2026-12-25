import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import {
  openQueue,
  type Item,
  type LineRules,
  type Queue,
} from '../src/queue/queue.js';
import {
  FRESH_START,
  hasFailedForDays,
  healthAfter,
  rulesFor,
  type Health,
} from '../src/worker/health.js';
import { DAY } from '../src/worker/retries.js';
import { deliver, startWorker, sweep, type WorkerParts } from '../src/worker/worker.js';
import { REDIS_URL, startProduct, startReceiver, until } from './helpers.js';

const LOAN = 60_000;
const quick: LineRules = { isSlow: false, oneAtATime: false, notBefore: 0 };

describe('the fair queue', () => {
  let queue: Queue;
  beforeEach(async () => {
    queue = await openQueue(REDIS_URL, `t_${randomBytes(6).toString('hex')}`);
  });
  afterEach(async () => {
    await queue.forgetEverything();
    queue.close();
  });

  const item = (endpointId: string, id: string, senderId = 's') => ({
    id: `${endpointId}-${id}`,
    endpointId,
    senderId,
  });
  /** Fill one endpoint's line. */
  const fill = (endpointId: string, count: number, rules = quick, senderId = 's') =>
    queue.add(
      Array.from({ length: count }, (_, i) => ({
        ...item(endpointId, String(i).padStart(4, '0'), senderId),
        dueAt: i,
        rules,
      })),
      1_000,
    );
  const take = async (now = 1_000, slowAllowed = true) =>
    (await queue.take(now, LOAN, slowAllowed)).item;
  async function takeAll(now = 1_000, slowAllowed = true) {
    const all: Item[] = [];
    for (let next = await take(now, slowAllowed); next;) {
      all.push(next);
      next = await take(now, slowAllowed);
    }
    return all;
  }
  const count = (items: Item[], endpointId: string) =>
    items.filter((i) => i.endpointId === endpointId).length;

  it('takes turns, even when one line is long and old', async () => {
    await fill('busy', 1_000);
    await fill('a', 2);
    await fill('b', 2);
    const order = [];
    for (let i = 0; i < 6; i += 1) order.push((await take())!.endpointId);
    expect(order).toEqual(['busy', 'a', 'b', 'busy', 'a', 'b']);
  });

  it('serves one line oldest first', async () => {
    await fill('a', 3);
    expect((await takeAll()).map((i) => i.id)).toEqual(['a-0000', 'a-0001', 'a-0002']);
  });

  it('runs five at once for an endpoint, and one more when one ends', async () => {
    await fill('a', 10_000);
    const running = await takeAll();
    expect(running).toHaveLength(5);
    await queue.finish(running[0]!, null, quick, 1_000);
    expect(await takeAll()).toHaveLength(1);
    expect(await queue.size()).toBe(9_999);
  });

  it('runs twenty at once for a sender, without holding up another', async () => {
    for (let i = 0; i < 8; i += 1) await fill(`e${i}`, 10, quick, 'big');
    await fill('other', 3, quick, 'small');
    const running = await takeAll();
    expect(running.filter((i) => i.senderId === 'big')).toHaveLength(20);
    expect(count(running, 'other')).toBe(3);
    // Every line that had to wait gets its turn as places come free.
    const seen = new Set(running.map((i) => i.id));
    for (let next = running.shift(); next; next = running.shift()) {
      await queue.finish(next, null, quick, 1_000);
      for (const more of await takeAll()) {
        expect(seen.has(more.id)).toBe(false);
        seen.add(more.id);
        running.push(more);
      }
    }
    expect(seen.size).toBe(83);
    expect(await queue.size()).toBe(0);
  });

  it('leaves slow lines alone when their places are full', async () => {
    await fill('slow', 3, { ...quick, isSlow: true });
    await fill('a', 2);
    expect((await takeAll(1_000, false)).map((i) => i.endpointId)).toEqual(['a', 'a']);
    expect(count(await takeAll(), 'slow')).toBe(3);
  });

  it('sends one test after a rest, and opens only when it succeeds', async () => {
    const resting = { ...quick, oneAtATime: true, notBefore: 5_000 };
    await fill('a', 10, resting);
    expect(await queue.take(4_999, LOAN)).toEqual({ item: null, nextAt: 5_000 });
    const [test, ...more] = await takeAll(5_000);
    expect(more).toEqual([]);
    await queue.finish(test!, null, quick, 5_000);
    expect(await takeAll(5_000)).toHaveLength(5);
  });

  it('gives the place of a dead worker back', async () => {
    await fill('a', 6);
    const lost = await takeAll();
    expect(lost).toHaveLength(5);
    expect(await takeAll(1_000 + LOAN - 1)).toEqual([]);
    const again = await takeAll(1_000 + LOAN);
    expect(again).toHaveLength(5);
    // The one that never ran was due first, so it goes first.
    expect(again[0]!.id).toBe('a-0005');
  });

  it('never adds a delivery that is running', async () => {
    await fill('a', 2);
    await takeAll();
    await fill('a', 2);
    expect(await takeAll()).toEqual([]);
    expect(await queue.size()).toBe(2);
  });

  it('forgets a line when it is empty', async () => {
    await fill('a', 2);
    for (const each of await takeAll()) await queue.finish(each, null, quick, 1_000);
    await queue.changeRules(item('a', '0'), quick, 1_000);
    expect(await queue.size()).toBe(0);
    // Were the old rules kept, only the new ones here would be ignored.
    await fill('a', 2, { ...quick, oneAtATime: true });
    expect(await takeAll()).toHaveLength(1);
  });

  it('never lets two workers break a limit together', async () => {
    for (let i = 0; i < 6; i += 1) await fill(`e${i}`, 50);
    const taken = (await Promise.all(Array.from({ length: 60 }, () => take()))).filter(
      (i) => i !== null,
    );
    expect(taken).toHaveLength(20);
    expect(new Set(taken.map((i) => i.id)).size).toBe(20);
    for (let i = 0; i < 6; i += 1) expect(count(taken, `e${i}`)).toBeLessThan(6);
  });
});

describe('endpoint health', () => {
  const fresh: Health = { usual_ms: 100, ...FRESH_START };
  const after = (health: Health, now: number, delivered = false, durationMs = 100) =>
    healthAfter(health, { delivered, durationMs, isDemo: false }, now);
  function fail(times: number, health = fresh, now = 0) {
    for (let i = 0; i < times; i += 1) health = after(health, now);
    return health;
  }

  it('rests after five failures in a row, longer each time, up to 30 minutes', () => {
    expect(fail(4).rests_until).toBeNull();
    let health = fail(5);
    const rests = [];
    for (let i = 0, now = 0; i < 8; i += 1) {
      rests.push((health.rests_until!.getTime() - now) / 60_000);
      now = health.rests_until!.getTime();
      health = after(health, now);
    }
    expect(rests).toEqual([1, 2, 4, 8, 16, 30, 30, 30]);
  });

  it('does not rest longer because of attempts that were already running', () => {
    const resting = fail(5);
    const later = fail(4, resting, 10);
    expect(later.rests_until).toEqual(resting.rests_until);
    expect(later.failures_in_a_row).toBe(9);
  });

  it('starts again after one success', () => {
    expect(after(fail(5), 60_000, true)).toMatchObject(FRESH_START);
    expect(fail(4, after(fail(4), 0, true)).rests_until).toBeNull();
  });

  it('is slow after one very slow answer, and trusted after several quick ones', () => {
    let health = after(fresh, 0, true, 15_000);
    expect(rulesFor(health).isSlow).toBe(true);
    let answers = 0;
    while (rulesFor(health).isSlow) {
      health = after(health, 0, true, 100);
      answers += 1;
    }
    expect(answers).toBeGreaterThanOrEqual(3);
    expect(answers).toBeLessThan(10);
  });

  it('gives a new endpoint one place until it has answered', () => {
    expect(rulesFor({ ...fresh, usual_ms: null }).oneAtATime).toBe(true);
    expect(rulesFor(fresh).oneAtATime).toBe(false);
  });

  it('pauses only after five days and ten failures', () => {
    const many = fail(10);
    expect(hasFailedForDays(many, 5 * DAY - 1)).toBe(false);
    expect(hasFailedForDays(many, 5 * DAY)).toBe(true);
    // A quiet endpoint with a few failures long ago is not a dead one.
    expect(hasFailedForDays(fail(9), 50 * DAY)).toBe(false);
  });
});

describe('sharing between endpoints', () => {
  let receiver: Awaited<ReturnType<typeof startReceiver>>;
  let product: Awaited<ReturnType<typeof startProduct>>;
  let account: Awaited<ReturnType<typeof product.account>>;
  let answer: Parameters<typeof startReceiver>[0];

  beforeAll(async () => {
    receiver = await startReceiver((response, request) => answer!(response, request));
    product = await startProduct(receiver.origin);
  });
  beforeEach(async () => {
    // Finish whatever an earlier test left, so tests cannot affect each other.
    await sql`UPDATE deliveries SET status = 'cancelled', due_at = NULL,
      finished_at = now() WHERE finished_at IS NULL`.execute(product.db);
    await product.queue.forgetEverything();
    account = await product.account('Loftbook');
    receiver.received.length = 0;
  });
  afterAll(async () => {
    await product.close();
    receiver.close();
  });

  async function newEndpoint(name = 'Hall') {
    const customer = (await account.call('POST', '/customers', { name })).body;
    const endpoint = (
      await account.call('POST', `/customers/${customer.id}/endpoints`, {
        url: `${receiver.origin}/${name}`,
      })
    ).body;
    return { customerId: customer.id as string, endpointId: endpoint.id as string };
  }
  const send = async (customerId: string, data = {}) => {
    const { body, status } = await account.call('POST', '/events', {
      customerId,
      type: 'a.b',
      data,
    });
    expect(status).toBe(202);
    return body.id as string;
  };
  const healthOf = (endpointId: string) =>
    product.db
      .selectFrom('endpoints')
      .selectAll()
      .where('id', '=', endpointId)
      .executeTakeFirstOrThrow();
  /** Deliver what is due at this time, and say how many attempts that took. */
  async function workAt(clock: number, using: Partial<WorkerParts> = {}) {
    const parts = {
      ...product.workerParts,
      now: () => clock,
      random: () => 0,
      ...using,
    };
    let attempts = 0;
    await sweep(parts);
    for (;;) {
      const { item } = await product.queue.take(clock, LOAN);
      if (!item) return attempts;
      await deliver(parts, item);
      attempts += 1;
    }
  }

  it('delivers to healthy endpoints while slow ones hang', async () => {
    const waiting: (() => void)[] = [];
    answer = (response, { body }) => {
      if (JSON.parse(body).data.hangs) waiting.push(() => response.end('late'));
      else response.end('ok');
    };
    const slow = await Promise.all(
      Array.from({ length: 6 }, (_, i) => newEndpoint(`slow${i}`)),
    );
    const healthy = await newEndpoint('healthy');
    await product.db
      .updateTable('endpoints')
      .set({ usual_ms: 9_000 })
      .where(
        'id',
        'in',
        slow.map((s) => s.endpointId),
      )
      .execute();
    for (const { customerId } of slow) {
      for (let i = 0; i < 4; i += 1) await send(customerId, { hangs: true });
    }
    const worker = startWorker({ ...product.workerParts, concurrency: 6 });
    try {
      await until(async () => waiting.length === 3);
      const ids: string[] = [];
      for (let i = 0; i < 10; i += 1) ids.push(await send(healthy.customerId));
      await until(async () => {
        const seen = receiver.received.map((r) => r.headers['webhook-id']);
        return ids.every((id) => seen.includes(id));
      });
      // Only half of the six places were ever used by slow endpoints.
      expect(waiting).toHaveLength(3);
      // A free slow place is used again at once.
      waiting.shift()!();
      await until(async () => waiting.length === 3, 900);
    } finally {
      const finishAll = setInterval(() => waiting.splice(0).forEach((go) => go()), 10);
      await worker.stop();
      clearInterval(finishAll);
    }
  });

  it('sees a place that comes free while it looks for work', async () => {
    const waiting: (() => void)[] = [];
    answer = (response) => void waiting.push(() => response.end('late'));
    const places = [await newEndpoint('late0'), await newEndpoint('late1')];
    await product.db
      .updateTable('endpoints')
      .set({ usual_ms: 9_000 })
      .where(
        'id',
        'in',
        places.map((place) => place.endpointId),
      )
      .execute();
    for (const { customerId } of places) await send(customerId);

    // The worker looks, finds nothing it may take, and the only slow place comes
    // free before it hears that. The wake-up call is used up as well.
    const { queue } = product;
    let isArmed = true;
    let hasEnded = false;
    const worker = startWorker({
      ...product.workerParts,
      concurrency: 2,
      queue: {
        ...queue,
        finish: async (...given) => {
          await queue.finish(...given);
          hasEnded = true;
        },
        take: async (...given) => {
          const found = await queue.take(...given);
          if (isArmed && !found.item && waiting.length === 1) {
            isArmed = false;
            waiting.shift()!();
            await until(async () => hasEnded);
            await queue.nap(50);
          }
          return found;
        },
      },
    });
    try {
      await until(async () => !isArmed && hasEnded);
      await until(async () => waiting.length === 1, 700);
    } finally {
      const finishAll = setInterval(() => waiting.splice(0).forEach((go) => go()), 10);
      await worker.stop();
      clearInterval(finishAll);
    }
  });

  it('counts a quick endpoint that has started to hang as slow', async () => {
    const waiting: (() => void)[] = [];
    answer = (response) => void waiting.push(() => response.end('late'));
    const places = await Promise.all(
      Array.from({ length: 4 }, (_, i) => newEndpoint(`sudden${i}`)),
    );
    await product.db
      .updateTable('endpoints')
      .set((q) => ({
        usual_ms: q.case().when('url', 'like', '%sudden3').then(9_000).else(50).end(),
      }))
      .where('sender_id', '=', account.senderId)
      .execute();
    const worker = startWorker({ ...product.workerParts, concurrency: 4 });
    try {
      for (const { customerId } of places.slice(0, 3)) await send(customerId);
      await until(async () => waiting.length === 3);
      await new Promise((done) => setTimeout(done, 2_100));
      await send(places[3]!.customerId);
      await new Promise((done) => setTimeout(done, 300));
      expect(waiting).toHaveLength(3); // One place is free, but not for this one.
    } finally {
      const finishAll = setInterval(() => waiting.splice(0).forEach((go) => go()), 10);
      await worker.stop();
      clearInterval(finishAll);
    }
  });

  it('rests a failing endpoint without using up attempts', async () => {
    answer = (response) => response.writeHead(500).end();
    const { customerId, endpointId } = await newEndpoint();
    const start = Date.now() + 60_000;
    for (let i = 0; i < 8; i += 1) await send(customerId);

    expect(await workAt(start)).toBe(5);
    expect((await healthOf(endpointId)).rests_until?.getTime()).toBe(start + 60_000);
    // Retries come due during the rest, and nothing is sent or counted.
    expect(await workAt(start + 59_999)).toBe(0);
    expect(receiver.received).toHaveLength(5);
    const { body } = await account.call('GET', '/deliveries');
    const attempts = body.items.map(
      (d: { attemptsStarted: number }) => d.attemptsStarted,
    );
    expect(attempts.sort()).toEqual([0, 0, 0, 1, 1, 1, 1, 1]);

    // The test fails, so the next rest is twice as long.
    expect(await workAt(start + 60_000)).toBe(1);
    expect((await healthOf(endpointId)).rests_until?.getTime()).toBe(start + 180_000);
    // The next test succeeds, and everything flows again.
    answer = (response) => response.end('ok');
    expect(await workAt(start + 180_000)).toBeGreaterThan(5);
    expect(await healthOf(endpointId)).toMatchObject(FRESH_START);
  });

  it('remembers a rest when Redis loses everything', async () => {
    answer = (response) => response.writeHead(500).end();
    const { customerId } = await newEndpoint();
    const start = Date.now() + 60_000;
    for (let i = 0; i < 7; i += 1) await send(customerId);
    await workAt(start);
    await product.queue.forgetEverything();
    expect(await workAt(start + 30_000)).toBe(0);
    expect(receiver.received).toHaveLength(5);
  });

  it('checks for a rest in PostgreSQL when the queue does not know', async () => {
    const { customerId, endpointId } = await newEndpoint();
    const start = Date.now() + 60_000;
    await send(customerId);
    await product.db
      .updateTable('endpoints')
      .set({ rests_until: new Date(start + 5_000), rests_in_a_row: 1 })
      .where('id', '=', endpointId)
      .execute();
    const { item } = await product.queue.take(start, LOAN);
    await deliver({ ...product.workerParts, now: () => start }, item!);
    expect(receiver.received).toHaveLength(0);
    expect(await product.queue.take(start, LOAN)).toEqual({
      item: null,
      nextAt: start + 5_000,
    });
    const { body } = await account.call('GET', '/deliveries');
    expect(body.items[0]).toMatchObject({ status: 'waiting', attemptsStarted: 0 });
    expect(Date.parse(body.items[0].restsUntil)).toBe(start + 5_000);
  });

  it('pauses an endpoint that failed for five days, and resumes it afresh', async () => {
    answer = (response) => response.writeHead(500).end();
    const { customerId, endpointId } = await newEndpoint();
    const start = Date.now() + 60_000;
    await product.db
      .updateTable('endpoints')
      .set({
        usual_ms: 50,
        failures_in_a_row: 12,
        failing_since: new Date(start - 5 * DAY),
        rests_until: new Date(start - 1),
        rests_in_a_row: 6,
      })
      .where('id', '=', endpointId)
      .execute();
    for (let i = 0; i < 3; i += 1) await send(customerId);
    expect(await workAt(start)).toBeGreaterThan(0);
    expect(receiver.received).toHaveLength(1);
    const paused = await healthOf(endpointId);
    expect(paused.pause_reason).toMatch(/5 days/);
    const list = async () => (await account.call('GET', '/deliveries')).body.items;
    expect((await list()).map((d: { status: string }) => d.status)).toEqual([
      'held',
      'held',
      'held',
    ]);

    answer = (response) => response.end('ok');
    await account.call('POST', `/endpoints/${endpointId}/resume`);
    expect(await healthOf(endpointId)).toMatchObject(FRESH_START);
    await workAt(start + 1);
    expect(
      (await list()).every((d: { status: string }) => d.status === 'delivered'),
    ).toBe(true);
  });
});
