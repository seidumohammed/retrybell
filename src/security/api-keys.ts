import { createHash, randomBytes } from 'node:crypto';

/** The prefix lets people and secret scanners recognise a leaked key. */
export function newApiKey(): string {
  return `rbk_${randomBytes(32).toString('base64url')}`;
}

/**
 * A plain SHA-256 is enough here. Slow hashing protects passwords that people
 * choose; these keys are 32 random bytes, which nobody can guess.
 */
export function fingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}
