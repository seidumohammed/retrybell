import type { Database } from './db/index.js';
import { newId } from './ids.js';
import { fingerprint, newApiKey } from './security/api-keys.js';
import { hashPassword } from './security/passwords.js';

/** Add a sender with its first API key. The key is returned once, never stored. */
export async function createSenderAccount(db: Database, name: string) {
  const senderId = newId('snd');
  const apiKey = newApiKey();
  await db.transaction().execute(async (tx) => {
    await tx.insertInto('senders').values({ id: senderId, name }).execute();
    await tx
      .insertInto('api_keys')
      .values({
        id: newId('key'),
        sender_id: senderId,
        name: 'First key',
        fingerprint: fingerprint(apiKey),
      })
      .execute();
  });
  return { senderId, apiKey };
}

/** Give a person a sign-in to one sender's dashboard. */
export async function createUser(
  db: Database,
  input: { senderId: string; email: string; password: string },
) {
  const id = newId('usr');
  await db
    .insertInto('users')
    .values({
      id,
      sender_id: input.senderId,
      email: input.email,
      password_hash: await hashPassword(input.password),
    })
    .execute();
  return id;
}
