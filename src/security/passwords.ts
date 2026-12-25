import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';

// About 32 MB and a noticeable fraction of a second per guess. The slowness is
// the protection: people choose passwords that can be guessed.
const COST: ScryptOptions = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((done, fail) =>
    scrypt(password.normalize('NFKC'), salt, 32, COST, (error, key) =>
      error ? fail(error) : done(key),
    ),
  );

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt1:${salt.toString('base64')}:${key.toString('base64')}`;
}

const nobody = hashPassword(randomBytes(16).toString('hex'));

/**
 * Check a password. With no stored hash, do the same work and say no, so the
 * time taken does not reveal which email addresses have an account.
 */
export async function checkPassword(password: string, stored: string | undefined) {
  const [, salt, key] = (stored ?? (await nobody)).split(':');
  const given = await derive(password, Buffer.from(salt!, 'base64'));
  return timingSafeEqual(given, Buffer.from(key!, 'base64')) && stored !== undefined;
}
