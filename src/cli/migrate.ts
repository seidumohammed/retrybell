import { readConfig } from '../config.js';
import { migrate } from '../db/migrate.js';

const done = await migrate(readConfig().DATABASE_URL);
console.log(done.length ? `Ran ${done.join(', ')}` : 'The database is up to date');
