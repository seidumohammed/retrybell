import { Kysely, PostgresDialect, type ColumnType, type Generated } from 'kysely';
import pg from 'pg';
import type { BuiltInReceiver } from '../sending/built-in.js';

/** Set by the database, except when made-up history is written. */
type CreatedAt = ColumnType<Date, Date | undefined, never>;

export interface Tables {
  senders: {
    id: string;
    name: string;
    created_at: CreatedAt;
    demo_ends_at: Date | null;
  };
  users: {
    id: string;
    sender_id: string;
    email: string;
    password_hash: string;
    created_at: CreatedAt;
  };
  sessions: {
    fingerprint: string;
    sender_id: string;
    user_id: string | null;
    expires_at: Date;
  };
  api_keys: {
    id: string;
    sender_id: string;
    name: string;
    fingerprint: string;
    created_at: CreatedAt;
    revoked_at: Date | null;
  };
  customers: { id: string; sender_id: string; name: string; created_at: CreatedAt };
  endpoints: {
    id: string;
    sender_id: string;
    customer_id: string;
    url: string;
    event_types: Generated<string[]>;
    encrypted_secret: string;
    created_at: CreatedAt;
    deleted_at: Date | null;
    paused_at: Date | null;
    pause_reason: string | null;
    built_in_receiver: BuiltInReceiver | null;
    usual_ms: number | null;
    failures_in_a_row: Generated<number>;
    failing_since: Date | null;
    rests_until: Date | null;
    rests_in_a_row: Generated<number>;
  };
  events: {
    id: string;
    sender_id: string;
    customer_id: string;
    type: string;
    occurred_at: Date;
    body: string;
    created_at: CreatedAt;
  };
  deliveries: {
    id: string;
    sender_id: string;
    event_id: string;
    endpoint_id: string;
    status: Generated<
      'waiting' | 'sending' | 'held' | 'delivered' | 'failed' | 'cancelled'
    >;
    created_at: CreatedAt;
    finished_at: Date | null;
    due_at: Date | null;
    attempts_started: Generated<number>;
  };
  attempts: {
    delivery_id: string;
    number: number;
    started_at: Date;
    duration_ms: number | null;
    result: string;
    status_code: number | null;
    reply: string | null;
  };
  repeat_keys: {
    sender_id: string;
    key: string;
    content_fingerprint: string;
    event_id: string;
    expires_at: Date;
  };
}

export type Database = Kysely<Tables>;

export function openDatabase(url: string, options: pg.PoolConfig = {}): Database {
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    connectionTimeoutMillis: 5_000,
    ...options,
  });
  // Without this, a dropped idle connection would stop the whole program.
  pool.on('error', () => undefined);
  return new Kysely<Tables>({ dialect: new PostgresDialect({ pool }) });
}
