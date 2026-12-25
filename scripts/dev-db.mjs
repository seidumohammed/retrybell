// Prepare PostgreSQL for this project.
//
//   node scripts/dev-db.mjs setup
//
// It makes a "retrybell" user with two databases, one for development and one
// for tests, and writes .env if there is none. Running it again is safe. It
// expects the local PostgreSQL that Tidebill starts on port 5441; set ADMIN_URL
// to use a different one. These passwords only work on this computer.

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import pg from 'pg';

const ADMIN_URL =
  process.env.ADMIN_URL ?? 'postgres://postgres:dev_super@127.0.0.1:5441/postgres';

if (process.argv[2] !== 'setup') {
  console.error('Use: node scripts/dev-db.mjs setup');
  process.exit(1);
}

const client = new pg.Client({ connectionString: ADMIN_URL });
await client.connect();
const missing = async (sql) => (await client.query(sql)).rowCount === 0;
if (await missing("SELECT 1 FROM pg_roles WHERE rolname = 'retrybell'")) {
  await client.query("CREATE ROLE retrybell LOGIN PASSWORD 'retrybell_dev'");
}
for (const name of ['retrybell_dev', 'retrybell_test']) {
  if (await missing(`SELECT 1 FROM pg_database WHERE datname = '${name}'`)) {
    await client.query(`CREATE DATABASE ${name} OWNER retrybell`);
    console.log(`Created ${name}`);
  }
}
await client.end();

const env = new URL('../.env', import.meta.url);
if (!existsSync(env)) {
  const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const key = randomBytes(32).toString('base64');
  writeFileSync(env, example.replace(/^ENCRYPTION_KEY=$/m, `ENCRYPTION_KEY=${key}`));
  console.log('Wrote .env');
}
console.log('The databases are ready');
