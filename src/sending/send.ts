import type { LookupFunction } from 'node:net';
import { Agent, buildConnector, request } from 'undici';
import { readRetryAfter } from '../worker/retries.js';
import type { BuiltInReceiver } from './built-in.js';
import {
  AddressError,
  checkUrl,
  isNumeric,
  isPublicAddress,
  publicAddresses,
  resolveName,
  type Problem,
  type Resolve,
} from '../security/address.js';

// This is the only file allowed to call a customer's address. The linter
// refuses network imports anywhere else in src/.

const READ_LIMIT = 16 * 1024;
const KEEP_LIMIT = 2 * 1024;

export type Result =
  | Problem
  | 'delivered'
  | 'bad_reply'
  | 'timeout'
  | 'certificate_problem'
  | 'connection_failed';

export interface Outcome {
  result: Result;
  statusCode: number | null;
  reply: string | null;
  /** How long the receiver asked us to wait, if it did. */
  retryAfterMs: number | null;
  startedAt: Date;
  durationMs: number;
}

export interface SenderOptions {
  /** The whole attempt must fit in this: name lookup, connection and reply. */
  timeoutMs?: number;
  localTestReceiver?: string | undefined;
  /** Where the demo's own receivers listen, if this program has them. */
  builtInOrigin?: string | undefined;
  /** The next three exist for tests. */
  resolve?: Resolve;
  isAllowed?: (address: string) => boolean;
  ca?: string;
}

export function createSender(options: SenderOptions = {}) {
  const { timeoutMs = 15_000, localTestReceiver } = options;
  const resolve = options.resolve ?? resolveName;
  const isAllowed = options.isAllowed ?? isPublicAddress;

  // Node.js calls this for the address to connect to, and connects to exactly
  // what it returns. The name is not looked up a second time, so it cannot
  // change between the check and the connection.
  const checkedLookup: LookupFunction = (host, lookupOptions, done) => {
    publicAddresses(host, resolve, isAllowed).then(
      (addresses) => {
        const results = addresses.map((address) => ({
          address,
          family: address.includes(':') ? 6 : 4,
        }));
        if (lookupOptions.all) done(null, results);
        else done(null, results[0]!.address, results[0]!.family);
      },
      (error: Error) => done(error, ''),
    );
  };

  const tls = options.ca ? { ca: options.ca } : {};
  const connectSafely = buildConnector({ ...tls, lookup: checkedLookup });
  const connectLocally = buildConnector({});

  const agent = new Agent({
    connections: 5,
    keepAliveTimeout: 5_000,
    connect(target, done) {
      if (
        localTestReceiver &&
        `${target.protocol}//${target.host}` === localTestReceiver
      ) {
        connectLocally(target, done);
        return;
      }
      if (!isNumeric(target.hostname)) {
        connectSafely(target, done);
        return;
      }
      // Node.js skips the lookup for a numeric address, so check it here.
      publicAddresses(target.hostname, resolve, isAllowed).then(
        () => connectSafely(target, done),
        (error: Error) => done(error, null),
      );
    },
  });

  // Used only for the demo's receivers. The address comes from this program and
  // never from the database, so no customer can reach this connection.
  const builtInAgent = new Agent({ connections: 50 });

  const send = (address: string, headers: Record<string, string>, body: string) =>
    post(() => checkUrl(address, localTestReceiver), agent, headers, body);

  const sendBuiltIn = (
    receiver: BuiltInReceiver,
    headers: Record<string, string>,
    body: string,
  ) =>
    post(
      () => {
        if (!options.builtInOrigin) throw new Error('The demo is turned off');
        return new URL(`/${receiver}`, options.builtInOrigin);
      },
      builtInAgent,
      headers,
      body,
    );

  async function post(
    getUrl: () => URL,
    dispatcher: Agent,
    headers: Record<string, string>,
    body: string,
  ): Promise<Outcome> {
    const startedAt = new Date();
    const start = performance.now();
    const finish = (
      result: Result,
      statusCode: number | null = null,
      reply: string | null = null,
      retryAfterMs: number | null = null,
    ): Outcome => ({
      result,
      statusCode,
      reply,
      retryAfterMs,
      startedAt,
      durationMs: Math.round(performance.now() - start),
    });
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await request(getUrl(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'Retrybell',
          ...headers,
        },
        body,
        signal,
        dispatcher,
      });
      const reply = await readStart(response.body);
      // Redirects are not followed, so 301 and 302 count as failures here.
      const ok = response.statusCode >= 200 && response.statusCode < 300;
      return finish(
        ok ? 'delivered' : 'bad_reply',
        response.statusCode,
        reply,
        readRetryAfter(response.headers['retry-after'], Date.now()),
      );
    } catch (error) {
      return finish(signal.aborted ? 'timeout' : explain(error));
    }
  }

  return {
    send,
    sendBuiltIn,
    async close() {
      await Promise.all([agent.destroy(), builtInAgent.destroy()]);
    },
  };
}

export type Sender = ReturnType<typeof createSender>;

type ReplyBody = Awaited<ReturnType<typeof request>>['body'];

/** Read a little of the reply, then stop, however much the receiver sends. */
async function readStart(body: ReplyBody): Promise<string> {
  body.on('error', () => undefined);
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const part of body as AsyncIterable<Buffer>) {
      parts.push(part);
      size += part.length;
      if (size >= READ_LIMIT) break;
    }
  } catch {
    // The status already arrived, so a broken reply body changes nothing.
  }
  body.destroy();
  // PostgreSQL cannot store the zero character in text.
  return Buffer.concat(parts)
    .subarray(0, KEEP_LIMIT)
    .toString('utf8')
    .replaceAll('\0', '');
}

function explain(error: unknown): Result {
  if (error instanceof AddressError) return error.problem;
  const code = String((error as { code?: unknown } | null)?.code ?? '');
  if (code.endsWith('_TIMEOUT')) return 'timeout';
  if (/CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS|ERR_SSL/.test(code))
    return 'certificate_problem';
  return 'connection_failed';
}
