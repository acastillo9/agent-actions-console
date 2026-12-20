import type { Pool, PoolClient } from "pg";

export interface Migration {
  id: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    name: "initial_runs_events_commands",
    sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id integer PRIMARY KEY,
        name text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE runs (
        id uuid PRIMARY KEY,
        repository_owner text NOT NULL,
        repository_name text NOT NULL,
        repository_id bigint NOT NULL,
        github_run_id bigint NOT NULL,
        github_run_attempt integer NOT NULL,
        ref text NOT NULL,
        sha text NOT NULL,
        target text,
        objective text,
        model text,
        execution_mode text,
        status text NOT NULL CHECK (status IN (
          'queued','runner_connecting','ready','waiting_for_input','running',
          'disconnected','completed','failed','cancelled'
        )),
        status_before_disconnect text,
        runner_connection_id text,
        runner_connected_at timestamptz,
        runner_last_seen_at timestamptz,
        runner_disconnected_at timestamptz,
        latest_sequence integer NOT NULL DEFAULT 0 CHECK (latest_sequence >= 0),
        pi_session_id text,
        pi_session_file text,
        branch text,
        pull_request jsonb,
        error_summary text,
        result jsonb,
        started_at timestamptz,
        ended_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT runs_run_attempt_unique UNIQUE (repository_id, github_run_id, github_run_attempt)
      );

      CREATE TABLE run_events (
        run_id uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        sequence integer NOT NULL CHECK (sequence >= 1),
        type text NOT NULL,
        timestamp text NOT NULL,
        payload jsonb NOT NULL,
        size_bytes integer NOT NULL CHECK (size_bytes >= 0),
        hash text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (run_id, sequence)
      );

      CREATE INDEX run_events_run_id_sequence_idx ON run_events (run_id, sequence);

      CREATE TABLE commands (
        run_id uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        command_id text NOT NULL,
        command_type text NOT NULL,
        sender text NOT NULL DEFAULT 'operator',
        request_hash text NOT NULL,
        request jsonb NOT NULL,
        state text NOT NULL CHECK (state IN ('pending','delivered','completed','failed')),
        delivery_attempts integer NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
        result jsonb,
        error jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (run_id, command_id)
      );

      CREATE INDEX commands_run_state_idx ON commands (run_id, state);
    `,
  },
];

const MIGRATION_LOCK_KEY = 7_204_112_331;

export async function runMigrations(pool: Pool): Promise<number[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id integer PRIMARY KEY,
        name text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    const existing = await client.query<{ id: number }>("SELECT id FROM schema_migrations");
    const applied = new Set(existing.rows.map((row) => row.id));
    const newlyApplied: number[] = [];
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.id)) continue;
      await client.query(migration.sql);
      await client.query("INSERT INTO schema_migrations (id, name) VALUES ($1, $2)", [
        migration.id,
        migration.name,
      ]);
      newlyApplied.push(migration.id);
    }
    await client.query("COMMIT");
    return newlyApplied;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
