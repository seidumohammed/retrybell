import { createClient } from 'redis';

// Every unfinished delivery sits in one sorted set, scored by the time it is
// due. PostgreSQL holds the real record. If this set is lost, the sweep in the
// worker fills it again.
//
// Taking a delivery does not remove it. It moves its time to the end of the
// loan. A worker that finishes removes it or gives it a new time. If the worker
// dies, the loan's end arrives and another worker finds it there.

// One script runs from start to finish with nothing in between, so two workers
// cannot take the same delivery.
const TAKE = `
local first = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
if #first == 0 then return {'', ''} end
if tonumber(first[2]) > tonumber(ARGV[1]) then return {'', first[2]} end
redis.call('ZADD', KEYS[1], ARGV[2], first[1])
return {first[1], ''}
`;

const LONGEST_NAP = 1_000;

/** Something happened to a delivery, or to many when there is no ID. */
export interface Change {
  senderId: string;
  deliveryId: string | null;
}

export async function openQueue(url: string, prefix = 'retrybell') {
  const due = `${prefix}:due`;
  const bell = `${prefix}:bell`;
  const sweeper = `${prefix}:sweeper`;
  const changes = `${prefix}:changes`;
  const reconnectStrategy = (tries: number) => Math.min(100 * 2 ** tries, 5_000);
  // Fail at once while Redis is down, so that the API never hangs on it.
  const client = createClient({
    url,
    disableOfflineQueue: true,
    socket: { reconnectStrategy },
  });
  // Waiting for the bell blocks a connection, so it needs one of its own.
  const listener = createClient({ url, socket: { reconnectStrategy } });
  // Redis allows nothing else on a connection that is subscribed.
  const subscriber = createClient({ url, socket: { reconnectStrategy } });
  const clients = [client, listener, subscriber];
  for (const each of clients) each.on('error', () => undefined);
  await Promise.all(clients.map((each) => each.connect()));

  const watchers = new Set<(change: Change) => void>();
  await subscriber.subscribe(changes, (text) => {
    const change = JSON.parse(text) as Change;
    for (const watcher of watchers) watcher(change);
  });

  return {
    /** Add deliveries that are due now. Ones already here are left alone. */
    async add(deliveryIds: string[], now = Date.now()) {
      if (deliveryIds.length === 0) return;
      await client
        .multi()
        .zAdd(
          due,
          deliveryIds.map((value) => ({ value, score: now })),
          { condition: 'NX' },
        )
        // Wake a sleeping worker. The bell never needs many rings.
        .lPush(bell, '1')
        .lTrim(bell, 0, 99)
        .exec();
    },

    /**
     * Borrow the delivery that has been due longest. With none due, `nextAt`
     * says when the first one will be.
     */
    async take(now: number, loanMs: number) {
      const [id, nextAt] = (await client.eval(TAKE, {
        keys: [due],
        arguments: [String(now), String(now + loanMs)],
      })) as [string, string];
      return { id: id || null, nextAt: nextAt ? Number(nextAt) : null };
    },

    /** Sleep until the bell rings, the time comes, or a second has passed. */
    async nap(ms = LONGEST_NAP) {
      const time = Math.max(10, Math.min(ms, LONGEST_NAP));
      await listener.brPop(bell, time / 1000);
    },

    async schedule(deliveryId: string, at: number) {
      await client.zAdd(due, { value: deliveryId, score: at });
    },

    async remove(deliveryId: string) {
      await client.zRem(due, deliveryId);
    },

    /** One worker sweeps at a time. The turn ends by itself if it dies. */
    async startSweep(turnMs: number) {
      const reply = await client.set(sweeper, '1', {
        condition: 'NX',
        expiration: { type: 'PX', value: turnMs },
      });
      return reply === 'OK';
    },

    /**
     * Tell open dashboards about a change. This is only a hint for the screen,
     * so a failure here must never disturb a delivery.
     */
    async announce(change: Change) {
      await client.publish(changes, JSON.stringify(change)).catch(() => undefined);
    },

    onChange(watcher: (change: Change) => void) {
      watchers.add(watcher);
      return () => void watchers.delete(watcher);
    },

    /** Add one to a counter that starts again after some time. */
    async countUse(name: string, seconds: number) {
      const key = `${prefix}:uses:${name}`;
      const [count] = await client
        .multi()
        .incr(key)
        .expire(key, seconds, 'NX')
        .execTyped();
      return count;
    },

    /** Lose everything, as a Redis restart would. */
    async forgetEverything() {
      await client.del([due, bell, sweeper]);
    },

    size: () => client.zCard(due),

    close() {
      for (const each of clients) each.destroy();
    },
  };
}

export type Queue = Awaited<ReturnType<typeof openQueue>>;
