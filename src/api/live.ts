import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { Refusal } from '../errors.js';
import type { Change, Queue } from '../queue/queue.js';

const MOST_PER_SENDER = 10;
const MOST = 300;

/**
 * Tell open pages that something changed. A message holds only an ID. The page
 * then reads the delivery the normal way, so there is one place that decides
 * who may see what, and a missed message does no harm.
 */
export function addLive(app: FastifyInstance, queue: Pick<Queue, 'onChange'>) {
  const streams = new Map<FastifyReply['raw'], string>();
  const stopListening = queue.onChange((change: Change) => {
    const text = `data: ${JSON.stringify({ deliveryId: change.deliveryId })}\n\n`;
    for (const [stream, senderId] of streams) {
      if (senderId === change.senderId) stream.write(text);
    }
  });
  // Without this, open pages would keep the program from stopping.
  app.addHook('preClose', async () => {
    stopListening();
    for (const stream of streams.keys()) stream.end();
  });

  return (request: FastifyRequest, reply: FastifyReply) => {
    const mine = [...streams.values()].filter((id) => id === request.senderId).length;
    if (mine >= MOST_PER_SENDER || streams.size >= MOST) {
      throw new Refusal(429, 'too_many', 'Too many pages are open.');
    }
    reply.hijack();
    const stream = reply.raw;
    stream.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no', // Ask proxies to pass messages on at once.
    });
    stream.write('retry: 2000\n\n');
    streams.set(stream, request.senderId);
    // A small line now and then, so that proxies do not close a quiet stream.
    const heartbeat = setInterval(() => stream.write(': still here\n\n'), 20_000);
    const end = request.sessionEndsAt
      ? setTimeout(() => stream.end(), request.sessionEndsAt.getTime() - Date.now())
      : undefined;
    stream.on('close', () => {
      clearInterval(heartbeat);
      clearTimeout(end);
      streams.delete(stream);
    });
  };
}
