import Fastify, { type FastifyBaseLogger } from 'fastify';
import { sql } from 'kysely';
import { jsonArrayFrom } from 'kysely/helpers/postgres';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { notFound, Refusal } from '../errors.js';
import { BODY_LIMIT, saveEvent } from '../events.js';
import { newId } from '../ids.js';
import type { Queue } from '../queue/queue.js';
import {
  AddressError,
  checkUrl,
  publicAddresses,
  type Resolve,
} from '../security/address.js';
import { encryptSecret, newSigningSecret } from '../security/secrets.js';
import { FRESH_START, HEALTH_COLUMNS, rulesFor } from '../worker/health.js';
import { waitsFor } from '../worker/retries.js';
import { addDashboard } from './dashboard.js';
import { addPages } from './pages.js';
import { addSessions } from './sessions.js';

export const ENDPOINTS_PER_CUSTOMER = 20;

interface Parts {
  db: Database;
  queue: Pick<Queue, 'add' | 'announce' | 'changeRules' | 'countUse' | 'onChange'>;
  encryptionKey: Buffer;
  localTestReceiver?: string | undefined;
  resolve?: Resolve;
  waits?: number[] | undefined;
  /** For each sender, over all of its API keys. */
  requestsPerMinute?: number;
  demoEnabled?: boolean;
  secureCookies?: boolean;
  visitorAddressHeader?: string | undefined;
  /** The built dashboard. Without it, only the API is served. */
  pagesFolder?: string | undefined;
  logger?: FastifyBaseLogger;
}

const name = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^\P{Cc}*$/u, 'must not contain control characters');
const eventType = z
  .string()
  .max(100)
  .regex(/^[a-z0-9_]+(\.[a-z0-9_]+)*$/, 'must look like booking.confirmed');
const id = z.string().regex(/^[a-z]{3}_[0-9a-z]{26}$/);

const newCustomer = z.strictObject({ name });
const newEndpoint = z.strictObject({
  url: z.string().max(2000),
  eventTypes: z.array(eventType).max(50).default([]),
});
const newEvent = z.strictObject({
  customerId: id,
  type: eventType,
  occurredAt: z.iso
    .datetime({ offset: true })
    .transform((text) => new Date(text))
    .optional(),
  data: z.record(z.string(), z.unknown()),
});
const repeatKey = z
  .string()
  .regex(/^[\x21-\x7e]{1,200}$/, 'must be 1 to 200 characters without spaces')
  .optional();
const pageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  before: id.optional(),
});
const deliveryQuery = pageQuery.extend({
  status: z
    .enum(['waiting', 'sending', 'held', 'delivered', 'failed', 'cancelled'])
    .optional(),
  /** Only those that need a person: failed or held. */
  attention: z.stringbool().optional(),
  customerId: id.optional(),
});

function pathId(params: unknown): string {
  const result = z.object({ id }).safeParse(params);
  if (!result.success) throw notFound();
  return result.data.id;
}

/** One page, newest first. `next` goes into ?before= to get the following page. */
function page<T extends { id: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  return { items, next: rows.length > limit ? items.at(-1)!.id : null };
}

export function buildApp(parts: Parts) {
  const { db, queue, encryptionKey, localTestReceiver, resolve } = parts;
  const app = Fastify({
    // Room for the other fields. The event body has its own exact check below.
    bodyLimit: BODY_LIMIT + 4096,
    ...(parts.logger ? { loggerInstance: parts.logger } : {}),
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof Refusal) {
      if (error.retryAfter) reply.header('retry-after', error.retryAfter);
      return reply
        .code(error.statusCode)
        .send({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof AddressError) {
      return reply
        .code(422)
        .send({ error: { code: error.problem, message: error.message } });
    }
    if (error instanceof z.ZodError) {
      const problems = error.issues.map((issue) => ({
        field: issue.path.join('.'),
        problem: issue.message,
      }));
      return reply.code(422).send({
        error: { code: 'not_valid', message: 'Some fields are not valid.', problems },
      });
    }
    const status = error.statusCode ?? 500;
    if (status < 500) {
      const code = status === 413 ? 'too_large' : 'bad_request';
      return reply.code(status).send({ error: { code, message: error.message } });
    }
    request.log.error({ err: error }, 'Request failed');
    return reply.code(500).send({
      error: { code: 'server_error', message: 'Something went wrong on our side.' },
    });
  });

  // Browsers open spare connections that never send anything, and closing would
  // wait for them. Requests in progress get three seconds to finish.
  app.addHook('preClose', async () => {
    setTimeout(() => app.server.closeAllConnections(), 3_000).unref();
  });

  app.get('/healthz', () => ({ ok: true }));
  addPages(app, parts.pagesFolder);
  const identify = addSessions(app, {
    db,
    queue,
    encryptionKey,
    requestsPerMinute: parts.requestsPerMinute ?? 1_200,
    demoEnabled: parts.demoEnabled ?? false,
    secureCookies: parts.secureCookies ?? false,
    visitorAddressHeader: parts.visitorAddressHeader,
  });

  app.register(
    async (v1) => {
      // This runs before the body is read, so a stranger cannot make us parse
      // large requests.
      v1.addHook('onRequest', identify);
      addDashboard(v1, { db, queue });

      const customerOf = async (senderId: string, customerId: string) => {
        const row = await db
          .selectFrom('customers')
          .select(['id', 'name', 'created_at as createdAt'])
          .where('id', '=', customerId)
          .where('sender_id', '=', senderId)
          .executeTakeFirst();
        if (!row) throw notFound();
        return row;
      };

      v1.post('/customers', async (request, reply) => {
        const input = newCustomer.parse(request.body);
        const row = await db
          .insertInto('customers')
          .values({ id: newId('cus'), sender_id: request.senderId, name: input.name })
          .returning(['id', 'name', 'created_at as createdAt'])
          .executeTakeFirstOrThrow();
        return reply.code(201).send(row);
      });

      v1.get('/customers', async (request) => {
        const { limit, before } = pageQuery.parse(request.query);
        const rows = await db
          .selectFrom('customers')
          .select(['id', 'name', 'created_at as createdAt'])
          .where('sender_id', '=', request.senderId)
          .$if(!!before, (q) => q.where('id', '<', before!))
          .orderBy('id', 'desc')
          .limit(limit + 1)
          .execute();
        return page(rows, limit);
      });

      v1.post('/customers/:id/endpoints', async (request, reply) => {
        const customer = await customerOf(request.senderId, pathId(request.params));
        const input = newEndpoint.parse(request.body);
        // This check gives a quick, clear answer. The one that protects us runs
        // again on every connection, because names can change.
        const url = checkUrl(input.url, localTestReceiver);
        if (url.origin !== localTestReceiver)
          await publicAddresses(url.hostname, resolve);

        const endpointId = newId('end');
        const secret = newSigningSecret();
        await db.transaction().execute(async (tx) => {
          // Lock the customer so two requests cannot both take the last place.
          await tx
            .selectFrom('customers')
            .select('id')
            .where('id', '=', customer.id)
            .forUpdate()
            .execute();
          const { count } = await tx
            .selectFrom('endpoints')
            .select(sql<number>`count(*)::int`.as('count'))
            .where('customer_id', '=', customer.id)
            .where('deleted_at', 'is', null)
            .executeTakeFirstOrThrow();
          if (count >= ENDPOINTS_PER_CUSTOMER) {
            throw new Refusal(
              409,
              'too_many_endpoints',
              `A customer can have ${ENDPOINTS_PER_CUSTOMER} endpoints.`,
            );
          }
          await tx
            .insertInto('endpoints')
            .values({
              id: endpointId,
              sender_id: request.senderId,
              customer_id: customer.id,
              url: url.href,
              event_types: input.eventTypes,
              encrypted_secret: encryptSecret(secret, endpointId, encryptionKey),
            })
            .execute();
        });
        return reply.code(201).send({
          id: endpointId,
          url: url.href,
          eventTypes: input.eventTypes,
          secret, // Shown this once.
        });
      });

      v1.get('/customers/:id/endpoints', async (request) => {
        const customer = await customerOf(request.senderId, pathId(request.params));
        const items = await db
          .selectFrom('endpoints')
          .select([
            'id',
            'url',
            'event_types as eventTypes',
            'created_at as createdAt',
            'paused_at as pausedAt',
            'pause_reason as pauseReason',
            'rests_until as restsUntil',
            'usual_ms as usualMs',
          ])
          .where('customer_id', '=', customer.id)
          .where('deleted_at', 'is', null)
          .orderBy('id')
          .execute();
        return { items };
      });

      v1.delete('/endpoints/:id', async (request, reply) => {
        const endpointId = pathId(request.params);
        await db.transaction().execute(async (tx) => {
          const gone = await tx
            .updateTable('endpoints')
            .set({ deleted_at: new Date() })
            .where('id', '=', endpointId)
            .where('sender_id', '=', request.senderId)
            .where('deleted_at', 'is', null)
            .returning('id')
            .executeTakeFirst();
          if (!gone) throw notFound();
          await tx
            .updateTable('deliveries')
            .set({ status: 'cancelled', due_at: null, finished_at: new Date() })
            .where('endpoint_id', '=', endpointId)
            .where('status', 'in', ['waiting', 'held'])
            .execute();
        });
        return reply.code(204).send();
      });

      v1.post('/endpoints/:id/resume', { config: { demo: true } }, async (request) => {
        const endpointId = pathId(request.params);
        const now = new Date();
        const resumed = await db.transaction().execute(async (tx) => {
          const endpoint = await tx
            .updateTable('endpoints')
            .set({ paused_at: null, pause_reason: null, ...FRESH_START })
            .where('id', '=', endpointId)
            .where('sender_id', '=', request.senderId)
            .where('deleted_at', 'is', null)
            .returning(HEALTH_COLUMNS)
            .executeTakeFirst();
          if (!endpoint) throw notFound();
          const { numUpdatedRows } = await tx
            .updateTable('deliveries')
            .set({ status: 'waiting', due_at: now })
            .where('endpoint_id', '=', endpointId)
            .where('status', '=', 'held')
            .executeTakeFirst();
          return { count: Number(numUpdatedRows), rules: rulesFor(endpoint) };
        });
        // End a rest in the queue too. If Redis is down, it ends by itself.
        await queue
          .changeRules({ senderId: request.senderId, endpointId }, resumed.rules)
          .catch((error: unknown) => {
            request.log.error({ err: error, endpoint: endpointId }, 'Rest not ended');
          });
        // There may be thousands, so the worker's next sweep queues them.
        await queue.announce({ senderId: request.senderId, deliveryId: null });
        return { id: endpointId, deliveries: resumed.count };
      });

      v1.post('/events', async (request, reply) => {
        const input = newEvent.parse(request.body);
        const saved = await saveEvent(db, {
          ...input,
          senderId: request.senderId,
          repeatKey: repeatKey.parse(request.headers['idempotency-key']),
        });

        // Everything is saved now. If Redis is down the answer is still
        // "accepted", and the worker's sweep will find the deliveries.
        try {
          await queue.add(saved.ready);
        } catch (error) {
          request.log.error(
            { err: error, event: saved.eventId },
            'Saved but not queued',
          );
        }
        if (saved.repeated) reply.header('idempotent-replayed', 'true');
        return reply
          .code(202)
          .send({ id: saved.eventId, deliveries: saved.deliveries });
      });

      const deliveries = (senderId: string) =>
        db
          .selectFrom('deliveries as d')
          .innerJoin('events as v', 'v.id', 'd.event_id')
          .innerJoin('endpoints as e', 'e.id', 'd.endpoint_id')
          .innerJoin('customers as c', 'c.id', 'e.customer_id')
          .select([
            'd.id',
            'd.status',
            'd.event_id as eventId',
            'v.type as eventType',
            'd.endpoint_id as endpointId',
            'c.id as customerId',
            'c.name as customerName',
            'e.url',
            'e.built_in_receiver as builtInReceiver',
            'e.pause_reason as pauseReason',
            'e.rests_until as restsUntil',
            'd.created_at as createdAt',
            'd.attempts_started as attemptsStarted',
            'd.due_at as dueAt',
            'd.finished_at as finishedAt',
          ])
          .select((q) =>
            jsonArrayFrom(
              q
                .selectFrom('attempts as a')
                .select([
                  'a.number',
                  'a.started_at as startedAt',
                  'a.duration_ms as durationMs',
                  'a.result',
                  'a.status_code as statusCode',
                ])
                .whereRef('a.delivery_id', '=', 'd.id')
                .orderBy('a.number'),
            ).as('attempts'),
          )
          .where('d.sender_id', '=', senderId);
      type Row = Awaited<
        ReturnType<ReturnType<typeof deliveries>['executeTakeFirstOrThrow']>
      >;
      /** The planned waits, so that a page can draw the time still to come. */
      const withWaits = <T extends Pick<Row, 'builtInReceiver'>>(row: T) => ({
        ...row,
        waitsMs: waitsFor(row.builtInReceiver, parts.waits),
      });

      v1.get('/events/:id', async (request) => {
        const event = await db
          .selectFrom('events')
          .select([
            'id',
            'customer_id as customerId',
            'type',
            'occurred_at as occurredAt',
            'body',
            'created_at as createdAt',
          ])
          .where('id', '=', pathId(request.params))
          .where('sender_id', '=', request.senderId)
          .executeTakeFirst();
        if (!event) throw notFound();
        const items = await deliveries(request.senderId)
          .where('d.event_id', '=', event.id)
          .orderBy('d.id')
          .execute();
        return { ...event, deliveries: items.map(withWaits) };
      });

      v1.get('/deliveries', async (request) => {
        const { limit, before, status, attention, customerId } = deliveryQuery.parse(
          request.query,
        );
        const rows = await deliveries(request.senderId)
          .$if(!!before, (q) => q.where('d.id', '<', before!))
          .$if(!!status, (q) => q.where('d.status', '=', status!))
          .$if(!!attention, (q) => q.where('d.status', 'in', ['failed', 'held']))
          .$if(!!customerId, (q) => q.where('c.id', '=', customerId!))
          .orderBy('d.id', 'desc')
          .limit(limit + 1)
          .execute();
        return page(rows.map(withWaits), limit);
      });

      v1.get('/deliveries/:id', async (request) => {
        const delivery = await deliveries(request.senderId)
          .where('d.id', '=', pathId(request.params))
          .executeTakeFirst();
        if (!delivery) throw notFound();
        const attempts = await db
          .selectFrom('attempts')
          .select([
            'number',
            'started_at as startedAt',
            'duration_ms as durationMs',
            'result',
            'status_code as statusCode',
            'reply',
          ])
          .where('delivery_id', '=', delivery.id)
          .orderBy('number')
          .execute();
        const { body } = await db
          .selectFrom('events')
          .select('body')
          .where('id', '=', delivery.eventId)
          .executeTakeFirstOrThrow();
        return { ...withWaits(delivery), body, attempts };
      });
    },
    { prefix: '/v1' },
  );

  return app;
}
