import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import type { Logger } from 'pino';
import type { Database } from '../db/index.js';
import type { Item, LineRules, Queue } from '../queue/queue.js';
import { decryptSecret } from '../security/secrets.js';
import { signedHeaders } from '../security/signature.js';
import { clearExpired } from '../demo/workspace.js';
import type { BuiltInReceiver } from '../sending/built-in.js';
import type { Sender } from '../sending/send.js';
import {
  hasFailedForDays,
  healthAfter,
  HEALTH_COLUMNS,
  type Health,
  rulesFor,
  SLOW_MS,
} from './health.js';
import { waitAfter, waitsFor } from './retries.js';

const SWEEP_PAGE = 1_000;

export interface WorkerParts {
  db: Database;
  queue: Queue;
  sender: Sender;
  encryptionKey: Buffer;
  log: Pick<Logger, 'info' | 'warn' | 'error'>;
  concurrency: number;
  /** Must be much longer than one attempt can take. */
  loanMs?: number;
  sweepMs?: number;
  waits?: number[];
  /** The part of the places that slow endpoints may use together. */
  slowShare?: number;
  /** Tests replace these two. */
  now?: () => number;
  random?: () => number;
}

export function startWorker(parts: WorkerParts) {
  const { queue, log, concurrency, loanMs = 60_000, sweepMs = 10_000 } = parts;
  const now = parts.now ?? Date.now;
  const running = new Map<Promise<void>, { isSlow: boolean; since: number }>();
  const slowPlaces = Math.max(1, Math.floor(concurrency * (parts.slowShare ?? 0.5)));
  let ended = 0;
  /** An attempt that is taking long counts too, whatever we expected of it. */
  const slowRunning = () =>
    [...running.values()].filter(
      (task) => task.isSlow || performance.now() - task.since > SLOW_MS,
    ).length;
  const stopping = new AbortController();
  const stopped = () => stopping.signal.aborted;

  // One nap at a time. A second one would sleep through the first one's bell.
  let napping: Promise<void> | undefined;
  function nap(ms?: number) {
    napping ??= queue.nap(ms).finally(() => (napping = undefined));
    napping.catch(() => undefined); // It may end after everything has stopped.
    return napping;
  }

  async function takeWork() {
    while (!stopped()) {
      if (running.size >= concurrency) {
        await Promise.race(running.keys());
        continue;
      }
      try {
        const endedBefore = ended;
        const slowAllowed = slowRunning() < slowPlaces;
        const { item, nextAt } = await queue.take(now(), loanMs, slowAllowed);
        if (item) {
          const task = deliver(parts, item)
            .catch((error: unknown) =>
              // Nothing is lost. The loan ends and the delivery is taken again.
              log.error({ err: error, delivery: item.id }, 'Attempt not finished'),
            )
            .finally(() => {
              running.delete(task);
              ended += 1;
            });
          running.set(task, { isSlow: item.isSlow, since: performance.now() });
        } else if (ended === endedBefore) {
          // Had one ended while we looked, there could be a free place that we
          // missed. Then we look again before sleeping.
          //
          // A finished attempt also wakes us, because it may free a slow place.
          await Promise.race([
            nap(nextAt === null ? undefined : nextAt - now()),
            ...running.keys(),
          ]);
        }
      } catch {
        log.error('Redis did not answer. Trying again.');
        await sleep(500);
      }
    }
  }

  async function sweepOften() {
    while (!stopped()) {
      try {
        if (await queue.startSweep(sweepMs * 0.9)) {
          await sweep(parts);
          await clearExpired(parts.db, new Date(now()));
        }
      } catch (error) {
        log.error({ err: error }, 'Sweep not finished');
      }
      await sleep(sweepMs, undefined, { signal: stopping.signal }).catch(
        () => undefined,
      );
    }
  }

  const loops = [takeWork(), sweepOften()];
  return {
    /** Take no more work, then let running attempts finish. */
    async stop() {
      stopping.abort();
      await Promise.all(loops);
      await Promise.all(running.keys());
    },
  };
}

/**
 * Put every delivery that is due back in the queue. This repairs whatever
 * Redis lost, and anything saved while Redis was down. Deliveries that are
 * already queued stay as they are.
 */
export async function sweep({ db, queue, now = Date.now }: WorkerParts) {
  const time = new Date(now());
  // Whole milliseconds everywhere, because JavaScript dates hold no more.
  let after = { due_at: new Date(0), id: '' };
  let found = 0;
  for (;;) {
    const rows = await db
      .selectFrom('deliveries as d')
      .innerJoin('endpoints as e', 'e.id', 'd.endpoint_id')
      .select(['d.id', 'd.sender_id', 'd.endpoint_id'])
      .select(sql<Date>`d.due_at`.as('due_at'))
      .select(HEALTH_COLUMNS.map((column) => `e.${column}` as const))
      .where('d.due_at', '<=', time)
      .where(sql<boolean>`(d.due_at, d.id) > (${after.due_at}, ${after.id})`)
      .orderBy('d.due_at')
      .orderBy('d.id')
      .limit(SWEEP_PAGE)
      .execute();
    await queue.add(
      rows.map((row) => ({
        id: row.id,
        senderId: row.sender_id,
        endpointId: row.endpoint_id,
        dueAt: row.due_at.getTime(),
        rules: rulesFor(row),
      })),
      time.getTime(),
    );
    found += rows.length;
    if (rows.length < SWEEP_PAGE) return found;
    after = rows.at(-1)!;
  }
}

interface Job {
  attempt: number;
  builtIn: BuiltInReceiver | null;
  eventId: string;
  url: string;
  encryptedSecret: string;
  body: string;
}

/** Make one attempt. No transaction is open while the receiver is called. */
export async function deliver(parts: WorkerParts, item: Item) {
  const { db, queue, sender, encryptionKey, log } = parts;
  const { id, endpointId } = item;
  const now = parts.now ?? Date.now;

  const job = await claim(parts, item);
  if (!job) return;
  const change = { senderId: item.senderId, deliveryId: id };
  await queue.announce(change);

  const secret = decryptSecret(job.encryptedSecret, endpointId, encryptionKey);
  const headers = signedHeaders(secret, job.eventId, job.body, new Date(now()));
  const outcome = job.builtIn
    ? await sender.sendBuiltIn(job.builtIn, headers, job.body)
    : await sender.send(job.url, headers, job.body);

  const finishedAt = new Date(now());
  const wait = waitAfter(
    job.attempt,
    outcome.retryAfterMs,
    waitsFor(job.builtIn, parts.waits),
    parts.random,
  );
  const next =
    outcome.result === 'delivered'
      ? { status: 'delivered' as const, due_at: null, finished_at: finishedAt }
      : wait === null
        ? { status: 'failed' as const, due_at: null, finished_at: finishedAt }
        : { status: 'waiting' as const, due_at: new Date(finishedAt.getTime() + wait) };

  const saved = await db.transaction().execute(async (tx) => {
    // The endpoint first, as in claim().
    const endpoint = await tx
      .selectFrom('endpoints')
      .select([...HEALTH_COLUMNS, 'paused_at'])
      .where('id', '=', endpointId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!endpoint) return null;
    // The attempt number is also the number of the loan. If the loan ended and
    // another worker took over, the number has moved on and nothing matches.
    const mine = await tx
      .updateTable('deliveries')
      .set(next)
      .where('id', '=', id)
      .where('status', '=', 'sending')
      .where('attempts_started', '=', job.attempt)
      .returning('id')
      .executeTakeFirst();
    if (!mine) return null;
    await tx
      .insertInto('attempts')
      .values({
        delivery_id: id,
        number: job.attempt,
        started_at: outcome.startedAt,
        duration_ms: outcome.durationMs,
        result: outcome.result,
        status_code: outcome.statusCode,
        reply: outcome.reply,
      })
      .execute();

    const { paused_at, ...old } = endpoint;
    const health = healthAfter(
      old,
      {
        delivered: outcome.result === 'delivered',
        durationMs: outcome.durationMs,
        isDemo: job.builtIn !== null,
      },
      finishedAt.getTime(),
    );
    const pauseReason =
      // 410 means "stop sending to me".
      outcome.statusCode === 410
        ? 'The receiver answered 410, gone.'
        : hasFailedForDays(health, finishedAt.getTime())
          ? 'Every attempt has failed for 5 days.'
          : null;
    const pauses = pauseReason !== null && paused_at === null;
    await tx
      .updateTable('endpoints')
      .set({
        ...health,
        ...(pauses ? { paused_at: finishedAt, pause_reason: pauseReason } : {}),
      })
      .where('id', '=', endpointId)
      .execute();
    if (pauses) {
      // Its deliveries are held, not thrown away.
      await tx
        .updateTable('deliveries')
        .set({ status: 'held', due_at: null })
        .where('endpoint_id', '=', endpointId)
        .where('status', '=', 'waiting')
        .execute();
    }
    return { pauses, rules: rulesFor(health), startsRest: startsRest(old, health) };
  });
  if (!saved) {
    log.warn(
      { delivery: id, attempt: job.attempt },
      'Too late, another worker took over',
    );
    return;
  }

  log.info(
    {
      delivery: id,
      attempt: job.attempt,
      result: outcome.result,
      status: outcome.statusCode,
      ms: outcome.durationMs,
      next: next.status,
    },
    'Attempt finished',
  );

  // A pause or a rest changes what many other deliveries show.
  if (saved.pauses || saved.startsRest) {
    log.info({ endpoint: endpointId, paused: saved.pauses }, 'Endpoint stopped');
    await queue.announce({ ...change, deliveryId: null });
  } else {
    await queue.announce(change);
  }

  // If Redis fails here, the loan's end brings the delivery back, and the check
  // in claim() puts it right.
  await queue.finish(
    item,
    saved.pauses ? null : (next.due_at?.getTime() ?? null),
    saved.rules,
    now(),
  );
}

const startsRest = (old: Health, health: Health) =>
  health.rests_until?.getTime() !== old.rests_until?.getTime();

/** Borrow the delivery in PostgreSQL, or put the queue right if we may not. */
async function claim(parts: WorkerParts, item: Item): Promise<Job | null> {
  const { db, queue, loanMs = 60_000 } = parts;
  const { id } = item;
  const time = new Date((parts.now ?? Date.now)());

  type Claimed = {
    job?: Job;
    dueAt?: Date | null;
    rules?: LineRules;
    settled?: boolean;
  };
  const result = await db.transaction().execute(async (tx): Promise<Claimed> => {
    // Always lock the endpoint first, then its delivery. Pausing and deleting
    // do the same. In different orders, two of them could wait for each other
    // for ever. The lock also means that the endpoint cannot be paused or
    // resumed until we have finished deciding.
    const endpoint = await tx
      .selectFrom('endpoints')
      .select([
        'url',
        'encrypted_secret',
        'deleted_at',
        'paused_at',
        'built_in_receiver',
        ...HEALTH_COLUMNS,
      ])
      .where('id', '=', (q) =>
        q.selectFrom('deliveries').select('endpoint_id').where('id', '=', id),
      )
      .forShare()
      .executeTakeFirst();
    if (!endpoint) return { dueAt: null };
    const row = await tx
      .selectFrom('deliveries')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!row?.due_at) return { dueAt: null };
    // Someone else has it, or it is not time yet.
    if (row.due_at > time) return { dueAt: row.due_at };

    if (row.status === 'sending') {
      // The loan ended without a result, so that worker died. We cannot know if
      // the receiver got the message, and the record says so.
      await tx
        .insertInto('attempts')
        .values({
          delivery_id: id,
          number: row.attempts_started,
          started_at: new Date(row.due_at.getTime() - loanMs),
          duration_ms: null,
          result: 'interrupted',
          status_code: null,
          reply: null,
        })
        .execute();
    }

    const settle = async (status: 'cancelled' | 'held' | 'failed') => {
      await tx
        .updateTable('deliveries')
        .set({ status, due_at: null, finished_at: status === 'held' ? null : time })
        .where('id', '=', id)
        .execute();
      return { dueAt: null, settled: true };
    };
    if (endpoint.deleted_at) return settle('cancelled');
    // A lost attempt counts. Otherwise a message that crashes workers would
    // crash them for ever.
    const { length } = waitsFor(endpoint.built_in_receiver, parts.waits);
    if (row.attempts_started > length) return settle('failed');
    if (endpoint.paused_at) return settle('held');
    // Redis may not know about a rest yet. Waiting for it uses no attempt.
    if (endpoint.rests_until && endpoint.rests_until > time) {
      return { dueAt: row.due_at, rules: rulesFor(endpoint) };
    }

    const { attempts_started: attempt } = await tx
      .updateTable('deliveries')
      .set({
        status: 'sending',
        due_at: new Date(time.getTime() + loanMs),
        attempts_started: sql`attempts_started + 1`,
      })
      .where('id', '=', id)
      .returning('attempts_started')
      .executeTakeFirstOrThrow();
    const { body } = await tx
      .selectFrom('events')
      .select('body')
      .where('id', '=', row.event_id)
      .executeTakeFirstOrThrow();
    return {
      job: {
        attempt,
        builtIn: endpoint.built_in_receiver,
        eventId: row.event_id,
        url: endpoint.url,
        encryptedSecret: endpoint.encrypted_secret,
        body,
      },
    };
  });

  if (result.job) return result.job;
  await queue.finish(
    item,
    result.dueAt?.getTime() ?? null,
    result.rules,
    time.getTime(),
  );
  if (result.settled) {
    await queue.announce({ senderId: item.senderId, deliveryId: id });
  }
  return null;
}
