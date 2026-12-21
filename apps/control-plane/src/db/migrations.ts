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
  {
    id: 2,
    name: "phase4_auth_dispatch_checkpoints_audit",
    sql: `
      ALTER TABLE runs ALTER COLUMN github_run_id DROP NOT NULL;
      ALTER TABLE runs ALTER COLUMN github_run_attempt DROP NOT NULL;
      ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_run_attempt_unique;
      DROP INDEX IF EXISTS runs_run_attempt_unique_idx;
      CREATE UNIQUE INDEX runs_run_attempt_unique_idx
        ON runs (repository_id, github_run_id, github_run_attempt)
        WHERE github_run_id IS NOT NULL;
      ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_status_check;
      ALTER TABLE runs ADD CONSTRAINT runs_status_check CHECK (status IN (
        'queued','runner_connecting','ready','waiting_for_input','running',
        'disconnected','completed','failed','cancelled','checkpointed'
      ));
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS dispatch_request_id uuid;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS dispatch_state text;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS dispatch_error text;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS dispatched_at timestamptz;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS created_by text;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS workflow_ref text;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS workflow_sha text;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS resume_from_run_id uuid;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS resume_from_checkpoint_id uuid;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS resume_answer text;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS resume_answer_delivered_at timestamptz;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS cancel_requested_at timestamptz;

      CREATE TABLE operator_sessions (
        id uuid PRIMARY KEY,
        token_hash text NOT NULL UNIQUE,
        github_user_id bigint NOT NULL,
        github_login text NOT NULL,
        oauth_token_encrypted text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        last_seen_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        revoked_at timestamptz,
        rotated_from uuid
      );
      CREATE INDEX operator_sessions_expires_idx ON operator_sessions (expires_at);

      CREATE TABLE oauth_states (
        state_hash text PRIMARY KEY,
        nonce_cookie_hash text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        consumed_at timestamptz
      );
      CREATE INDEX oauth_states_expires_idx ON oauth_states (expires_at);

      CREATE TABLE runner_sessions (
        id uuid PRIMARY KEY,
        token_hash text NOT NULL UNIQUE,
        run_id uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        repository_id bigint NOT NULL,
        github_run_id bigint,
        github_run_attempt integer,
        issued_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        revoked_at timestamptz,
        grace_until timestamptz,
        oidc_jti_hash text
      );
      CREATE INDEX runner_sessions_run_idx ON runner_sessions (run_id);

      CREATE TABLE oidc_replays (
        jti_hash text PRIMARY KEY,
        token_hash text NOT NULL UNIQUE,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX oidc_replays_expires_idx ON oidc_replays (expires_at);

      CREATE TABLE audit_log (
        id bigserial PRIMARY KEY,
        occurred_at timestamptz NOT NULL DEFAULT now(),
        actor_type text NOT NULL,
        actor_id text,
        actor_login text,
        run_id uuid,
        action text NOT NULL,
        target text,
        result text NOT NULL,
        correlation_id text,
        details jsonb NOT NULL DEFAULT '{}'::jsonb
      );
      CREATE INDEX audit_log_occurred_idx ON audit_log (occurred_at DESC);
      CREATE INDEX audit_log_run_idx ON audit_log (run_id, occurred_at DESC);
      CREATE OR REPLACE FUNCTION audit_log_append_only() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'audit_log is append-only';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER audit_log_append_only_trigger
        BEFORE UPDATE OR DELETE ON audit_log
        FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();

      CREATE TABLE dispatch_requests (
        id uuid PRIMARY KEY,
        idempotency_key text NOT NULL,
        actor_id text NOT NULL,
        request_hash text NOT NULL,
        state text NOT NULL CHECK (state IN ('pending','dispatched','failed','cancelled')),
        repository_owner text NOT NULL,
        repository_name text NOT NULL,
        repository_id bigint,
        workflow_ref text NOT NULL,
        request jsonb NOT NULL,
        run_id uuid,
        github_run_id bigint,
        github_run_attempt integer,
        error text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (actor_id, idempotency_key)
      );
      CREATE INDEX dispatch_requests_actor_created_idx
        ON dispatch_requests (actor_id, created_at DESC);
      CREATE INDEX dispatch_requests_repo_state_idx
        ON dispatch_requests (repository_owner, repository_name, state);

      CREATE TABLE checkpoints (
        id uuid PRIMARY KEY,
        source_run_id uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        repository_owner text,
        repository_name text,
        repository_id bigint,
        base_sha text NOT NULL,
        head_sha text NOT NULL,
        branch text NOT NULL,
        session_id text,
        session_leaf_id text,
        session_file_name text,
        summary jsonb NOT NULL,
        status text NOT NULL DEFAULT 'available'
          CHECK (status IN ('available','restored','expired','revoked')),
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        restored_by_run_id uuid,
        restored_at timestamptz
      );
      CREATE INDEX checkpoints_source_run_idx ON checkpoints (source_run_id, created_at DESC);
      CREATE INDEX checkpoints_expires_idx ON checkpoints (expires_at);

      CREATE TABLE checkpoint_artifacts (
        checkpoint_id uuid NOT NULL REFERENCES checkpoints(id) ON DELETE CASCADE,
        name text NOT NULL,
        bytes bigint NOT NULL CHECK (bytes >= 0),
        sha256 text NOT NULL,
        storage_key text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (checkpoint_id, name)
      );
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
