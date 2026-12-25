import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const FOLDER = new URL('../../migrations/', import.meta.url);

/** Run each new file in migrations/ once, in name order. */
export async function migrate(url: string, options: pg.ClientConfig = {}) {
  const client = new pg.Client({ connectionString: url, ...options });
  await client.connect();
  const done: string[] = [];
  try {
    await client.query('BEGIN');
    // Two copies of the app may start together. The second waits here.
    await client.query('SELECT pg_advisory_xact_lock(74201)');
    await client.query(
      'CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, run_at timestamptz NOT NULL DEFAULT now())',
    );
    const { rows } = await client.query<{ name: string }>(
      'SELECT name FROM migrations',
    );
    const already = new Set(rows.map((row) => row.name));
    const files = (await readdir(FOLDER))
      .filter((name) => name.endsWith('.sql'))
      .sort();
    for (const name of files) {
      if (already.has(name)) continue;
      await client.query(await readFile(new URL(name, FOLDER), 'utf8'));
      await client.query('INSERT INTO migrations (name) VALUES ($1)', [name]);
      done.push(name);
    }
    await client.query('COMMIT');
  } finally {
    await client.end(); // An unfinished transaction is undone here.
  }
  return done;
}
