import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { generate } from 'selfsigned';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSender } from '../src/sending/send.js';
import { startReceiver, until } from './helpers.js';

describe('replies', () => {
  const answers: Record<string, Parameters<typeof startReceiver>[0]> = {};
  let receiver: Awaited<ReturnType<typeof startReceiver>>;
  let sender: ReturnType<typeof createSender>;

  beforeAll(async () => {
    receiver = await startReceiver((response, request) =>
      answers[request.body]!(response, request),
    );
    sender = createSender({ localTestReceiver: receiver.origin, timeoutMs: 400 });
  });
  afterAll(async () => {
    await sender.close();
    receiver.close();
  });
  const post = (body: string) => sender.send(`${receiver.origin}/`, {}, body);

  it.each([200, 201, 204])('counts %i as delivered', async (status) => {
    answers.a = (r) => r.writeHead(status).end();
    expect(await post('a')).toMatchObject({ result: 'delivered', statusCode: status });
  });

  it.each([301, 400, 404, 410, 429, 500, 503])(
    'counts %i as failed',
    async (status) => {
      answers.b = (r) => r.writeHead(status).end('no');
      expect(await post('b')).toMatchObject({
        result: 'bad_reply',
        statusCode: status,
        reply: 'no',
      });
    },
  );

  it('does not follow a redirect', async () => {
    const before = receiver.received.length;
    answers.c = (r) =>
      r.writeHead(302, { location: `${receiver.origin}/secret` }).end();
    expect(await post('c')).toMatchObject({ result: 'bad_reply', statusCode: 302 });
    expect(receiver.received.length).toBe(before + 1);
  });

  it('gives up on a silent receiver', async () => {
    answers.d = () => undefined;
    const outcome = await post('d');
    expect(outcome).toMatchObject({ result: 'timeout', statusCode: null });
    expect(outcome.durationMs).toBeGreaterThanOrEqual(390);
    expect(outcome.durationMs).toBeLessThan(2_000);
  });

  it('stops reading an endless reply and keeps 2 KB', async () => {
    let written = 0;
    let closed = false;
    answers.e = (r) => {
      r.on('close', () => (closed = true));
      r.writeHead(200);
      const more = () => {
        while (!r.destroyed && r.write('x'.repeat(8192))) written += 8192;
        if (!r.destroyed) r.once('drain', more);
      };
      more();
    };
    const outcome = await post('e');
    expect(outcome.result).toBe('delivered');
    expect(outcome.reply).toHaveLength(2048);
    await until(async () => closed);
    // This also counts what waits in the system's own buffers, which can
    // grow to about 10 MB on Linux. Reading on would pass 16 MB quickly.
    expect(written).toBeLessThan(16 * 1024 * 1024);
  });

  it('counts the status when the rest of the reply never comes', async () => {
    answers.f = (r) => void r.writeHead(200).write('part');
    expect(await post('f')).toMatchObject({ result: 'delivered', reply: 'part' });
  });

  it('removes characters that PostgreSQL cannot store', async () => {
    answers.g = (r) => r.end(Buffer.from([0x61, 0x00, 0x62, 0xff]));
    expect((await post('g')).reply).toBe('ab\ufffd');
  });

  it('says when nobody is listening', async () => {
    const closed = await startReceiver();
    closed.close();
    const other = createSender({ localTestReceiver: closed.origin });
    expect(await other.send(closed.origin, {}, 'x')).toMatchObject({
      result: 'connection_failed',
    });
    await other.close();
  });

  it('refuses private addresses without calling them', async () => {
    const before = receiver.received.length;
    const strict = createSender();
    for (const address of [
      `${receiver.origin}/`,
      receiver.origin.replace('http', 'https'),
      'https://127.0.0.1/',
      'https://[::1]/',
      'https://localhost/',
      'https://169.254.169.254/latest/meta-data/',
    ]) {
      expect(await strict.send(address, {}, 'x')).toMatchObject({
        result: 'address_refused',
      });
    }
    expect(receiver.received.length).toBe(before);
    await strict.close();
  });
});

/**
 * Port 443 is needed to test the real path, so these tests move the finished
 * connection to a local HTTPS server and watch which addresses are looked up.
 */
describe('names and certificates', () => {
  let server: Server;
  let ca: string;
  let open = false;

  beforeAll(async () => {
    const made = await generate([{ name: 'commonName', value: 'receiver.example' }], {
      extensions: [
        { name: 'basicConstraints', cA: true },
        { name: 'subjectAltName', altNames: [{ type: 2, value: 'receiver.example' }] },
      ],
    });
    ca = made.cert;
    server = createServer(
      { key: made.private, cert: made.cert },
      (_request, response) => {
        response.setHeader('connection', 'close').end('secure');
      },
    );
    open = await new Promise<boolean>((done) => {
      server.once('error', () => done(false));
      server.listen(443, '127.0.0.1', () => done(true));
    });
    // A skipped safety test must not look like a passing one in CI.
    if (!open && process.env.CI) throw new Error('Port 443 is not available');
  });
  afterAll(() => {
    if (open) server.close();
  });

  const local = (address: string) => address === '127.0.0.1';

  it('connects to the checked address and checks the certificate name', async (test) => {
    test.skip(!open, 'Port 443 is not available on this computer');
    expect((server.address() as AddressInfo).port).toBe(443);
    const names: string[] = [];
    const resolve = async (name: string) => {
      names.push(name);
      return ['127.0.0.1'];
    };
    const sender = createSender({ resolve, isAllowed: local, ca });
    expect(await sender.send('https://receiver.example/', {}, 'x')).toMatchObject({
      result: 'delivered',
      reply: 'secure',
    });
    expect(names).toEqual(['receiver.example']);
    expect(await sender.send('https://impostor.example/', {}, 'x')).toMatchObject({
      result: 'certificate_problem',
    });
    await sender.close();

    const untrusting = createSender({ resolve, isAllowed: local });
    expect(await untrusting.send('https://receiver.example/', {}, 'x')).toMatchObject({
      result: 'certificate_problem',
    });
    await untrusting.close();
  });

  it('refuses a name that turns private after the first delivery', async (test) => {
    test.skip(!open, 'Port 443 is not available on this computer');
    let lookups = 0;
    const resolve = async () => (++lookups === 1 ? ['127.0.0.1'] : ['10.0.0.5']);
    const sender = createSender({ resolve, isAllowed: local, ca });
    const send = () => sender.send('https://receiver.example/', {}, 'x');
    expect(await send()).toMatchObject({ result: 'delivered' });
    expect(await send()).toMatchObject({ result: 'address_refused' });
    expect(lookups).toBe(2);
    await sender.close();
  });

  it('includes a slow name lookup in the time limit', async () => {
    const sender = createSender({
      resolve: () => new Promise(() => {}),
      timeoutMs: 200,
    });
    expect(await sender.send('https://receiver.example/', {}, 'x')).toMatchObject({
      result: 'timeout',
    });
    await sender.close();
  });
});
