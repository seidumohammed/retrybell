import { createClient } from 'redis';
import { SCRIPTS } from './scripts.js';

// Redis decides what to send next, and PostgreSQL holds the real record. If
// Redis loses everything, the sweep in the worker fills it again.
//
// Each endpoint has its own line, and workers take turns between the lines. See
// scripts.ts for how that works. Taking a delivery puts it on loan. If a worker
// dies, the loan's end arrives and the delivery goes back in its line.

export interface Limits {
  /** Attempts running at once, over all workers. */
  perEndpoint: number;
  perSender: number;
}
export const LIMITS: Limits = { perEndpoint: 5, perSender: 20 };

/** What decides how an endpoint's line is served. */
export interface LineRules {
  isSlow: boolean;
  oneAtATime: boolean;
  /** The end of a rest, or 0. */
  notBefore: number;
}

/** A delivery, and whose line it is in. */
export interface Item {
  id: string;
  endpointId: string;
  senderId: string;
}
export interface NewItem extends Item {
  dueAt: number;
  rules: LineRules;
}

const lineOf = (item: Omit<Item, 'id'>) => `${item.senderId}:${item.endpointId}`;
const write = (rules: LineRules) =>
  `${rules.isSlow ? 1 : 0} ${rules.oneAtATime ? 1 : 0} ${rules.notBefore}`;

const LONGEST_NAP = 1_000;

/** Something happened to a delivery, or to many when there is no ID. */
export interface Change {
  senderId: string;
  deliveryId: string | null;
}

export async function openQueue(
  url: string,
  prefix = 'retrybell',
  limits: Limits = LIMITS,
) {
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

  /** Send only the script's fingerprint. Redis asks for the text if needed. */
  async function run(name: keyof typeof SCRIPTS, now: number, ...rest: string[]) {
    const { text, sha } = SCRIPTS[name];
    const options = {
      keys: [prefix],
      arguments: [now, limits.perEndpoint, limits.perSender].map(String).concat(rest),
    };
    try {
      return await client.evalSha(sha, options);
    } catch (error) {
      if (!String(error).includes('NOSCRIPT')) throw error;
      return client.eval(text, options);
    }
  }

  return {
    /** Add deliveries. Ones already waiting or running are left alone. */
    async add(items: NewItem[], now = Date.now()) {
      if (items.length === 0) return;
      const groups = new Map<string, [string, string, [string, number][]]>();
      for (const item of items) {
        const line = lineOf(item);
        const group = groups.get(line) ?? [line, write(item.rules), []];
        group[2].push([item.id, item.dueAt]);
        groups.set(line, group);
      }
      await run('add', now, JSON.stringify([...groups.values()]));
    },

    /**
     * Borrow one delivery from the line whose turn it is. With none ready,
     * `nextAt` says when to look again.
     */
    async take(now: number, loanMs: number, slowAllowed = true) {
      const [line, id, nextAt, slow] = (await run(
        'take',
        now,
        String(now + loanMs),
        slowAllowed ? '1' : '',
      )) as [string, string, string, string];
      if (!line) return { item: null, nextAt: nextAt ? Number(nextAt) : null };
      const [senderId, endpointId] = line.split(':') as [string, string];
      return {
        item: { id, senderId, endpointId, isSlow: slow === '1' },
        nextAt: null,
      };
    },

    /** End a loan. With a time, the delivery goes back in its line. */
    async finish(item: Item, at: number | null, rules?: LineRules, now = Date.now()) {
      await run(
        'finish',
        now,
        lineOf(item),
        item.id,
        at === null ? '' : String(at),
        rules ? write(rules) : '',
      );
    },

    /** For an endpoint that a person has resumed. */
    async changeRules(line: Omit<Item, 'id'>, rules: LineRules, now = Date.now()) {
      await run('changeRules', now, lineOf(line), write(rules));
    },

    /** Sleep until the bell rings, the time comes, or a second has passed. */
    async nap(ms = LONGEST_NAP) {
      const time = Math.max(10, Math.min(ms, LONGEST_NAP));
      await listener.brPop(bell, time / 1000);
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
      for await (const keys of client.scanIterator({ MATCH: `${prefix}:*` })) {
        if (keys.length > 0) await client.del(keys);
      }
    },

    size: async () => Number(await run('size', 0)),

    close() {
      for (const each of clients) each.destroy();
    },
  };
}

export type Queue = Awaited<ReturnType<typeof openQueue>>;
