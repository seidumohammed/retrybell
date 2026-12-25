import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { readConfig } from '../config.js';
import { openDatabase } from '../db/index.js';
import { createUser } from '../senders.js';

const [senderId, email] = process.argv.slice(2);
if (!senderId?.startsWith('snd_') || !z.email().safeParse(email).success) {
  throw new Error('Use: npm run create-user -- snd_... name@example.com');
}
// Made here and not typed, so it is strong and never sits in shell history.
const password = randomBytes(15).toString('base64url');
const db = openDatabase(readConfig().DATABASE_URL);
await createUser(db, { senderId, email: email!, password });
await db.destroy();
console.log(`Sign in as ${email}\nPassword, shown only now: ${password}`);
