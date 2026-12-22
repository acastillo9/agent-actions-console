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
  {
    id: 3,
    name: "factory_bootstrap_and_supervision_policy",
    sql: `
      ALTER TABLE commands ADD COLUMN IF NOT EXISTS sender_type text;
      ALTER TABLE commands ADD COLUMN IF NOT EXISTS sender_id text;
      ALTER TABLE commands ADD COLUMN IF NOT EXISTS sender_role text;

      CREATE TABLE run_orchestration (
        run_id uuid PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        start_mode text NOT NULL DEFAULT 'manual'
          CHECK (start_mode IN ('manual','automatic')),
        supervision_policy text NOT NULL DEFAULT 'legacy'
          CHECK (supervision_policy IN ('legacy','factory_v1')),
        policy_version integer NOT NULL DEFAULT 1 CHECK (policy_version >= 1),
        bootstrap_state text NOT NULL DEFAULT 'not_required'
          CHECK (bootstrap_state IN (
            'not_required','skipped_resume','pending','start_sent','start_accepted',
            'prompt_pending','prompt_sent','prompt_accepted','failed'
          )),
        bootstrap_start_command_id text,
        bootstrap_prompt_command_id text,
        objective_hash text,
        bootstrap_error text,
        factory_state text NOT NULL DEFAULT 'not_applicable'
          CHECK (factory_state IN (
            'not_applicable','bootstrapping','active','waiting_for_human_input',
            'waiting_for_approval','ready_for_finish','completed','failed','cancelled',
            'checkpointed'
          )),
        factory_state_reason text,
        bootstrap_gate text NOT NULL DEFAULT 'not_required'
          CHECK (bootstrap_gate IN (
            'not_required','pending','satisfied','failed','skipped_resume'
          )),
        design_approval_state text NOT NULL DEFAULT 'none'
          CHECK (design_approval_state IN ('none','pending','approved','not_approved')),
        plan_approval_state text NOT NULL DEFAULT 'none'
          CHECK (plan_approval_state IN ('none','pending','approved','not_approved')),
        execution_state text NOT NULL DEFAULT 'none'
          CHECK (execution_state IN ('none','pending','completed')),
        review_state text NOT NULL DEFAULT 'none'
          CHECK (review_state IN ('none','pending','completed')),
        verification_state text NOT NULL DEFAULT 'none'
          CHECK (verification_state IN ('none','failed','passed','exception')),
        finish_decision_state text NOT NULL DEFAULT 'none'
          CHECK (finish_decision_state IN ('none','pending','approved','selected','not_approved')),
        finish_option text
          CHECK (finish_option IS NULL OR finish_option IN ('push_pr','keep_branch','merge_local')),
        publication_state text NOT NULL DEFAULT 'not_required'
          CHECK (publication_state IN ('not_required','pending','verified','failed')),
        verification_failures jsonb NOT NULL DEFAULT '[]'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      INSERT INTO run_orchestration (run_id)
        SELECT id FROM runs
        ON CONFLICT (run_id) DO NOTHING;

      CREATE TABLE run_approval_records (
        id uuid PRIMARY KEY,
        run_id uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        kind text NOT NULL CHECK (kind IN ('design','plan','finish','security_sensitive')),
        outcome text NOT NULL CHECK (outcome IN (
          'approved','declined','answered','cancelled','expired','error','unknown'
        )),
        approved boolean NOT NULL,
        selected_choice text,
        structured_approval_id text,
        dialog_request_id text,
        tool_call_id text,
        summary text NOT NULL DEFAULT '',
        artifact_path text,
        candidate_revision text,
        actor_type text,
        actor_id text,
        actor_login text,
        actor_role text,
        timed_out boolean NOT NULL DEFAULT false,
        recorded_at timestamptz NOT NULL DEFAULT now(),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX run_approval_records_run_kind_idx
        ON run_approval_records (run_id, kind, recorded_at DESC);
      CREATE UNIQUE INDEX run_approval_records_structured_idx
        ON run_approval_records (run_id, structured_approval_id)
        WHERE structured_approval_id IS NOT NULL;
      CREATE UNIQUE INDEX run_approval_records_dialog_idx
        ON run_approval_records (run_id, dialog_request_id)
        WHERE dialog_request_id IS NOT NULL;

      CREATE TABLE run_verification_exceptions (
        id uuid PRIMARY KEY,
        run_id uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        reason text NOT NULL,
        actor_type text,
        actor_id text,
        actor_login text,
        actor_role text,
        candidate_revision text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX run_verification_exceptions_run_idx
        ON run_verification_exceptions (run_id, created_at DESC);
    `,
  },
  {
    id: 4,
    name: "secure_publication_candidates_receipts",
    sql: `
      ALTER TABLE run_approval_records ADD COLUMN IF NOT EXISTS publication_request_id uuid;
      ALTER TABLE run_approval_records ADD COLUMN IF NOT EXISTS candidate_hash text;
      ALTER TABLE run_approval_records ADD COLUMN IF NOT EXISTS approval_consumed_at timestamptz;
      CREATE INDEX IF NOT EXISTS run_approval_records_publication_idx
        ON run_approval_records (run_id, publication_request_id)
        WHERE publication_request_id IS NOT NULL;

      CREATE TABLE publication_requests (
        id uuid PRIMARY KEY,
        run_id uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        repository_owner text NOT NULL,
        repository_name text NOT NULL,
        repository_id bigint NOT NULL,
        tool_call_id text,
        candidate jsonb,
        candidate_hash text,
        base_ref text,
        base_sha text,
        branch text,
        head_sha text,
        idempotency_key text NOT NULL,
        publishable boolean NOT NULL DEFAULT false,
        issues jsonb NOT NULL DEFAULT '[]'::jsonb,
        protected_paths jsonb NOT NULL DEFAULT '[]'::jsonb,
        status text NOT NULL CHECK (status IN (
          'requested','candidate_pending','awaiting_approval','approved','uploading',
          'publishing','pushed','pr_created','verified','failed','cancelled'
        )),
        failure_code text,
        failure_message text,
        failure_retryable boolean NOT NULL DEFAULT false,
        approval_record_id uuid,
        approval_actor_type text,
        approval_actor_id text,
        approval_actor_login text,
        approval_actor_role text,
        approval_selected_choice text,
        approved_at timestamptz,
        approval_consumed_at timestamptz,
        external_ref jsonb,
        pr_number bigint,
        pr_url text,
        lease_owner text,
        lease_expires_at timestamptz,
        publisher_attempts integer NOT NULL DEFAULT 0 CHECK (publisher_attempts >= 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX publication_requests_run_idx
        ON publication_requests (run_id, created_at DESC);
      CREATE INDEX publication_requests_worker_idx
        ON publication_requests (status, lease_expires_at, updated_at);
      CREATE UNIQUE INDEX publication_requests_one_active_per_run
        ON publication_requests (run_id)
        WHERE status NOT IN ('verified','failed','cancelled');
      CREATE UNIQUE INDEX publication_requests_idempotency_idx
        ON publication_requests (repository_id, idempotency_key);
      CREATE UNIQUE INDEX publication_requests_repo_branch_head_idx
        ON publication_requests (repository_id, branch, head_sha)
        WHERE branch IS NOT NULL AND head_sha IS NOT NULL
          AND status NOT IN ('failed','cancelled');

      CREATE TABLE publication_artifacts (
        publication_request_id uuid NOT NULL REFERENCES publication_requests(id) ON DELETE CASCADE,
        name text NOT NULL CHECK (name = 'candidate.bundle'),
        bytes bigint NOT NULL CHECK (bytes > 0),
        sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        storage_key text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (publication_request_id, name)
      );

      CREATE TABLE publication_receipts (
        id uuid PRIMARY KEY,
        publication_request_id uuid NOT NULL UNIQUE REFERENCES publication_requests(id) ON DELETE CASCADE,
        run_id uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        repository_owner text NOT NULL,
        repository_name text NOT NULL,
        repository_id bigint NOT NULL,
        base_ref text NOT NULL,
        base_sha text NOT NULL,
        branch text NOT NULL,
        head_sha text NOT NULL,
        candidate_hash text NOT NULL CHECK (candidate_hash ~ '^[0-9a-f]{64}$'),
        idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[0-9a-f]{64}$'),
        pr_number bigint NOT NULL CHECK (pr_number > 0),
        pr_url text NOT NULL CHECK (pr_url LIKE 'https://%'),
        pr_state text NOT NULL CHECK (pr_state = 'open'),
        verification_source text NOT NULL CHECK (verification_source = 'github_api'),
        verified_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (repository_id, pr_number)
      );
      CREATE INDEX publication_receipts_run_idx
        ON publication_receipts (run_id, verified_at DESC);
    `,
  },
  {
    id: 5,
    name: "jira_intake_work_items_dispatch_scheduling",
    sql: `
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS work_item_id uuid;
      CREATE INDEX IF NOT EXISTS runs_work_item_idx ON runs (work_item_id) WHERE work_item_id IS NOT NULL;

      ALTER TABLE dispatch_requests DROP CONSTRAINT IF EXISTS dispatch_requests_state_check;
      ALTER TABLE dispatch_requests ADD CONSTRAINT dispatch_requests_state_check
        CHECK (state IN ('pending','retrying','dispatched','failed','cancelled'));

      CREATE TABLE jira_webhook_receipts (
        id uuid PRIMARY KEY,
        site_key text NOT NULL,
        delivery_id text NOT NULL,
        source text NOT NULL CHECK (source IN ('webhook','reconcile')),
        webhook_event text NOT NULL,
        transition_kind text NOT NULL CHECK (transition_kind IN ('enter_ready','leave_ready','ignored')),
        issue_id text,
        issue_key text,
        project_key text,
        transition_id text,
        issue_revision text,
        state text NOT NULL CHECK (state IN ('received','processing','completed','ignored','rejected','superseded')),
        outcome_code text,
        error_message text,
        attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        lease_owner text,
        lease_expires_at timestamptz,
        payload_hash text,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        received_at timestamptz NOT NULL DEFAULT now(),
        processed_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (site_key, delivery_id)
      );
      CREATE INDEX jira_webhook_receipts_worker_idx
        ON jira_webhook_receipts (state, next_attempt_at, received_at);

      CREATE TABLE work_items (
        id uuid PRIMARY KEY,
        site_key text NOT NULL,
        site_url text NOT NULL,
        issue_id text NOT NULL,
        issue_key text NOT NULL,
        project_key text NOT NULL,
        repository_owner text NOT NULL,
        repository_name text NOT NULL,
        repository_id bigint NOT NULL,
        source_actor_id text,
        source_actor_login text,
        delivery_id text,
        receipt_id uuid,
        ready_transition_id text,
        issue_revision text NOT NULL,
        objective text,
        objective_hash text NOT NULL,
        snapshot_hash text NOT NULL,
        mapping_snapshot jsonb NOT NULL,
        state text NOT NULL CHECK (state IN (
          'queued','dispatching','dispatched','completed','failed','cancelled','checkpointed'
        )),
        active boolean NOT NULL DEFAULT true,
        run_id uuid,
        dispatch_request_id uuid,
        last_error_code text,
        last_error_message text,
        dispatch_attempts integer NOT NULL DEFAULT 0 CHECK (dispatch_attempts >= 0),
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        lease_owner text,
        lease_expires_at timestamptz,
        withdraw_requested_at timestamptz,
        dispatch_started_at timestamptz,
        withdrawn_after_dispatch_at timestamptz,
        dispatched_at timestamptz,
        cancelled_at timestamptz,
        closed_at timestamptz,
        run_status text,
        run_reason text,
        publication_ref jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX work_items_active_issue_idx
        ON work_items (site_key, issue_id) WHERE active;
      CREATE UNIQUE INDEX work_items_transition_idx
        ON work_items (site_key, issue_id, ready_transition_id)
        WHERE ready_transition_id IS NOT NULL;
      CREATE UNIQUE INDEX work_items_run_unique_idx
        ON work_items (run_id) WHERE run_id IS NOT NULL;
      CREATE INDEX work_items_queue_idx
        ON work_items (state, next_attempt_at, created_at) WHERE active;
      CREATE INDEX work_items_issue_idx
        ON work_items (site_key, issue_id, created_at DESC);
      CREATE INDEX work_items_repository_idx
        ON work_items (repository_id, state) WHERE active;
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
