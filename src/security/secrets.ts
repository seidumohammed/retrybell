import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** An endpoint's signing secret, in the Standard Webhooks format. */
export function newSigningSecret(): string {
  return `whsec_${randomBytes(32).toString('base64')}`;
}

/**
 * Encrypt a signing secret. It is tied to its endpoint's ID, so a value copied
 * onto another row cannot be read.
 */
export function encryptSecret(secret: string, endpointId: string, key: Buffer): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(endpointId));
  const text = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const sealed = Buffer.concat([nonce, cipher.getAuthTag(), text]);
  return `v1:${sealed.toString('base64')}`;
}

export function decryptSecret(stored: string, endpointId: string, key: Buffer): string {
  if (!stored.startsWith('v1:')) throw new Error('Unknown secret format');
  const sealed = Buffer.from(stored.slice(3), 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12), {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(endpointId));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([
    decipher.update(sealed.subarray(28)),
    decipher.final(),
  ]).toString('utf8');
}
