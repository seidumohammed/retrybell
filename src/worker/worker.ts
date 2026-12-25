import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import type { Logger } from 'pino';
import type { Database } from '../db/index.js';
import type { Queue } from '../queue/queue.js';
import { decryptSecret } from '../security/secrets.js';
import { signedHeaders } from '../security/signature.js';
import { clearExpired } from '../demo/workspace.js';
import type { BuiltInReceiver } from '../sending/built-in.js';
import type { Sender } from '../sending/send.js';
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
  /** Tests replace these two. */
  now?: () => number;
  random?: () => number;
}

export function startWorker(parts: WorkerParts) {
  const { queue, log, concurrency, loanMs = 60_000, sweepMs = 10_000 } = parts;
  const now = parts.now ?? Date.now;
  const running = new Set<Promise<void>>();
  const stopping = new AbortController();
  const stopped = () => stopping.signal.aborted;

  async function takeWork() {
    while (!stopped()) {
      if (running.size >= concurrency) {
        await Promise.race(running);
        continue;
      }
      try {
        const { id, nextAt } = await queue.take(now(), loanMs);
        if (id) {
          const task = deliver(parts, id)
            .catch((error: unknown) =>
              // Nothing is lost. The loan ends and the delivery is taken again.
              log.error({ err: error, delivery: id }, 'Attempt not finished'),
            )
            .finally(() => running.delete(task));
          running.add(task);
        } else {
          await queue.nap(nextAt === null ? undefined : nextAt - now());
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
      await Promise.all(running);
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
      .selectFrom('deliveries')
      .select(['id', sql<Date>`due_at`.as('due_at')])
      .where('due_at', '<=', time)
      .where(sql<boolean>`(due_at, id) > (${after.due_at}, ${after.id})`)
      .orderBy('due_at')
      .orderBy('id')
      .limit(SWEEP_PAGE)
      .execute();
    await queue.add(
      rows.map((row) => row.id),
      time.getTime(),
    );
    found += rows.length;
    if (rows.length < SWEEP_PAGE) return found;
    after = rows.at(-1)!;
  }
}

interface Job {
  attempt: number;
  senderId: string;
  builtIn: BuiltInReceiver | null;
  eventId: string;
  endpointId: string;
  url: string;
  encryptedSecret: string;
  body: string;
}

/** Make one attempt. No transaction is open while the receiver is called. */
export async function deliver(parts: WorkerParts, id: string) {
  const { db, queue, sender, encryptionKey, log } = parts;
  const now = parts.now ?? Date.now;

  const job = await claim(parts, id);
  if (!job) return;
  const change = { senderId: job.senderId, deliveryId: id };
  await queue.announce(change);

  const secret = decryptSecret(job.encryptedSecret, job.endpointId, encryptionKey);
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
    if (!mine) return false;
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
    return true;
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

  // 410 means "stop sending to me".
  if (outcome.statusCode === 410) {
    await pauseEndpoint(db, job.endpointId, finishedAt);
    // This may have held many others too.
    await queue.announce({ ...change, deliveryId: null });
  } else {
    await queue.announce(change);
  }

  // If Redis fails here, the loan's end brings the delivery back, and the check
  // in claim() puts it right.
  if (next.due_at) await queue.schedule(id, next.due_at.getTime());
  else await queue.remove(id);
}

/** Borrow the delivery in PostgreSQL, or put the queue right if we may not. */
async function claim(parts: WorkerParts, id: string): Promise<Job | null> {
  const { db, queue, loanMs = 60_000 } = parts;
  const time = new Date((parts.now ?? Date.now)());

  type Claimed = { job?: Job; dueAt?: Date | null; settledFor?: string };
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
      return { dueAt: null, settledFor: row.sender_id };
    };
    if (endpoint.deleted_at) return settle('cancelled');
    // A lost attempt counts. Otherwise a message that crashes workers would
    // crash them for ever.
    const { length } = waitsFor(endpoint.built_in_receiver, parts.waits);
    if (row.attempts_started > length) return settle('failed');
    if (endpoint.paused_at) return settle('held');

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
        senderId: row.sender_id,
        builtIn: endpoint.built_in_receiver,
        eventId: row.event_id,
        endpointId: row.endpoint_id,
        url: endpoint.url,
        encryptedSecret: endpoint.encrypted_secret,
        body,
      },
    };
  });

  if (result.job) return result.job;
  if (result.dueAt) await queue.schedule(id, result.dueAt.getTime());
  else await queue.remove(id);
  if (result.settledFor) {
    await queue.announce({ senderId: result.settledFor, deliveryId: id });
  }
  return null;
}

/** Stop sending to an endpoint. Its deliveries are held, not thrown away. */
async function pauseEndpoint(db: Database, endpointId: string, time: Date) {
  await db.transaction().execute(async (tx) => {
    const paused = await tx
      .updateTable('endpoints')
      .set({ paused_at: time, pause_reason: 'The receiver answered 410, gone.' })
      .where('id', '=', endpointId)
      .where('paused_at', 'is', null)
      .returning('id')
      .executeTakeFirst();
    if (!paused) return;
    await tx
      .updateTable('deliveries')
      .set({ status: 'held', due_at: null })
      .where('endpoint_id', '=', endpointId)
      .where('status', '=', 'waiting')
      .execute();
  });
}
