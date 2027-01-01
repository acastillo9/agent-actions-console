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
  {
    id: 6,
    name: "jira_lifecycle_outbox_sync",
    sql: `
      CREATE TABLE IF NOT EXISTS jira_work_item_sync_states (
        work_item_id uuid PRIMARY KEY,
        site_key text NOT NULL,
        desired_state text NOT NULL CHECK (desired_state IN (
          'queued','in_progress','waiting_for_human','checkpointed',
          'cancelled','failed','completed','in_review'
        )),
        desired_version bigint NOT NULL CHECK (desired_version >= 1),
        desired_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
        applied_state text CHECK (applied_state IS NULL OR applied_state IN (
          'queued','in_progress','waiting_for_human','checkpointed',
          'cancelled','failed','completed','in_review'
        )),
        applied_version bigint,
        last_transition_id text,
        last_transition_name text,
        last_transition_at timestamptz,
        last_comment_id text,
        last_comment_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS jira_sync_states_applied_idx
        ON jira_work_item_sync_states (work_item_id, desired_version, applied_version);

      CREATE TABLE IF NOT EXISTS jira_outbox_operations (
        id uuid PRIMARY KEY,
        seq bigserial NOT NULL,
        site_key text NOT NULL,
        work_item_id uuid NOT NULL,
        run_id uuid,
        issue_id text NOT NULL,
        issue_key text NOT NULL,
        project_key text NOT NULL,
        operation_kind text NOT NULL DEFAULT 'state_sync'
          CHECK (operation_kind IN ('state_sync')),
        desired_state text NOT NULL CHECK (desired_state IN (
          'queued','in_progress','waiting_for_human','checkpointed',
          'cancelled','failed','completed','in_review'
        )),
        desired_version bigint NOT NULL CHECK (desired_version >= 1),
        dedupe_key text NOT NULL UNIQUE,
        payload jsonb NOT NULL DEFAULT '{}'::jsonb,
        payload_hash text NOT NULL,
        state text NOT NULL DEFAULT 'pending' CHECK (state IN (
          'pending','processing','completed','dead_letter','superseded','simulated'
        )),
        attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        max_attempts integer NOT NULL DEFAULT 8 CHECK (max_attempts >= 1),
        lease_owner text,
        lease_expires_at timestamptz,
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        last_error_category text,
        last_error_code text,
        external_result jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        completed_at timestamptz
      );
      CREATE INDEX IF NOT EXISTS jira_outbox_worker_idx
        ON jira_outbox_operations (state, next_attempt_at, seq);
      CREATE INDEX IF NOT EXISTS jira_outbox_work_item_idx
        ON jira_outbox_operations (work_item_id, desired_version, seq);
      CREATE INDEX IF NOT EXISTS jira_outbox_site_idx
        ON jira_outbox_operations (site_key, state, next_attempt_at);

      CREATE OR REPLACE FUNCTION jira_sync_compute_desired(p_work_item_id uuid)
      RETURNS jsonb
      LANGUAGE plpgsql
      AS $$
      DECLARE
        wi record;
        v_pub_id uuid;
        v_pub_run_id uuid;
        v_pub_repository_id bigint;
        v_pub_pr_number bigint;
        v_pub_pr_url text;
        v_pub_branch text;
        v_pub_head_sha text;
        v_pub_candidate_hash text;
        v_pub_verified_at timestamptz;
        req_failed boolean := false;
        v_has_pub boolean := false;
        v_run_ended boolean := false;
        v_has_result boolean := false;
        v_run_status text;
        v_run_reason text;
        v_bootstrap text;
        v_factory text;
        v_factory_reason text;
        v_finish text;
        v_category text;
        v_reason text;
        v_reason_raw text;
        v_fallback text := 'failed';
        v_branch text := NULL;
        v_commit text := NULL;
      BEGIN
        SELECT w.*, r.status AS r_status, r.ended_at AS r_ended_at, r.result AS r_result,
               r.branch AS r_branch, r.sha AS r_sha,
               o.bootstrap_state AS o_bootstrap, o.factory_state AS o_factory,
               o.factory_state_reason AS o_factory_reason, o.finish_option AS o_finish
          INTO wi
          FROM work_items w
          LEFT JOIN runs r ON r.id = w.run_id
          LEFT JOIN run_orchestration o ON o.run_id = w.run_id
         WHERE w.id = p_work_item_id;
        IF NOT FOUND THEN
          RETURN NULL;
        END IF;

        IF wi.run_id IS NOT NULL THEN
          SELECT pr.id, pr.run_id, pr.repository_id, pr.pr_number, pr.pr_url,
                 pr.branch, pr.head_sha, pr.candidate_hash, pr.verified_at
            INTO v_pub_id, v_pub_run_id, v_pub_repository_id, v_pub_pr_number,
                 v_pub_pr_url, v_pub_branch, v_pub_head_sha, v_pub_candidate_hash,
                 v_pub_verified_at
            FROM publication_receipts pr
           WHERE pr.run_id = wi.run_id
             AND pr.repository_id = wi.repository_id
             AND lower(pr.repository_owner) = lower(wi.repository_owner)
             AND lower(pr.repository_name) = lower(wi.repository_name)
             AND pr.verification_source = 'github_api'
             AND pr.pr_state = 'open'
             AND pr.pr_url LIKE 'https://%'
             AND (
               wi.publication_ref IS NULL OR (
                 pr.id::text = COALESCE(wi.publication_ref->>'receiptId', '') AND
                 pr.branch = COALESCE(wi.publication_ref->>'branch', '') AND
                 pr.head_sha = COALESCE(wi.publication_ref->>'headSha', '')
               )
             )
           ORDER BY pr.verified_at DESC, pr.id DESC
           LIMIT 1;
          IF FOUND THEN
            v_has_pub := true;
            v_branch := v_pub_branch;
            v_commit := v_pub_head_sha;
          END IF;
          SELECT EXISTS(
            SELECT 1 FROM publication_requests pq
             WHERE pq.run_id = wi.run_id AND pq.status = 'failed'
          ) INTO req_failed;
        END IF;

        v_run_ended := wi.run_id IS NOT NULL AND wi.r_ended_at IS NOT NULL;
        v_has_result := wi.run_id IS NOT NULL AND wi.r_result IS NOT NULL;
        v_run_status := wi.r_status;
        v_run_reason := COALESCE(NULLIF(wi.r_result->>'reason', ''), wi.run_reason);
        v_bootstrap := wi.o_bootstrap;
        v_factory := wi.o_factory;
        v_factory_reason := wi.o_factory_reason;
        v_finish := COALESCE(wi.o_finish, wi.r_result->>'finishOption');

        IF wi.state = 'failed' THEN
          v_category := 'failed';
          IF v_run_ended AND v_run_status = 'failed' THEN
            v_reason_raw := v_run_reason;
          ELSE
            v_reason_raw := COALESCE(wi.last_error_code, v_factory_reason, v_run_reason);
          END IF;
          v_fallback := 'failed';
        ELSIF wi.state = 'cancelled' THEN
          v_category := 'cancelled';
          v_reason_raw := wi.last_error_code;
          v_fallback := 'cancelled';
        ELSIF wi.state = 'checkpointed' THEN
          v_category := 'checkpointed';
          v_reason_raw := 'checkpointed';
          v_fallback := 'checkpointed';
        ELSIF v_has_pub AND wi.run_id IS NOT NULL THEN
          v_category := 'in_review';
          v_reason_raw := 'verified_pr';
          v_fallback := 'verified_pr';
        ELSIF wi.state = 'queued' THEN
          v_category := 'queued';
          v_reason_raw := 'queued';
          v_fallback := 'queued';
        ELSIF wi.state = 'dispatching' THEN
          v_category := 'queued';
          v_reason_raw := 'queued';
          v_fallback := 'queued';
        ELSIF wi.state = 'completed' THEN
          IF v_finish = 'push_pr' THEN
            v_category := 'failed';
            v_reason_raw := 'publication_unverified';
            v_fallback := 'publication_unverified';
          ELSE
            v_category := 'completed';
            IF v_finish = 'keep_branch' THEN
              v_reason_raw := 'keep_branch';
            ELSE
              v_reason_raw := 'completed';
            END IF;
            v_fallback := 'completed';
            v_branch := wi.r_branch;
            v_commit := NULLIF(wi.r_result->>'commit', '');
          END IF;
        ELSE
          -- dispatched or other active state
          IF v_run_status = 'failed'
             OR v_bootstrap = 'failed'
             OR v_factory = 'failed'
             OR req_failed
             OR v_factory_reason = 'publication_failed' THEN
            v_category := 'failed';
            IF v_bootstrap = 'failed' THEN
              v_reason_raw := 'bootstrap_failed';
            ELSIF req_failed OR v_factory_reason = 'publication_failed' THEN
              v_reason_raw := 'publication_failed';
            ELSIF v_run_ended AND v_run_status = 'failed' THEN
              v_reason_raw := v_run_reason;
            ELSE
              v_reason_raw := COALESCE(wi.last_error_code, v_factory_reason);
            END IF;
            v_fallback := 'failed';
          ELSIF v_run_status = 'checkpointed' THEN
            v_category := 'checkpointed';
            v_reason_raw := 'checkpointed';
            v_fallback := 'checkpointed';
          ELSIF v_run_ended AND v_run_status = 'cancelled' THEN
            v_category := 'cancelled';
            v_reason_raw := 'cancelled';
            v_fallback := 'cancelled';
          ELSIF v_run_status = 'waiting_for_input'
             OR v_factory IN ('waiting_for_human_input', 'waiting_for_approval') THEN
            v_category := 'waiting_for_human';
            v_reason_raw := 'waiting_for_human';
            v_fallback := 'waiting_for_human';
          ELSIF v_run_ended AND v_has_result AND v_run_status = 'completed' THEN
            IF v_finish = 'push_pr' THEN
              v_category := 'failed';
              v_reason_raw := 'publication_unverified';
              v_fallback := 'publication_unverified';
            ELSE
              v_category := 'completed';
              IF v_finish = 'keep_branch' THEN
                v_reason_raw := 'keep_branch';
              ELSE
                v_reason_raw := 'completed';
              END IF;
              v_fallback := 'completed';
              v_branch := wi.r_branch;
              v_commit := NULLIF(wi.r_result->>'commit', '');
            END IF;
          ELSE
            v_category := 'in_progress';
            v_reason_raw := 'in_progress';
            v_fallback := 'in_progress';
          END IF;
        END IF;

        v_reason := left(regexp_replace(lower(trim(COALESCE(v_reason_raw, v_fallback))), '[^a-z0-9_-]', '_', 'g'), 64);
        IF v_reason IS NULL OR v_reason = '' THEN
          v_reason := v_fallback;
        END IF;

        RETURN jsonb_build_object(
          'schemaVersion', 1,
          'category', v_category,
          'reasonCode', v_reason,
          'workItemId', wi.id,
          'siteKey', wi.site_key,
          'siteUrl', wi.site_url,
          'issueId', wi.issue_id,
          'issueKey', wi.issue_key,
          'projectKey', wi.project_key,
          'repositoryId', wi.repository_id,
          'repositoryOwner', wi.repository_owner,
          'repositoryName', wi.repository_name,
          'issueRevision', wi.issue_revision,
          'runId', CASE WHEN v_category = 'queued' THEN NULL ELSE wi.run_id END,
          'withdrawnAfterDispatch', wi.withdrawn_after_dispatch_at IS NOT NULL,
          'branch', v_branch,
          'commit', v_commit,
          'publication', CASE
            WHEN v_has_pub THEN jsonb_build_object(
              'receiptId', v_pub_id,
              'runId', v_pub_run_id,
              'repositoryId', v_pub_repository_id,
              'prNumber', v_pub_pr_number,
              'prUrl', v_pub_pr_url,
              'branch', v_pub_branch,
              'headSha', v_pub_head_sha,
              'candidateHash', v_pub_candidate_hash,
              'verifiedAt', v_pub_verified_at
            )
            ELSE NULL
          END
        );
      END;
      $$;

      CREATE OR REPLACE FUNCTION jira_sync_recompute(p_work_item_id uuid)
      RETURNS void
      LANGUAGE plpgsql
      AS $$
      DECLARE
        v_desired jsonb;
        v_row jira_work_item_sync_states%ROWTYPE;
        v_version bigint;
      BEGIN
        v_desired := jira_sync_compute_desired(p_work_item_id);
        IF v_desired IS NULL THEN
          RETURN;
        END IF;
        SELECT * INTO v_row
          FROM jira_work_item_sync_states
         WHERE work_item_id = p_work_item_id
         FOR UPDATE;
        IF FOUND THEN
          IF v_row.desired_snapshot = v_desired THEN
            RETURN;
          END IF;
          v_version := v_row.desired_version + 1;
          UPDATE jira_work_item_sync_states
             SET desired_state = v_desired->>'category',
                 desired_version = v_version,
                 desired_snapshot = v_desired,
                 updated_at = now()
           WHERE work_item_id = p_work_item_id;
        ELSE
          v_version := 1;
          INSERT INTO jira_work_item_sync_states
            (work_item_id, site_key, desired_state, desired_version, desired_snapshot)
          VALUES
            (p_work_item_id, v_desired->>'siteKey', v_desired->>'category', v_version, v_desired);
        END IF;

        UPDATE jira_outbox_operations
           SET state = 'superseded', updated_at = now()
         WHERE work_item_id = p_work_item_id
           AND state = 'pending'
           AND desired_version < v_version;

        INSERT INTO jira_outbox_operations
          (id, site_key, work_item_id, run_id, issue_id, issue_key, project_key,
           operation_kind, desired_state, desired_version, dedupe_key, payload, payload_hash)
        VALUES
          (gen_random_uuid(), v_desired->>'siteKey', p_work_item_id,
           NULLIF(v_desired->>'runId', '')::uuid,
           v_desired->>'issueId', v_desired->>'issueKey', v_desired->>'projectKey',
           'state_sync', v_desired->>'category', v_version,
           format('jira-state-sync:%s:v%s', p_work_item_id, v_version),
           v_desired,
           encode(sha256(convert_to(v_desired::text, 'UTF8')), 'hex'))
        ON CONFLICT (dedupe_key) DO NOTHING;
      END;
      $$;

      CREATE OR REPLACE FUNCTION jira_sync_trigger_work_item() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM jira_sync_recompute(NEW.id);
        RETURN NEW;
      END;
      $$;

      CREATE OR REPLACE FUNCTION jira_sync_trigger_run() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        v_id uuid;
      BEGIN
        FOR v_id IN
          SELECT DISTINCT id FROM work_items
           WHERE run_id = NEW.id
              OR (NEW.work_item_id IS NOT NULL AND id = NEW.work_item_id)
        LOOP
          PERFORM jira_sync_recompute(v_id);
        END LOOP;
        RETURN NEW;
      END;
      $$;

      CREATE OR REPLACE FUNCTION jira_sync_trigger_run_id_ref() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        v_id uuid;
      BEGIN
        FOR v_id IN SELECT id FROM work_items WHERE run_id = NEW.run_id LOOP
          PERFORM jira_sync_recompute(v_id);
        END LOOP;
        RETURN NEW;
      END;
      $$;

      CREATE OR REPLACE FUNCTION jira_sync_trigger_publication_request() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        v_id uuid;
      BEGIN
        IF TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status THEN
          RETURN NEW;
        END IF;
        FOR v_id IN SELECT id FROM work_items WHERE run_id = NEW.run_id LOOP
          PERFORM jira_sync_recompute(v_id);
        END LOOP;
        RETURN NEW;
      END;
      $$;

      CREATE OR REPLACE FUNCTION jira_sync_trigger_checkpoint() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE
        v_id uuid;
      BEGIN
        FOR v_id IN SELECT id FROM work_items WHERE run_id = NEW.source_run_id LOOP
          PERFORM jira_sync_recompute(v_id);
        END LOOP;
        RETURN NEW;
      END;
      $$;

      DROP TRIGGER IF EXISTS jira_sync_work_items_trigger ON work_items;
      CREATE TRIGGER jira_sync_work_items_trigger
        AFTER INSERT OR UPDATE OF state, active, run_id, dispatch_request_id,
          withdrawn_after_dispatch_at, publication_ref, last_error_code,
          run_status, run_reason, closed_at, cancelled_at
        ON work_items
        FOR EACH ROW EXECUTE FUNCTION jira_sync_trigger_work_item();

      DROP TRIGGER IF EXISTS jira_sync_runs_trigger ON runs;
      CREATE TRIGGER jira_sync_runs_trigger
        AFTER INSERT OR UPDATE OF status, ended_at, result, pull_request, branch, sha, work_item_id
        ON runs
        FOR EACH ROW EXECUTE FUNCTION jira_sync_trigger_run();

      DROP TRIGGER IF EXISTS jira_sync_orchestration_trigger ON run_orchestration;
      CREATE TRIGGER jira_sync_orchestration_trigger
        AFTER INSERT OR UPDATE OF bootstrap_state, bootstrap_error, factory_state,
          factory_state_reason, finish_decision_state, finish_option, publication_state,
          design_approval_state, plan_approval_state, execution_state, review_state,
          verification_state, verification_failures
        ON run_orchestration
        FOR EACH ROW EXECUTE FUNCTION jira_sync_trigger_run_id_ref();

      DROP TRIGGER IF EXISTS jira_sync_publication_receipts_trigger ON publication_receipts;
      CREATE TRIGGER jira_sync_publication_receipts_trigger
        AFTER INSERT ON publication_receipts
        FOR EACH ROW EXECUTE FUNCTION jira_sync_trigger_run_id_ref();

      DROP TRIGGER IF EXISTS jira_sync_publication_requests_trigger ON publication_requests;
      CREATE TRIGGER jira_sync_publication_requests_trigger
        AFTER INSERT OR UPDATE OF status, run_id
        ON publication_requests
        FOR EACH ROW EXECUTE FUNCTION jira_sync_trigger_publication_request();

      DROP TRIGGER IF EXISTS jira_sync_checkpoints_trigger ON checkpoints;
      CREATE TRIGGER jira_sync_checkpoints_trigger
        AFTER INSERT OR UPDATE OF status
        ON checkpoints
        FOR EACH ROW EXECUTE FUNCTION jira_sync_trigger_checkpoint();

      DO $$
      DECLARE
        r record;
      BEGIN
        FOR r IN SELECT id FROM work_items ORDER BY created_at ASC LOOP
          PERFORM jira_sync_recompute(r.id);
        END LOOP;
      END;
      $$;
    `,
  },
  {
    id: 7,
    name: "central_workflow_repository_and_checkout_grants",
    sql: `
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS workflow_repository_owner text;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS workflow_repository_name text;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS workflow_repository_id bigint;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS checkout_binding_hash text;

      UPDATE runs
         SET workflow_repository_owner = repository_owner,
             workflow_repository_name = repository_name,
             workflow_repository_id = repository_id
       WHERE workflow_repository_owner IS NULL
          OR workflow_repository_name IS NULL
          OR workflow_repository_id IS NULL;

      ALTER TABLE runs ALTER COLUMN workflow_repository_owner SET NOT NULL;
      ALTER TABLE runs ALTER COLUMN workflow_repository_name SET NOT NULL;
      ALTER TABLE runs ALTER COLUMN workflow_repository_id SET NOT NULL;

      DROP INDEX IF EXISTS runs_run_attempt_unique_idx;
      DROP INDEX IF EXISTS runs_workflow_run_attempt_unique_idx;
      CREATE UNIQUE INDEX runs_workflow_run_attempt_unique_idx
        ON runs (workflow_repository_id, github_run_id, github_run_attempt)
        WHERE github_run_id IS NOT NULL;

      CREATE TABLE runner_checkout_grants (
        id uuid PRIMARY KEY,
        run_id uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        workflow_repository_id bigint NOT NULL,
        github_run_id bigint NOT NULL,
        github_run_attempt integer NOT NULL,
        repository_owner text NOT NULL,
        repository_name text NOT NULL,
        repository_id bigint NOT NULL,
        ref text NOT NULL,
        issued_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        CONSTRAINT runner_checkout_grants_attempt_unique
          UNIQUE (workflow_repository_id, github_run_id, github_run_attempt),
        CONSTRAINT runner_checkout_grants_run_unique UNIQUE (run_id)
      );
      CREATE INDEX runner_checkout_grants_run_idx ON runner_checkout_grants (run_id);
      CREATE INDEX runner_checkout_grants_expires_idx ON runner_checkout_grants (expires_at);
    `,
  },
  {
    id: 8,
    name: "run_thinking_level",
    sql: `
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS thinking_level text;
    `,
  },
  {
    id: 9,
    name: "operator_sessions_oauth_refresh",
    sql: `
      ALTER TABLE operator_sessions ADD COLUMN IF NOT EXISTS oauth_refresh_token_encrypted text;
      ALTER TABLE operator_sessions ADD COLUMN IF NOT EXISTS oauth_expires_at timestamptz;
    `,
  },
  {
    id: 10,
    name: "compact_run_event_history",
    sql: `
      ALTER TABLE runs ADD COLUMN latest_workflow_projection jsonb;
      ALTER TABLE run_events ADD COLUMN projection_base_sequence integer
        CHECK (projection_base_sequence IS NULL OR
          (type = 'workflow_projection' AND projection_base_sequence BETWEEN 1 AND sequence - 1));
      -- Only patches need a separate expanded envelope size for snapshot admission.
      ALTER TABLE run_events ADD COLUMN expanded_size_bytes integer
        CHECK (expanded_size_bytes IS NULL OR expanded_size_bytes >= size_bytes);
      CREATE INDEX run_events_tool_updates_idx ON run_events (run_id, sequence DESC)
        WHERE type = 'tool_update';
      CREATE INDEX run_events_tool_boundaries_idx ON run_events (run_id, (payload->>'toolCallId'), sequence)
        WHERE type IN ('tool_start', 'tool_end');
      CREATE INDEX run_events_projection_anchors_idx ON run_events (run_id, sequence DESC)
        WHERE type = 'workflow_projection' AND projection_base_sequence IS NULL;
      CREATE INDEX run_events_projection_match_idx ON run_events USING hash (payload)
        WHERE type = 'workflow_projection' AND projection_base_sequence IS NULL;

      UPDATE runs r SET latest_workflow_projection = p.payload
      FROM (
        SELECT DISTINCT ON (run_id) run_id, payload FROM run_events
        WHERE type = 'workflow_projection' ORDER BY run_id, sequence DESC
      ) p WHERE r.id = p.run_id;

      -- Every patch replaces whole top-level fields of exactly one full anchor.
      -- A page can therefore start on any sequence, independently of prior pages.
      CREATE VIEW run_event_history AS
        SELECT e.run_id, e.sequence, e.type, e.timestamp, e.size_bytes, e.hash,
          CASE WHEN e.projection_base_sequence IS NULL THEN e.payload ELSE (
            SELECT a.payload FROM run_events a
            WHERE a.run_id = e.run_id AND a.sequence = e.projection_base_sequence
              AND a.type = 'workflow_projection' AND a.projection_base_sequence IS NULL
          ) || e.payload END AS payload
        FROM run_events e;

      -- Also covers a full-row writer during an image-only rollback.
      CREATE FUNCTION cache_workflow_projection() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE snapshot jsonb;
      BEGIN
        SELECT payload INTO snapshot FROM run_event_history
          WHERE run_id = NEW.run_id AND sequence = NEW.sequence;
        IF snapshot IS NULL THEN RAISE EXCEPTION 'Missing workflow projection anchor'; END IF;
        UPDATE runs SET latest_workflow_projection = snapshot
          WHERE id = NEW.run_id AND latest_workflow_projection IS DISTINCT FROM snapshot;
        RETURN NEW;
      END $$;
      CREATE TRIGGER run_events_cache_projection AFTER INSERT ON run_events
        FOR EACH ROW WHEN (NEW.type = 'workflow_projection')
        EXECUTE FUNCTION cache_workflow_projection();
    `,
  },
  {
    id: 11,
    name: "verified_pr_feedback",
    sql: `
      ALTER TABLE run_orchestration
        DROP CONSTRAINT run_orchestration_supervision_policy_check,
        ADD CHECK (supervision_policy IN ('legacy','factory_v1','factory_pr_followup_v1'));

      -- Keep historical IDs after independent run retention. A missing predecessor
      -- must remain distinguishable from a first publication, never SET NULL.
      ALTER TABLE publication_receipts
        DROP CONSTRAINT publication_receipts_repository_id_pr_number_key,
        ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
        ADD COLUMN previous_receipt_id uuid UNIQUE,
        ADD UNIQUE (repository_id, pr_number, revision),
        ADD CHECK ((revision = 1) = (previous_receipt_id IS NULL)),
        ADD CHECK (previous_receipt_id <> id);
      ALTER TABLE runs
        ADD COLUMN parent_run_id uuid,
        ADD COLUMN publication_receipt_id uuid,
        ADD COLUMN feedback_resume_receipt_id uuid,
        ADD COLUMN feedback_trigger text CHECK (feedback_trigger IN ('manual','mention','ci')),
        ADD COLUMN feedback_actor_id varchar(128) CHECK (feedback_actor_id <> ''),
        ADD COLUMN feedback_source_key varchar(256) CHECK (feedback_source_key <> ''),
        ADD CHECK (num_nonnulls(parent_run_id, publication_receipt_id, feedback_trigger,
                               feedback_actor_id, feedback_source_key) IN (0, 5)),
        ADD CHECK (parent_run_id <> id),
        ADD CHECK (parent_run_id IS NULL OR (resume_from_run_id IS NULL AND resume_from_checkpoint_id IS NULL));
      CREATE UNIQUE INDEX runs_feedback_source_idx ON runs (repository_id, feedback_source_key)
        WHERE feedback_source_key IS NOT NULL;
      CREATE INDEX runs_feedback_receipt_idx ON runs (publication_receipt_id)
        WHERE publication_receipt_id IS NOT NULL;
      CREATE INDEX runs_feedback_resume_idx ON runs (feedback_resume_receipt_id)
        WHERE feedback_resume_receipt_id IS NOT NULL;
      CREATE UNIQUE INDEX runs_one_active_feedback_resume_idx ON runs (resume_from_checkpoint_id)
        WHERE feedback_resume_receipt_id IS NOT NULL AND ended_at IS NULL
          AND status NOT IN ('completed','failed','cancelled','checkpointed');
      CREATE INDEX runs_resume_source_idx ON runs (resume_from_run_id) WHERE resume_from_run_id IS NOT NULL;
      ALTER TABLE work_items ADD COLUMN prior_publication_ref jsonb;

      CREATE TABLE github_feedback_prs (
        repository_id bigint NOT NULL,
        pr_number bigint NOT NULL,
        latest_receipt_id uuid NOT NULL,
        ci_repair_heads text[] NOT NULL DEFAULT '{}' CHECK (cardinality(ci_repair_heads) <= 2),
        ci_repair_rounds integer GENERATED ALWAYS AS (cardinality(ci_repair_heads)) STORED,
        ci_status text NOT NULL DEFAULT 'unknown' CHECK (ci_status IN ('unknown','pending','passing','failing')),
        checked_at timestamptz,
        PRIMARY KEY (repository_id, pr_number)
      );
      CREATE INDEX github_feedback_refresh_idx ON github_feedback_prs (checked_at NULLS FIRST);
      INSERT INTO github_feedback_prs (repository_id, pr_number, latest_receipt_id)
        SELECT repository_id, pr_number, id FROM publication_receipts;

      -- A restored session may block another attempt but never inherits update rights.
      CREATE FUNCTION mark_feedback_resume() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        SELECT COALESCE(publication_receipt_id, feedback_resume_receipt_id)
          INTO NEW.feedback_resume_receipt_id FROM runs WHERE id = NEW.resume_from_run_id FOR KEY SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Resume source is unavailable'; END IF;
        IF NEW.feedback_resume_receipt_id IS NOT NULL THEN
          PERFORM 1 FROM github_feedback_prs f JOIN publication_receipts p USING (repository_id, pr_number)
            WHERE p.id = NEW.feedback_resume_receipt_id FOR UPDATE OF f;
          IF NOT EXISTS (SELECT 1 FROM checkpoints WHERE id = NEW.resume_from_checkpoint_id
                         AND source_run_id = NEW.resume_from_run_id AND status = 'available'
                         AND expires_at > clock_timestamp()) THEN
            RAISE EXCEPTION 'Follow-up checkpoint is unavailable';
          END IF;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER runs_mark_feedback_resume BEFORE INSERT ON runs
        FOR EACH ROW WHEN (NEW.resume_from_run_id IS NOT NULL) EXECUTE FUNCTION mark_feedback_resume();

      -- Serialize publication and admission on the same PR row. The latest ID is
      -- a high-water mark: deleting a receipt cannot make an older one current.
      CREATE FUNCTION append_pr_revision() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        prior publication_receipts%ROWTYPE;
      BEGIN
        IF NEW.previous_receipt_id IS NULL THEN
          IF EXISTS (
            SELECT 1 FROM runs r
            LEFT JOIN run_orchestration o ON o.run_id = r.id
            JOIN publication_requests q ON q.id = NEW.publication_request_id
            WHERE r.id = NEW.run_id AND (r.parent_run_id IS NOT NULL
              OR r.feedback_resume_receipt_id IS NOT NULL
              OR o.supervision_policy = 'factory_pr_followup_v1' OR q.candidate ? 'followup')
          ) THEN
            RAISE EXCEPTION 'Follow-up publication requires a predecessor';
          END IF;
          INSERT INTO github_feedback_prs (repository_id, pr_number, latest_receipt_id)
            VALUES (NEW.repository_id, NEW.pr_number, NEW.id);
          RETURN NEW;
        END IF;

        UPDATE github_feedback_prs SET latest_receipt_id = NEW.id, ci_status = 'unknown', checked_at = NULL
          WHERE repository_id = NEW.repository_id AND pr_number = NEW.pr_number
            AND latest_receipt_id = NEW.previous_receipt_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Stale publication predecessor'; END IF;

        SELECT p.* INTO prior FROM publication_receipts p
        JOIN runs r ON r.id = NEW.run_id AND r.publication_receipt_id = p.id AND r.parent_run_id = p.run_id
        JOIN publication_requests q ON q.id = NEW.publication_request_id AND q.run_id = r.id
        WHERE p.id = NEW.previous_receipt_id AND p.head_sha <> NEW.head_sha
          AND (p.repository_id, p.repository_owner, p.repository_name, p.pr_number, p.pr_url,
               p.base_ref, p.base_sha, p.branch) =
              (NEW.repository_id, NEW.repository_owner, NEW.repository_name, NEW.pr_number, NEW.pr_url,
               NEW.base_ref, NEW.base_sha, NEW.branch)
          AND (q.repository_id, q.repository_owner, q.repository_name, q.base_ref, q.base_sha, q.branch,
               q.head_sha, q.candidate_hash, q.idempotency_key) =
              (NEW.repository_id, NEW.repository_owner, NEW.repository_name, NEW.base_ref, NEW.base_sha,
               NEW.branch, NEW.head_sha, NEW.candidate_hash, NEW.idempotency_key)
          AND q.candidate->'followup' = jsonb_build_object(
            'parentRunId', p.run_id, 'publicationReceiptId', p.id, 'prNumber', p.pr_number,
            'priorHeadSha', p.head_sha, 'branch', p.branch, 'baseRef', p.base_ref, 'baseSha', p.base_sha)
        FOR SHARE OF p;
        IF NOT FOUND THEN RAISE EXCEPTION 'Invalid publication predecessor'; END IF;
        NEW.revision := prior.revision + 1;
        RETURN NEW;
      END $$;
      CREATE TRIGGER publication_receipts_append_revision BEFORE INSERT ON publication_receipts
        FOR EACH ROW EXECUTE FUNCTION append_pr_revision();

      CREATE TABLE github_feedback_deliveries (
        delivery_id varchar(128) PRIMARY KEY,
        payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
        event_name text NOT NULL CHECK (event_name IN ('issue_comment','pull_request_review',
          'pull_request_review_comment','check_suite','workflow_run')),
        action varchar(32) NOT NULL,
        repository_id bigint NOT NULL,
        pr_number bigint CHECK (pr_number > 0),
        sender_id bigint NOT NULL,
        subject_id bigint NOT NULL,
        head_sha text CHECK (head_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
        receipt_id uuid,
        source_key varchar(256),
        state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','processing','completed','ignored','failed')),
        attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_attempt_at timestamptz NOT NULL DEFAULT now(),
        lease_owner varchar(128),
        lease_expires_at timestamptz,
        result_code varchar(128),
        run_id uuid,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (repository_id, source_key)
      );
      CREATE INDEX github_feedback_due_idx ON github_feedback_deliveries (next_attempt_at, lease_expires_at)
        WHERE state IN ('pending','processing');
      CREATE INDEX github_feedback_retention_idx ON github_feedback_deliveries (updated_at);

      -- A parent trigger can enter while a child is taking ownership. Wait for the
      -- previous writer before reading work_items, not just before updating the version.
      ALTER FUNCTION jira_sync_recompute(uuid) RENAME TO jira_sync_recompute_locked;
      CREATE FUNCTION jira_sync_recompute(p_work_item_id uuid) RETURNS void
      LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM 1 FROM jira_work_item_sync_states WHERE work_item_id = p_work_item_id FOR UPDATE;
        PERFORM jira_sync_recompute_locked(p_work_item_id);
      END;
      $$;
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
