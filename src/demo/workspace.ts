import type { Transaction } from 'kysely';
import type { Database, Tables } from '../db/index.js';
import { newId } from '../ids.js';
import { encryptSecret, newSigningSecret } from '../security/secrets.js';
import type { BuiltInReceiver } from '../sending/built-in.js';
import { BUILT_IN_WAITS } from '../worker/retries.js';
import { SAMPLE_EVENTS } from './samples.js';

export const DEMO_MINUTES = 60;

const CUSTOMERS: [string, BuiltInReceiver][] = [
  ['Harbour Rooms', 'healthy'],
  ['Pine Street Hall', 'slow'],
  ['Studio Nine', 'recovers'],
  ['Quay Theatre', 'failing'],
  ['The Old Mill', 'gone'],
];

/** Fill a sender with made-up customers and a made-up past. */
export async function fillWithSamples(
  db: Database,
  options: {
    senderId: string;
    encryptionKey: Buffer;
    count: number;
    days: number;
    now?: Date;
  },
) {
  const { senderId, encryptionKey, count, days } = options;
  const now = (options.now ?? new Date()).getTime();
  // The same numbers every time, so every workspace tells the same story.
  const random = repeatableRandom(20261225);

  await db.transaction().execute(async (tx) => {
    const start = now - days * 24 * 60 * 60 * 1000;
    const places = CUSTOMERS.map(([name, receiver]) => {
      const endpointId = newId('end', start);
      return { name, receiver, customerId: newId('cus', start), endpointId };
    });
    // The mill closed near the end of the story. Everything since is held.
    const closedAt = now - (now - start) * 0.12;

    await tx
      .insertInto('customers')
      .values(
        places.map((p) => ({
          id: p.customerId,
          sender_id: senderId,
          name: p.name,
          created_at: new Date(start),
        })),
      )
      .execute();
    await tx
      .insertInto('endpoints')
      .values(
        places.map((p) => ({
          id: p.endpointId,
          sender_id: senderId,
          customer_id: p.customerId,
          url: `built-in:${p.receiver}`,
          built_in_receiver: p.receiver,
          encrypted_secret: encryptSecret(
            newSigningSecret(),
            p.endpointId,
            encryptionKey,
          ),
          created_at: new Date(start),
          usual_ms: p.receiver === 'slow' ? 4_100 : 100,
          paused_at: p.receiver === 'gone' ? new Date(closedAt) : null,
          pause_reason:
            p.receiver === 'gone' ? 'The receiver answered 410, gone.' : null,
        })),
      )
      .execute();

    const story = Array.from({ length: count }, (_, i) => {
      // Ends five minutes ago, so nothing here looks unfinished.
      const time = start + ((i + random()) / count) * (now - 5 * 60_000 - start);
      // Healthy places are the most common, as in real life.
      const place = places[[0, 0, 0, 0, 1, 2, 2, 3, 4][Math.floor(random() * 9)]!]!;
      const types = Object.keys(SAMPLE_EVENTS);
      const type = types[Math.floor(random() * types.length)]!;
      return tell(place, type, Math.floor(time), closedAt, random);
    });
    // The last lines of the story are fixed: one of each, whatever chance did.
    story.push(
      ...places.map((place, i) =>
        tell(place, 'booking.moved', now - (9 - i) * 60_000, closedAt, random),
      ),
    );

    const rows = story.map((s) => ({ ...s, sender_id: senderId }));
    for (let i = 0; i < rows.length; i += 500) {
      await insertStory(tx, rows.slice(i, i + 500));
    }
  });
}

type Story = ReturnType<typeof tell>;

function tell(
  place: { receiver: BuiltInReceiver; customerId: string; endpointId: string },
  type: string,
  time: number,
  closedAt: number,
  random: () => number,
) {
  const quick = () => 25 + Math.floor(random() * 160);
  const tries: [number, string, number][] =
    place.receiver === 'slow'
      ? [[200, 'Done, slowly', 4_000 + quick()]]
      : place.receiver === 'recovers'
        ? [
            [503, 'Restarting, please try again', quick()],
            [503, 'Restarting, please try again', quick()],
            [200, 'Back again. Thank you for trying', quick()],
          ]
        : place.receiver === 'failing'
          ? Array.from({ length: BUILT_IN_WAITS.length + 1 }, () => [
              500,
              'Error: the database is not available',
              quick(),
            ])
          : place.receiver === 'gone' && time >= closedAt
            ? []
            : [[200, 'Thank you', quick()]];

  const deliveryId = newId('dlv', time);
  let at = time + 40;
  const attempts = tries.map(([status, reply, ms], i) => {
    const started = at;
    at += ms + (BUILT_IN_WAITS[i] ?? 0) * (1 + 0.2 * random());
    return {
      delivery_id: deliveryId,
      number: i + 1,
      started_at: new Date(started),
      duration_ms: ms,
      result: status === 200 ? 'delivered' : 'bad_reply',
      status_code: status,
      reply,
    };
  });
  const last = attempts.at(-1);
  const status = !last ? 'held' : last.status_code === 200 ? 'delivered' : 'failed';
  return {
    time,
    type,
    customerId: place.customerId,
    endpointId: place.endpointId,
    eventId: newId('msg', time),
    deliveryId,
    attempts,
    status: status as 'held' | 'delivered' | 'failed',
    finishedAt: last ? new Date(last.started_at.getTime() + last.duration_ms) : null,
  };
}

async function insertStory(
  tx: Transaction<Tables>,
  story: (Story & { sender_id: string })[],
) {
  await tx
    .insertInto('events')
    .values(
      story.map((s) => ({
        id: s.eventId,
        sender_id: s.sender_id,
        customer_id: s.customerId,
        type: s.type,
        occurred_at: new Date(s.time),
        created_at: new Date(s.time),
        body: JSON.stringify({
          type: s.type,
          timestamp: new Date(s.time).toISOString(),
          data: SAMPLE_EVENTS[s.type],
        }),
      })),
    )
    .execute();
  await tx
    .insertInto('deliveries')
    .values(
      story.map((s) => ({
        id: s.deliveryId,
        sender_id: s.sender_id,
        event_id: s.eventId,
        endpoint_id: s.endpointId,
        status: s.status,
        attempts_started: s.attempts.length,
        created_at: new Date(s.time),
        finished_at: s.finishedAt,
      })),
    )
    .execute();
  const attempts = story.flatMap((s) => s.attempts);
  if (attempts.length > 0) await tx.insertInto('attempts').values(attempts).execute();
}

/** A small, well-known generator (mulberry32). Not for secrets. */
function repeatableRandom(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function createDemoWorkspace(db: Database, encryptionKey: Buffer) {
  const senderId = newId('snd');
  const endsAt = new Date(Date.now() + DEMO_MINUTES * 60_000);
  await db
    .insertInto('senders')
    .values({ id: senderId, name: 'Loftbook', demo_ends_at: endsAt })
    .execute();
  await fillWithSamples(db, { senderId, encryptionKey, count: 40, days: 3 });
  return { senderId, endsAt };
}

/** Delete demo workspaces that have ended, and sessions nobody can use. */
export async function clearExpired(db: Database, now = new Date()) {
  await db.deleteFrom('sessions').where('expires_at', '<=', now).execute();
  // Five minutes later than promised, so that running attempts can finish.
  const ended = await db
    .selectFrom('senders')
    .select('id')
    .where('demo_ends_at', '<=', new Date(now.getTime() - 5 * 60_000))
    .limit(20)
    .execute();
  for (const { id } of ended) {
    await db.transaction().execute(async (tx) => {
      await tx.deleteFrom('sessions').where('sender_id', '=', id).execute();
      await tx
        .deleteFrom('attempts')
        .where('delivery_id', 'in', (q) =>
          q.selectFrom('deliveries').select('id').where('sender_id', '=', id),
        )
        .execute();
      await tx.deleteFrom('deliveries').where('sender_id', '=', id).execute();
      await tx.deleteFrom('repeat_keys').where('sender_id', '=', id).execute();
      await tx.deleteFrom('events').where('sender_id', '=', id).execute();
      await tx.deleteFrom('endpoints').where('sender_id', '=', id).execute();
      await tx.deleteFrom('customers').where('sender_id', '=', id).execute();
      // The date is checked again, so an ordinary sender can never be deleted.
      await tx
        .deleteFrom('senders')
        .where('id', '=', id)
        .where('demo_ends_at', '<=', now)
        .execute();
    });
  }
  return ended.length;
}
