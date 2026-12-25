import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { SAMPLE_EVENTS } from '../demo/samples.js';
import { saveEvent } from '../events.js';
import type { Queue } from '../queue/queue.js';
import { addressExamples } from './address-examples.js';
import { addLive } from './live.js';
import { limit } from './sessions.js';

const HOUR = 3600;
const DAYS = 7;
const MOST_SHOWN = 50;

const sampleEvent = z.strictObject({
  customerId: z.string().max(40),
  type: z.string().refine((type) => Object.hasOwn(SAMPLE_EVENTS, type), 'is unknown'),
});

/** Routes that only the dashboard needs. */
export function addDashboard(
  v1: FastifyInstance,
  parts: {
    db: Database;
    queue: Pick<Queue, 'add' | 'announce' | 'countUse' | 'onChange'>;
  },
) {
  const { db, queue } = parts;

  v1.get('/live', addLive(v1, queue));

  v1.get('/address-examples', async () => ({ items: await addressExamples() }));

  v1.get('/sample-events', () => ({ items: SAMPLE_EVENTS }));

  // The body may only name a sample, so nobody can store their own text.
  v1.post('/sample-events', { config: { demo: true } }, async (request, reply) => {
    const { customerId, type } = sampleEvent.parse(request.body);
    await limit(queue, `sample:${request.senderId}`, 60, HOUR);
    await limit(queue, 'sample:everyone', 5_000, 24 * HOUR);
    const saved = await saveEvent(db, {
      senderId: request.senderId,
      customerId,
      type,
      data: SAMPLE_EVENTS[type]!,
    });
    await queue.add(saved.ready).catch((error: unknown) => {
      request.log.error({ err: error, event: saved.eventId }, 'Saved but not queued');
    });
    await queue.announce({ senderId: request.senderId, deliveryId: null });
    return reply.code(202).send({ id: saved.eventId, deliveries: saved.deliveries });
  });

  v1.get('/overview', async (request) => {
    const since = new Date(Date.now() - DAYS * 24 * HOUR * 1000);
    const customers = await db
      .selectFrom('customers')
      .select(['id', 'name'])
      .where('sender_id', '=', request.senderId)
      .orderBy('id', 'desc')
      .limit(MOST_SHOWN)
      .execute();
    const endpoints = customers.length
      ? await db
          .selectFrom('endpoints')
          .select([
            'id',
            'customer_id as customerId',
            'url',
            'built_in_receiver as builtInReceiver',
            'event_types as eventTypes',
            'paused_at as pausedAt',
            'pause_reason as pauseReason',
            'rests_until as restsUntil',
            'usual_ms as usualMs',
            'failures_in_a_row as failuresInARow',
          ])
          .where(
            'customer_id',
            'in',
            customers.map((c) => c.id),
          )
          .where('deleted_at', 'is', null)
          .orderBy('id')
          .execute()
      : [];
    const counts = await db
      .selectFrom('deliveries')
      .select([
        'endpoint_id as endpointId',
        'status',
        sql<number>`count(*)::int`.as('n'),
      ])
      .where('sender_id', '=', request.senderId)
      .where('created_at', '>=', since)
      .groupBy(['endpoint_id', 'status'])
      .execute();
    const total = (statuses: string[], endpointId?: string) =>
      counts
        .filter((c) => statuses.includes(c.status))
        .filter((c) => !endpointId || c.endpointId === endpointId)
        .reduce((sum, c) => sum + c.n, 0);
    const summary = (endpointId?: string) => ({
      delivered: total(['delivered'], endpointId),
      waiting: total(['waiting', 'sending'], endpointId),
      failed: total(['failed'], endpointId),
      held: total(['held'], endpointId),
    });
    return {
      days: DAYS,
      totals: summary(),
      customers: customers.map((customer) => ({
        ...customer,
        endpoints: endpoints
          .filter((e) => e.customerId === customer.id)
          .map((e) => ({ ...e, counts: summary(e.id) })),
      })),
    };
  });
}
