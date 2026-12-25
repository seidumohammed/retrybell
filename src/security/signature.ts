import { createHmac } from 'node:crypto';

/** The three Standard Webhooks headers for one attempt. */
export function signedHeaders(secret: string, id: string, body: string, now: Date) {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const timestamp = Math.floor(now.getTime() / 1000);
  const signature = createHmac('sha256', key)
    .update(`${id}.${timestamp}.${body}`)
    .digest('base64');
  return {
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': `v1,${signature}`,
  };
}
