import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

// The demo's receivers. They answer real HTTP requests on this computer, so a
// demo delivery is signed, sent, timed and retried like any other.

export const BUILT_IN_RECEIVERS = [
  'healthy',
  'slow',
  'recovers',
  'failing',
  'gone',
] as const;
export type BuiltInReceiver = (typeof BUILT_IN_RECEIVERS)[number];

const REMEMBER = 5_000;

export async function startBuiltInReceivers(slowMs = 4_000) {
  /** How often each message was refused, for the receiver that recovers. */
  const refused = new Map<string, number>();

  const server = createServer((request, response) => {
    const kind = request.url?.slice(1) as BuiltInReceiver;
    const id = String(request.headers['webhook-id']);
    const answer = (status: number, text: string) =>
      response.writeHead(status, { 'content-type': 'text/plain' }).end(text);
    request.resume();
    request.on('end', () => {
      if (kind === 'healthy') answer(200, 'Thank you');
      else if (kind === 'slow') setTimeout(() => answer(200, 'Done, slowly'), slowMs);
      else if (kind === 'failing') answer(500, 'Error: the database is not available');
      else if (kind === 'gone') answer(410, 'This address is no longer used');
      else if (kind === 'recovers') {
        const times = refused.get(id) ?? 0;
        if (times >= 2) {
          refused.delete(id);
          answer(200, 'Back again. Thank you for trying');
          return;
        }
        refused.set(id, times + 1);
        // Forget the oldest, so this cannot grow for ever.
        if (refused.size > REMEMBER) refused.delete(refused.keys().next().value!);
        answer(503, 'Restarting, please try again');
      } else answer(404, 'Unknown receiver');
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
