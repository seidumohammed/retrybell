import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';
import { notFound } from '../errors.js';

const POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** Safety headers for every answer, and the dashboard if it has been built. */
export function addPages(app: FastifyInstance, folder: string | undefined) {
  app.addHook('onSend', async (request, reply) => {
    reply.header('content-security-policy', POLICY);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    if (request.url.startsWith('/v1/')) reply.header('cache-control', 'no-store');
  });

  const page = folder && readFileSync(join(folder, 'index.html'), 'utf8');
  if (folder) {
    app.register(fastifyStatic, {
      root: join(folder, 'assets'),
      prefix: '/assets/',
      // The file names change with their content, so they never go stale.
      immutable: true,
      maxAge: '365d',
    });
    app.get('/icon.svg', (_, reply) => reply.sendFile('icon.svg', folder));
  }
  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?')[0]!;
    // The browser draws every page, so each page address gets the same file.
    const isPage = request.method === 'GET' && !/^\/(v1|assets)(\/|$)/.test(path);
    if (!page || !isPage) throw notFound();
    return reply.type('text/html').header('cache-control', 'no-cache').send(page);
  });
}
