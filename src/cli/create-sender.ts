import { readConfig } from '../config.js';
import { openDatabase } from '../db/index.js';
import { createSenderAccount } from '../senders.js';

const name = process.argv[2]?.trim();
if (!name)
  throw new Error('Give a name, for example: npm run create-sender -- Loftbook');
const db = openDatabase(readConfig().DATABASE_URL);
const { senderId, apiKey } = await createSenderAccount(db, name);
await db.destroy();
console.log(`Sender: ${senderId}\nAPI key, shown only now: ${apiKey}`);
