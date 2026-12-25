import { randomBytes } from 'node:crypto';
import cookie from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { createDemoWorkspace } from '../demo/workspace.js';
import { Refusal } from '../errors.js';
import type { Queue } from '../queue/queue.js';
import { fingerprint } from '../security/api-keys.js';
import { checkPassword } from '../security/passwords.js';

const COOKIE = 'retrybell_session';
const SESSION_HOURS = 12;
const HOUR = 3600;

export interface SessionParts {
  db: Database;
  queue: Pick<Queue, 'countUse'>;
  encryptionKey: Buffer;
  requestsPerMinute: number;
  demoEnabled: boolean;
  secureCookies: boolean;
  /** The header in which the host's proxy puts the visitor's address. */
  visitorAddressHeader?: string | undefined;
}

declare module 'fastify' {
  interface FastifyRequest {
    senderId: string;
    isDemo: boolean;
    sessionEndsAt: Date | null;
  }
  interface FastifyContextConfig {
    /** May a demo visitor use this route, even though it changes something? */
    demo?: boolean;
  }
}

const credentials = z.strictObject({
  email: z.string().trim().max(254),
  password: z.string().max(200),
});

export function visitorAddress(request: FastifyRequest, header?: string): string {
  const given = header ? request.headers[header] : undefined;
  const text = typeof given === 'string' && ipaddr.isValid(given) ? given : request.ip;
  if (!ipaddr.isValid(text)) return text;
  const address = ipaddr.process(text);
  // One home gets a whole /64 of IPv6 addresses, so count them as one visitor.
  return address instanceof ipaddr.IPv6
    ? address.toNormalizedString().split(':').slice(0, 4).join(':')
    : address.toString();
}

/** Count one use, and refuse when there were too many. */
export async function limit(
  queue: Pick<Queue, 'countUse'>,
  name: string,
  most: number,
  seconds: number,
) {
  let count: number;
  try {
    count = await queue.countUse(name, seconds);
  } catch {
    // Without a count we cannot protect this, so it is closed for a moment.
    throw new Refusal(
      503,
      'try_later',
      'This is not available right now. Try again soon.',
    );
  }
  if (count > most) {
    throw new Refusal(429, 'too_many', 'That is too many for now. Try again later.');
  }
}

export function addSessions(app: FastifyInstance, parts: SessionParts) {
  const { db, queue } = parts;
  app.register(cookie);
  app.decorateRequest('senderId', '');
  app.decorateRequest('isDemo', false);
  app.decorateRequest('sessionEndsAt', null);

  const cookieOptions = {
    path: '/',
    httpOnly: true,
    sameSite: 'strict' as const,
    secure: parts.secureCookies,
  };

  async function openSession(
    reply: FastifyReply,
    senderId: string,
    userId: string | null,
    endsAt: Date,
  ) {
    const token = randomBytes(32).toString('base64url');
    await db
      .insertInto('sessions')
      .values({
        fingerprint: fingerprint(token),
        sender_id: senderId,
        user_id: userId,
        expires_at: endsAt,
      })
      .execute();
    reply.setCookie(COOKIE, token, { ...cookieOptions, expires: endsAt });
  }

  async function readSession(request: FastifyRequest) {
    const token = request.cookies[COOKIE];
    if (!token) return undefined;
    return db
      .selectFrom('sessions as s')
      .innerJoin('senders as o', 'o.id', 's.sender_id')
      .leftJoin('users as u', 'u.id', 's.user_id')
      .select(['s.sender_id', 's.expires_at', 'o.name', 'o.demo_ends_at', 'u.email'])
      .where('s.fingerprint', '=', fingerprint(token))
      .where('s.expires_at', '>', new Date())
      .executeTakeFirst();
  }

  /**
   * Another website can make a browser send a request, but it cannot add this
   * header without asking us first, and we never agree. SameSite cookies are
   * the second lock on the same door.
   */
  function mustComeFromOurPages(request: FastifyRequest) {
    if (request.headers['x-retrybell'] !== '1') {
      throw new Refusal(403, 'wrong_page', 'This request did not come from our pages.');
    }
  }

  app.get('/v1/session', async (request) => {
    const session = await readSession(request);
    return {
      demoEnabled: parts.demoEnabled,
      session: session
        ? {
            name: session.name,
            email: session.email,
            isDemo: session.demo_ends_at !== null,
            endsAt: session.expires_at,
          }
        : null,
    };
  });

  app.post('/v1/session', async (request, reply) => {
    mustComeFromOurPages(request);
    const input = credentials.parse(request.body);
    const visitor = visitorAddress(request, parts.visitorAddressHeader);
    await limit(queue, `sign-in:${fingerprint(visitor)}`, 10, HOUR / 4);
    await limit(
      queue,
      `sign-in:${fingerprint(input.email.toLowerCase())}`,
      50,
      HOUR / 4,
    );

    const user = await db
      .selectFrom('users')
      .select(['id', 'sender_id', 'password_hash'])
      .where((q) => q(q.fn<string>('lower', ['email']), '=', input.email.toLowerCase()))
      .executeTakeFirst();
    if (!(await checkPassword(input.password, user?.password_hash)) || !user) {
      throw new Refusal(401, 'wrong_password', 'The email or password is not right.');
    }
    const endsAt = new Date(Date.now() + SESSION_HOURS * HOUR * 1000);
    await openSession(reply, user.sender_id, user.id, endsAt);
    return { ok: true };
  });

  app.delete('/v1/session', async (request, reply) => {
    mustComeFromOurPages(request);
    const token = request.cookies[COOKIE];
    if (token) {
      await db
        .deleteFrom('sessions')
        .where('fingerprint', '=', fingerprint(token))
        .execute();
    }
    reply.clearCookie(COOKIE, cookieOptions);
    return { ok: true };
  });

  app.post('/v1/demo', async (request, reply) => {
    if (!parts.demoEnabled)
      throw new Refusal(404, 'not_found', 'There is no demo here.');
    mustComeFromOurPages(request);
    // Coming back within the hour continues the same workspace.
    if ((await readSession(request))?.demo_ends_at) return { ok: true };
    const visitor = visitorAddress(request, parts.visitorAddressHeader);
    await limit(queue, `demo:${fingerprint(visitor)}`, 10, HOUR);
    await limit(queue, 'demo:everyone', 500, 24 * HOUR);
    const { senderId, endsAt } = await createDemoWorkspace(db, parts.encryptionKey);
    await openSession(reply, senderId, null, endsAt);
    return reply.code(201).send({ ok: true });
  });

  /**
   * Keep one sender's program from taking the API away from the others. If
   * Redis is down we cannot count, and accepting events matters more.
   */
  async function limitRequests(request: FastifyRequest, senderId: string) {
    const minute = Math.floor(Date.now() / 60_000);
    let count = 0;
    try {
      count = await queue.countUse(`api:${senderId}:${minute}`, 60);
    } catch (error) {
      request.log.error({ err: error }, 'Requests not counted');
    }
    if (count > parts.requestsPerMinute) {
      const wait = Math.max(1, Math.ceil(((minute + 1) * 60_000 - Date.now()) / 1000));
      throw new Refusal(
        429,
        'too_many',
        `At most ${parts.requestsPerMinute} requests a minute. Try again in ${wait} seconds.`,
        wait,
      );
    }
  }

  /** For every other route: who is asking, by API key or by session? */
  return async function identify(request: FastifyRequest) {
    const { authorization } = request.headers;
    if (authorization !== undefined) {
      const key = /^Bearer (rbk_[\w-]{43})$/.exec(authorization)?.[1];
      const row =
        key &&
        (await db
          .selectFrom('api_keys')
          .select('sender_id')
          .where('fingerprint', '=', fingerprint(key))
          .where('revoked_at', 'is', null)
          .executeTakeFirst());
      if (!row) {
        throw new Refusal(
          401,
          'not_signed_in',
          'Send a valid API key as a Bearer token.',
        );
      }
      await limitRequests(request, row.sender_id);
      request.senderId = row.sender_id;
      return;
    }

    const session = await readSession(request);
    if (!session) {
      throw new Refusal(401, 'not_signed_in', 'Send an API key, or sign in.');
    }
    request.senderId = session.sender_id;
    request.isDemo = session.demo_ends_at !== null;
    request.sessionEndsAt = session.expires_at;
    if (request.method === 'GET') return;
    mustComeFromOurPages(request);
    if (request.isDemo && !request.routeOptions.config.demo) {
      throw new Refusal(403, 'not_in_demo', 'This is turned off in the demo.');
    }
  };
}
