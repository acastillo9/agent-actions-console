import type { Pool, PoolClient } from "pg";
import {
  JIRA_OUTBOX_STATES,
  JIRA_SYNC_CATEGORIES,
  type JiraOutboxState,
  type JiraSyncCategory,
  type JiraSyncRunSnapshot,
  type JiraWorkItemState,
} from "@agent-actions-console/protocol";
import { withTransaction } from "../db/migrations.js";
import type { Queryable } from "../runs/repository.js";

export interface JiraSyncPublicationSnapshot {
  receiptId: string;
  runId: string;
  repositoryId: number;
  prNumber: number;
  prUrl: string;
  branch: string;
  headSha: string;
  candidateHash: string;
  verifiedAt: string;
}

export interface JiraSyncDesiredSnapshot {
  schemaVersion: number;
  category: JiraSyncCategory;
  reasonCode: string;
  workItemId: string;
  siteKey: string;
  siteUrl: string;
  issueId: string;
  issueKey: string;
  projectKey: string;
  repositoryId: number;
  repositoryOwner: string;
  repositoryName: string;
  issueRevision: string;
  runId: string | null;
  withdrawnAfterDispatch: boolean;
  branch: string | null;
  commit: string | null;
  publication: JiraSyncPublicationSnapshot | null;
}

export interface JiraSyncStateRecord {
  workItemId: string;
  siteKey: string;
  desiredState: JiraSyncCategory;
  desiredVersion: number;
  desiredSnapshot: JiraSyncDesiredSnapshot;
  appliedState: JiraSyncCategory | null;
  appliedVersion: number | null;
  lastTransitionId: string | null;
  lastTransitionName: string | null;
  lastTransitionAt: string | null;
  lastCommentId: string | null;
  lastCommentAt: string | null;
  updatedAt: string;
}

export interface JiraOutboxOperationRecord {
  id: string;
  seq: number;
  siteKey: string;
  workItemId: string;
  runId: string | null;
  issueId: string;
  issueKey: string;
  projectKey: string;
  operationKind: "state_sync";
  desiredState: JiraSyncCategory;
  desiredVersion: number;
  dedupeKey: string;
  payload: JiraSyncDesiredSnapshot;
  payloadHash: string;
  state: JiraOutboxState;
  attempts: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  nextAttemptAt: string;
  lastErrorCategory: string | null;
  lastErrorCode: string | null;
  externalResult: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

interface SyncStateRow {
  work_item_id: string;
  site_key: string;
  desired_state: JiraSyncCategory;
  desired_version: string | number;
  desired_snapshot: JiraSyncDesiredSnapshot;
  applied_state: JiraSyncCategory | null;
  applied_version: string | number | null;
  last_transition_id: string | null;
  last_transition_name: string | null;
  last_transition_at: Date | string | null;
  last_comment_id: string | null;
  last_comment_at: Date | string | null;
  updated_at: Date | string;
}

interface OutboxRow {
  id: string;
  seq: string | number;
  site_key: string;
  work_item_id: string;
  run_id: string | null;
  issue_id: string;
  issue_key: string;
  project_key: string;
  operation_kind: "state_sync";
  desired_state: JiraSyncCategory;
  desired_version: string | number;
  dedupe_key: string;
  payload: JiraSyncDesiredSnapshot;
  payload_hash: string;
  state: JiraOutboxState;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_expires_at: Date | string | null;
  next_attempt_at: Date | string;
  last_error_category: string | null;
  last_error_code: string | null;
  external_result: Record<string, unknown> | null;
  created_at: Date | string;
  updated_at: Date | string;
  completed_at: Date | string | null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoNullable(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

function mapSyncState(row: SyncStateRow): JiraSyncStateRecord {
  return {
    workItemId: row.work_item_id,
    siteKey: row.site_key,
    desiredState: JIRA_SYNC_CATEGORIES.includes(row.desired_state)
      ? row.desired_state
      : "failed",
    desiredVersion: Number(row.desired_version),
    desiredSnapshot: row.desired_snapshot,
    appliedState:
      row.applied_state !== null && JIRA_SYNC_CATEGORIES.includes(row.applied_state)
        ? row.applied_state
        : null,
    appliedVersion: row.applied_version === null ? null : Number(row.applied_version),
    lastTransitionId: row.last_transition_id,
    lastTransitionName: row.last_transition_name,
    lastTransitionAt: isoNullable(row.last_transition_at),
    lastCommentId: row.last_comment_id,
    lastCommentAt: isoNullable(row.last_comment_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapOutboxRow(row: OutboxRow): JiraOutboxOperationRecord {
  return {
    id: row.id,
    seq: Number(row.seq),
    siteKey: row.site_key,
    workItemId: row.work_item_id,
    runId: row.run_id,
    issueId: row.issue_id,
    issueKey: row.issue_key,
    projectKey: row.project_key,
    operationKind: row.operation_kind,
    desiredState: row.desired_state,
    desiredVersion: Number(row.desired_version),
    dedupeKey: row.dedupe_key,
    payload: row.payload,
    payloadHash: row.payload_hash,
    state: JIRA_OUTBOX_STATES.includes(row.state) ? row.state : "pending",
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: isoNullable(row.lease_expires_at),
    nextAttemptAt: iso(row.next_attempt_at),
    lastErrorCategory: row.last_error_category,
    lastErrorCode: row.last_error_code,
    externalResult: row.external_result,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    completedAt: isoNullable(row.completed_at),
  };
}

export interface JiraOutboxStats {
  pending: number;
  processing: number;
  deadLetter: number;
  simulated: number;
  oldestPendingAgeMs: number;
}

export class JiraOutboxRepository {
  constructor(private readonly pool: Pool) {}

  async findSyncState(
    workItemId: string,
    queryable: Queryable = this.pool,
  ): Promise<JiraSyncStateRecord | null> {
    const result = await queryable.query<SyncStateRow>(
      "SELECT * FROM jira_work_item_sync_states WHERE work_item_id = $1",
      [workItemId],
    );
    const row = result.rows[0];
    return row ? mapSyncState(row) : null;
  }

  async findOperationById(
    id: string,
    queryable: Queryable = this.pool,
  ): Promise<JiraOutboxOperationRecord | null> {
    const result = await queryable.query<OutboxRow>(
      "SELECT * FROM jira_outbox_operations WHERE id = $1",
      [id],
    );
    const row = result.rows[0];
    return row ? mapOutboxRow(row) : null;
  }

  async latestOperationForWorkItem(
    workItemId: string,
    queryable: Queryable = this.pool,
  ): Promise<JiraOutboxOperationRecord | null> {
    const result = await queryable.query<OutboxRow>(
      `SELECT * FROM jira_outbox_operations
       WHERE work_item_id = $1
       ORDER BY seq DESC LIMIT 1`,
      [workItemId],
    );
    const row = result.rows[0];
    return row ? mapOutboxRow(row) : null;
  }

  async recoverStaleLeases(nowIso: string): Promise<number> {
    const result = await this.pool.query(
      `UPDATE jira_outbox_operations SET
         state = 'pending',
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_attempt_at = $1::timestamptz,
         last_error_category = COALESCE(last_error_category, 'lease_expired'),
         last_error_code = COALESCE(last_error_code, 'lease_expired'),
         updated_at = now()
       WHERE state = 'processing'
         AND lease_expires_at IS NOT NULL
         AND lease_expires_at < $1::timestamptz`,
      [nowIso],
    );
    return result.rowCount ?? 0;
  }

  async deadLetterExhausted(maxAttempts: number, nowIso: string): Promise<number> {
    const result = await this.pool.query(
      `UPDATE jira_outbox_operations SET
         state = 'dead_letter',
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error_category = COALESCE(last_error_category, 'retry_exhausted'),
         last_error_code = COALESCE(last_error_code, 'max_attempts_exhausted'),
         updated_at = now()
       WHERE attempts >= $1
         AND (
           state = 'pending'
           OR (state = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at < $2::timestamptz)
         )`,
      [maxAttempts, nowIso],
    );
    return result.rowCount ?? 0;
  }

  async claimDue(
    leaseOwner: string,
    nowIso: string,
    leaseMs: number,
    limit: number,
    maxAttempts: number,
  ): Promise<JiraOutboxOperationRecord[]> {
    const leaseExpires = new Date(Date.parse(nowIso) + leaseMs).toISOString();
    const result = await this.pool.query<OutboxRow>(
      `WITH due AS (
         SELECT o.id
         FROM jira_outbox_operations o
         WHERE o.attempts < $5
           AND (
             (o.state = 'pending' AND o.next_attempt_at <= $2::timestamptz)
             OR (
               o.state = 'processing'
               AND o.lease_expires_at IS NOT NULL
               AND o.lease_expires_at < $2::timestamptz
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM jira_outbox_operations earlier
             WHERE earlier.work_item_id = o.work_item_id
               AND earlier.id <> o.id
               AND earlier.state IN ('pending','processing')
               AND (
                 earlier.desired_version < o.desired_version
                 OR (earlier.desired_version = o.desired_version AND earlier.seq < o.seq)
               )
           )
         ORDER BY o.next_attempt_at ASC, o.seq ASC
         FOR UPDATE SKIP LOCKED
         LIMIT $4
       )
       UPDATE jira_outbox_operations o SET
         state = 'processing',
         lease_owner = $1,
         lease_expires_at = $3::timestamptz,
         attempts = o.attempts + 1,
         max_attempts = $6,
         updated_at = now()
       FROM due
       WHERE o.id = due.id
       RETURNING o.*`,
      [leaseOwner, nowIso, leaseExpires, limit, maxAttempts, maxAttempts],
    );
    return result.rows.map(mapOutboxRow);
  }

  async supersedeOperation(
    id: string,
    leaseOwner: string,
    reason: string = "superseded_by_newer_state",
    db: Queryable = this.pool,
  ): Promise<void> {
    await db.query(
      `UPDATE jira_outbox_operations SET
         state = 'superseded',
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error_category = 'superseded',
         last_error_code = $3,
         updated_at = now()
       WHERE id = $1 AND state = 'processing' AND lease_owner = $2`,
      [id, leaseOwner, reason],
    );
  }

  async recordExternalResult(
    id: string,
    leaseOwner: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE jira_outbox_operations SET
         external_result = COALESCE(external_result, '{}'::jsonb) || $3::jsonb,
         updated_at = now()
       WHERE id = $1 AND lease_owner = $2`,
      [id, leaseOwner, JSON.stringify(patch)],
    );
  }

  // Lock in work-item -> desired-state -> operation order, as in ownership
  // transfer and recomputation. Hold only across a single bounded mutation,
  // never across the preceding issue, transition or comment reads.
  async withCurrentOperation<T>(
    operation: JiraOutboxOperationRecord,
    leaseOwner: string,
    write: (client: PoolClient) => Promise<T>,
  ): Promise<T | null> {
    return withTransaction(this.pool, async (client) => {
      const owner = await client.query<{ run_id: string | null; state: JiraWorkItemState }>(
        "SELECT run_id, state FROM work_items WHERE id=$1 FOR UPDATE", [operation.workItemId],
      );
      const item = owner.rows[0];
      const desired = await client.query(
        `SELECT 1 FROM jira_work_item_sync_states WHERE work_item_id=$1
           AND desired_version=$2 AND desired_state=$3 FOR UPDATE`,
        [operation.workItemId, operation.desiredVersion, operation.desiredState],
      );
      const lease = await client.query(
        `SELECT 1 FROM jira_outbox_operations WHERE id=$1 AND state='processing' AND lease_owner=$2
           AND attempts=$3 AND lease_expires_at > clock_timestamp() FOR UPDATE`,
        [operation.id, leaseOwner, operation.attempts],
      );
      if (!lease.rowCount) return null;
      // Queued snapshots intentionally omit the run while dispatch is binding.
      const queued = operation.desiredState === "queued" && operation.runId === null &&
        (item?.state === "queued" || item?.state === "dispatching");
      if (!item || !desired.rowCount || (!queued && item.run_id !== operation.runId)) {
        await this.supersedeOperation(operation.id, leaseOwner, "superseded_by_newer_state", client);
        return null;
      }
      return write(client);
    });
  }

  async completeOperation(
    operation: JiraOutboxOperationRecord,
    leaseOwner: string,
    externalResult: Record<string, unknown>,
  ): Promise<boolean> {
    return (await this.withCurrentOperation(operation, leaseOwner, async (client) => {
      const updated = await client.query<OutboxRow>(
        `UPDATE jira_outbox_operations SET
           state = 'completed',
           lease_owner = NULL,
           lease_expires_at = NULL,
           last_error_category = NULL,
           last_error_code = NULL,
           external_result = COALESCE(external_result, '{}'::jsonb) || $3::jsonb,
           completed_at = now(),
           updated_at = now()
         WHERE id = $1 AND state = 'processing' AND lease_owner = $2
         RETURNING *`,
        [operation.id, leaseOwner, JSON.stringify(externalResult)],
      );
      if (!updated.rows[0]) return false;
      const patch = updated.rows[0].external_result ?? {};
      const transitionId =
        typeof patch.transitionId === "string" ? patch.transitionId.slice(0, 128) : null;
      const transitionName =
        typeof patch.transitionName === "string" ? patch.transitionName.slice(0, 100) : null;
      const transitionSatisfied = patch.transitionSatisfied === true;
      const commentId = typeof patch.commentId === "string" ? patch.commentId.slice(0, 128) : null;
      await client.query(
        `UPDATE jira_work_item_sync_states SET
           applied_state = CASE
             WHEN COALESCE(applied_version, 0) <= $2 THEN $3
             ELSE applied_state
           END,
           applied_version = GREATEST(COALESCE(applied_version, 0), $2),
           last_transition_id = COALESCE($4, last_transition_id),
           last_transition_name = COALESCE($5, last_transition_name),
           last_transition_at = CASE WHEN $7::boolean THEN now() ELSE last_transition_at END,
           last_comment_id = COALESCE($6, last_comment_id),
           last_comment_at = CASE WHEN $8::boolean THEN now() ELSE last_comment_at END,
           updated_at = now()
         WHERE work_item_id = $1`,
        [
          operation.workItemId,
          operation.desiredVersion,
          operation.desiredState,
          transitionId,
          transitionName,
          commentId,
          transitionId !== null || transitionSatisfied,
          commentId !== null,
        ],
      );
      return true;
    })) ?? false;
  }

  async simulateOperation(
    operation: JiraOutboxOperationRecord,
    leaseOwner: string,
    externalResult: Record<string, unknown>,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE jira_outbox_operations SET
         state = 'simulated',
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error_category = NULL,
         last_error_code = NULL,
         external_result = COALESCE(external_result, '{}'::jsonb) || $3::jsonb,
         completed_at = now(),
         updated_at = now()
       WHERE id = $1 AND state = 'processing' AND lease_owner = $2`,
      [operation.id, leaseOwner, JSON.stringify(externalResult)],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async retryOperation(
    operation: JiraOutboxOperationRecord,
    leaseOwner: string,
    input: {
      nextAttemptAt: string;
      errorCategory: string;
      errorCode: string;
      maxAttempts: number;
    },
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE jira_outbox_operations SET
         state = 'pending',
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_attempt_at = $3::timestamptz,
         max_attempts = $6,
         last_error_category = $4,
         last_error_code = $5,
         updated_at = now()
       WHERE id = $1 AND state = 'processing' AND lease_owner = $2`,
      [
        operation.id,
        leaseOwner,
        input.nextAttemptAt,
        input.errorCategory.slice(0, 64),
        input.errorCode.slice(0, 64),
        input.maxAttempts,
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async deadLetterOperation(
    operation: JiraOutboxOperationRecord,
    leaseOwner: string,
    input: {
      errorCategory: string;
      errorCode: string;
      externalResultPatch?: Record<string, unknown>;
    },
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE jira_outbox_operations SET
         state = 'dead_letter',
         lease_owner = NULL,
         lease_expires_at = NULL,
         last_error_category = $3,
         last_error_code = $4,
         external_result = COALESCE(external_result, '{}'::jsonb) || $5::jsonb,
         updated_at = now()
       WHERE id = $1 AND state = 'processing' AND lease_owner = $2`,
      [
        operation.id,
        leaseOwner,
        input.errorCategory.slice(0, 64),
        input.errorCode.slice(0, 64),
        JSON.stringify(input.externalResultPatch ?? {}),
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * When sync is enabled after a dry-run, reset the latest simulated operation
   * for any still-unapplied desired state back to pending without changing its
   * deterministic dedupe key.
   */
  async reactivateSimulated(): Promise<number> {
    const result = await this.pool.query(
      `UPDATE jira_outbox_operations o SET
         state = 'pending',
         attempts = 0,
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_attempt_at = now(),
         last_error_category = NULL,
         last_error_code = NULL,
         completed_at = NULL,
         updated_at = now()
       WHERE o.id IN (
         SELECT DISTINCT ON (op.work_item_id) op.id
         FROM jira_outbox_operations op
         JOIN jira_work_item_sync_states s ON s.work_item_id = op.work_item_id
         WHERE op.state = 'simulated'
           AND COALESCE(s.applied_version, 0) < s.desired_version
         ORDER BY op.work_item_id, op.seq DESC
       )
       AND NOT EXISTS (
         SELECT 1 FROM jira_outbox_operations active
         WHERE active.work_item_id = o.work_item_id
           AND active.id <> o.id
           AND active.state IN ('pending','processing')
       )`,
    );
    return result.rowCount ?? 0;
  }

  async retryLatestDeadLetter(
    workItemId: string,
    maxAttempts: number,
    queryable: Queryable = this.pool,
  ): Promise<JiraOutboxOperationRecord | null> {
    const result = await queryable.query<OutboxRow>(
      `WITH target AS (
         SELECT id FROM jira_outbox_operations
         WHERE work_item_id = $1 AND state = 'dead_letter'
         ORDER BY seq DESC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE jira_outbox_operations o SET
         state = 'pending',
         attempts = 0,
         max_attempts = $2,
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_attempt_at = now(),
         last_error_category = NULL,
         last_error_code = NULL,
         completed_at = NULL,
         updated_at = now()
       FROM target
       WHERE o.id = target.id
       RETURNING o.*`,
      [workItemId, maxAttempts],
    );
    const row = result.rows[0];
    return row ? mapOutboxRow(row) : null;
  }

  async stats(nowIso: string): Promise<JiraOutboxStats> {
    const result = await this.pool.query<{
      pending: string;
      processing: string;
      dead_letter: string;
      simulated: string;
      oldest_pending: Date | string | null;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE state = 'pending')::text AS pending,
         COUNT(*) FILTER (WHERE state = 'processing')::text AS processing,
         COUNT(*) FILTER (WHERE state = 'dead_letter')::text AS dead_letter,
         COUNT(*) FILTER (WHERE state = 'simulated')::text AS simulated,
         MIN(created_at) FILTER (WHERE state IN ('pending','processing')) AS oldest_pending
       FROM jira_outbox_operations`,
    );
    const row = result.rows[0];
    const oldestMs =
      row?.oldest_pending !== null && row?.oldest_pending !== undefined
        ? Date.parse(iso(row.oldest_pending))
        : null;
    return {
      pending: Number(row?.pending ?? 0),
      processing: Number(row?.processing ?? 0),
      deadLetter: Number(row?.dead_letter ?? 0),
      simulated: Number(row?.simulated ?? 0),
      oldestPendingAgeMs:
        oldestMs === null ? 0 : Math.max(0, Date.parse(nowIso) - oldestMs),
    };
  }

  async syncSnapshotForWorkItem(
    workItemId: string,
    queryable: Queryable = this.pool,
  ): Promise<JiraSyncRunSnapshot | null> {
    const result = await queryable.query<{
      w_id: string;
      site_key: string;
      site_url: string;
      issue_id: string;
      issue_key: string;
      project_key: string;
      work_item_state: JiraWorkItemState;
      issue_revision: string;
      desired_state: JiraSyncCategory;
      desired_version: string | number;
      applied_state: JiraSyncCategory | null;
      applied_version: string | number | null;
      last_transition_id: string | null;
      last_transition_name: string | null;
      last_transition_at: Date | string | null;
      last_comment_id: string | null;
      last_comment_at: Date | string | null;
    }>(
      `SELECT w.id AS w_id, w.site_key, w.site_url, w.issue_id, w.issue_key, w.project_key,
              w.state AS work_item_state, w.issue_revision,
              s.desired_state, s.desired_version, s.applied_state, s.applied_version,
              s.last_transition_id, s.last_transition_name, s.last_transition_at,
              s.last_comment_id, s.last_comment_at
       FROM work_items w
       JOIN jira_work_item_sync_states s ON s.work_item_id = w.id
       WHERE w.id = $1`,
      [workItemId],
    );
    const row = result.rows[0];
    if (!row) return null;
    const latest = await this.latestOperationForWorkItem(workItemId, queryable);
    const dead = await queryable.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM jira_outbox_operations WHERE work_item_id = $1 AND state = 'dead_letter'",
      [workItemId],
    );
    const pub = await queryable.query<{
      publication_ref: JiraSyncRunSnapshot["verifiedPublication"];
    }>("SELECT publication_ref FROM work_items WHERE id = $1", [workItemId]);
    return {
      workItemId: row.w_id,
      siteKey: row.site_key,
      siteUrl: row.site_url,
      issueId: row.issue_id,
      issueKey: row.issue_key,
      projectKey: row.project_key,
      issueUrl: `${row.site_url.replace(/\/$/, "")}/browse/${encodeURIComponent(row.issue_key)}`,
      workItemState: row.work_item_state,
      issueRevision: row.issue_revision,
      desiredState: row.desired_state,
      desiredVersion: Number(row.desired_version),
      appliedState: row.applied_state,
      appliedVersion: row.applied_version === null ? null : Number(row.applied_version),
      operation:
        latest === null
          ? null
          : {
              id: latest.id,
              kind: latest.operationKind,
              state: latest.state,
              attempts: latest.attempts,
              nextAttemptAt: latest.nextAttemptAt,
              lastErrorCategory: latest.lastErrorCategory,
              lastErrorCode: latest.lastErrorCode,
            },
      deadLetterCount: Number(dead.rows[0]?.count ?? 0),
      lastTransition:
        row.last_transition_at === null
          ? null
          : {
              id: row.last_transition_id,
              statusName: row.last_transition_name,
              at: iso(row.last_transition_at),
            },
      lastComment:
        row.last_comment_at === null
          ? null
          : {
              id: row.last_comment_id,
              at: iso(row.last_comment_at),
            },
      lastErrorCategory:
        latest?.lastErrorCategory ?? (latest?.state === "dead_letter" ? "failed" : null),
      lastErrorCode: latest?.lastErrorCode ?? null,
      verifiedPublication: pub.rows[0]?.publication_ref ?? null,
    };
  }
}

