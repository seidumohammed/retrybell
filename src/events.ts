import { createHash } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import type { Database, Tables } from './db/index.js';
import { notFound, Refusal } from './errors.js';
import { newId } from './ids.js';
import type { NewItem } from './queue/queue.js';
import { HEALTH_COLUMNS, rulesFor } from './worker/health.js';

export const BODY_LIMIT = 256 * 1024;
const REPEAT_KEY_HOURS = 24;

export interface NewEvent {
  senderId: string;
  customerId: string;
  type: string;
  occurredAt?: Date | undefined;
  data: Record<string, unknown>;
  repeatKey?: string | undefined;
}

/** Save an event and one delivery for each endpoint that wants it. */
export async function saveEvent(db: Database, input: NewEvent) {
  const now = new Date();
  const occurredAt = input.occurredAt ?? now;
  const body = JSON.stringify({
    type: input.type,
    timestamp: occurredAt.toISOString(),
    data: input.data,
  });
  if (Buffer.byteLength(body) > BODY_LIMIT) {
    throw new Refusal(413, 'too_large', 'An event can be at most 256 KB.');
  }
  const eventId = newId('msg');

  return db.transaction().execute(async (tx) => {
    const customer = await tx
      .selectFrom('customers')
      .select('id')
      .where('id', '=', input.customerId)
      .where('sender_id', '=', input.senderId)
      .executeTakeFirst();
    if (!customer) throw notFound();

    if (input.repeatKey) {
      const first = await claimRepeatKey(tx, {
        senderId: input.senderId,
        key: input.repeatKey,
        eventId,
        now,
        // A missing time stays missing here. It must not become "now", which
        // would make every repeat look different.
        content: [
          input.customerId,
          input.type,
          input.occurredAt?.toISOString() ?? null,
          input.data,
        ],
      });
      if (first) return { ...first, repeated: true };
    }

    await tx
      .insertInto('events')
      .values({
        id: eventId,
        sender_id: input.senderId,
        customer_id: input.customerId,
        type: input.type,
        occurred_at: occurredAt,
        body,
      })
      .execute();
    const endpoints = await tx
      .selectFrom('endpoints')
      .select(['id', 'event_types', 'paused_at', ...HEALTH_COLUMNS])
      .where('customer_id', '=', input.customerId)
      .where('deleted_at', 'is', null)
      .orderBy('id')
      .forShare() // None can be paused or resumed until this is saved.
      .execute();
    const deliveries = endpoints
      .filter((e) => e.event_types.length === 0 || e.event_types.includes(input.type))
      .map((e) => ({
        id: newId('dlv'),
        sender_id: input.senderId,
        event_id: eventId,
        endpoint_id: e.id,
        status: e.paused_at ? ('held' as const) : ('waiting' as const),
        due_at: e.paused_at ? null : now,
      }));
    if (deliveries.length > 0) {
      await tx.insertInto('deliveries').values(deliveries).execute();
    }
    return {
      eventId,
      deliveries: deliveries.length,
      ready: deliveries
        .filter((d) => d.due_at)
        .map((d): NewItem => ({
          id: d.id,
          senderId: d.sender_id,
          endpointId: d.endpoint_id,
          dueAt: now.getTime(),
          rules: rulesFor(endpoints.find((e) => e.id === d.endpoint_id)!),
        })),
      repeated: false,
    };
  });
}

/**
 * Use a sender's own key for a new event. If the key was used in the last 24
 * hours, return the first event instead. Two requests with the same key cannot
 * both win: the second waits here until the first has finished.
 */
async function claimRepeatKey(
  tx: Transaction<Tables>,
  ask: { senderId: string; key: string; eventId: string; now: Date; content: unknown },
) {
  const content = createHash('sha256')
    .update(JSON.stringify(ask.content))
    .digest('hex');
  const values = {
    content_fingerprint: content,
    event_id: ask.eventId,
    expires_at: new Date(ask.now.getTime() + REPEAT_KEY_HOURS * 60 * 60 * 1000),
  };
  const won = await tx
    .insertInto('repeat_keys')
    .values({ sender_id: ask.senderId, key: ask.key, ...values })
    .onConflict((conflict) =>
      conflict
        .columns(['sender_id', 'key'])
        .doUpdateSet(values)
        .where('repeat_keys.expires_at', '<=', ask.now),
    )
    .returning('key')
    .executeTakeFirst();
  if (won) return null;

  const first = await tx
    .selectFrom('repeat_keys as k')
    .select((q) => [
      'k.content_fingerprint',
      'k.event_id',
      q
        .selectFrom('deliveries as d')
        .select(sql<number>`count(*)::int`.as('count'))
        .whereRef('d.event_id', '=', 'k.event_id')
        .as('deliveries'),
    ])
    .where('k.sender_id', '=', ask.senderId)
    .where('k.key', '=', ask.key)
    .executeTakeFirstOrThrow();
  if (first.content_fingerprint !== content) {
    throw new Refusal(
      409,
      'key_already_used',
      'This Idempotency-Key was already used for a different event.',
    );
  }
  return {
    eventId: first.event_id,
    deliveries: first.deliveries ?? 0,
    ready: [] as NewItem[],
  };
}
