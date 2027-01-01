import type { Pool, PoolClient } from "pg";
import {
  JIRA_RECEIPT_STATES,
  JIRA_TRANSITION_KINDS,
  JIRA_WORK_ITEM_STATES,
  type JiraReceiptOutcome,
  type JiraReceiptState,
  type JiraTransitionKind,
  type JiraWorkItemState,
  type ThinkingLevel,
  type VerifiedPublicationReceipt,
} from "@agent-actions-console/protocol";
import { withTransaction } from "../db/migrations.js";
import type { Queryable } from "../runs/repository.js";

export interface JiraReceiptRecord {
  id: string;
  siteKey: string;
  deliveryId: string;
  source: "webhook" | "reconcile";
  webhookEvent: string;
  transitionKind: JiraTransitionKind;
  issueId: string | null;
  issueKey: string | null;
  projectKey: string | null;
  transitionId: string | null;
  issueRevision: string | null;
  state: JiraReceiptState;
  outcomeCode: string | null;
  errorMessage: string | null;
  attemptCount: number;
  nextAttemptAt: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  payloadHash: string | null;
  metadata: Record<string, unknown>;
  receivedAt: string;
  processedAt: string | null;
  updatedAt: string;
}

export interface WorkItemMappingSnapshot {
  siteKey: string;
  siteUrl: string;
  projectKey: string;
  repository: { owner: string; name: string; id: number };
  baseRef: string;
  model: string;
  thinkingLevel?: ThinkingLevel | null;
  executionMode: "inline" | "subagent";
  startMode: "automatic";
  supervisionPolicy: "factory_v1";
  acceptanceCriteriaFieldId: string;
  workflowRef: string | null;
}

export interface WorkItemPublicationRef {
  receiptId: string;
  prNumber: number;
  prUrl: string;
  branch: string;
  headSha: string;
  candidateHash: string;
  baseRef: string;
  baseSha: string;
  verifiedAt: string;
}

export interface WorkItemRecord {
  id: string;
  siteKey: string;
  siteUrl: string;
  issueId: string;
  issueKey: string;
  projectKey: string;
  repositoryOwner: string;
  repositoryName: string;
  repositoryId: number;
  sourceActorId: string | null;
  sourceActorLogin: string | null;
  deliveryId: string | null;
  receiptId: string | null;
  readyTransitionId: string | null;
  issueRevision: string;
  objective: string | null;
  objectiveHash: string;
  snapshotHash: string;
  mappingSnapshot: WorkItemMappingSnapshot;
  state: JiraWorkItemState;
  active: boolean;
  runId: string | null;
  dispatchRequestId: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  dispatchAttempts: number;
  nextAttemptAt: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  withdrawRequestedAt: string | null;
  dispatchStartedAt: string | null;
  withdrawnAfterDispatchAt: string | null;
  dispatchedAt: string | null;
  cancelledAt: string | null;
  closedAt: string | null;
  runStatus: string | null;
  runReason: string | null;
  publicationRef: WorkItemPublicationRef | null;
  priorPublicationRef: WorkItemPublicationRef | null;
  createdAt: string;
  updatedAt: string;
}

interface ReceiptRow {
  id: string;
  site_key: string;
  delivery_id: string;
  source: "webhook" | "reconcile";
  webhook_event: string;
  transition_kind: JiraTransitionKind;
  issue_id: string | null;
  issue_key: string | null;
  project_key: string | null;
  transition_id: string | null;
  issue_revision: string | null;
  state: JiraReceiptState;
  outcome_code: string | null;
  error_message: string | null;
  attempt_count: number;
  next_attempt_at: Date | string;
  lease_owner: string | null;
  lease_expires_at: Date | string | null;
  payload_hash: string | null;
  metadata: Record<string, unknown>;
  received_at: Date | string;
  processed_at: Date | string | null;
  updated_at: Date | string;
}

interface WorkItemRow {
  id: string;
  site_key: string;
  site_url: string;
  issue_id: string;
  issue_key: string;
  project_key: string;
  repository_owner: string;
  repository_name: string;
  repository_id: string | number;
  source_actor_id: string | null;
  source_actor_login: string | null;
  delivery_id: string | null;
  receipt_id: string | null;
  ready_transition_id: string | null;
  issue_revision: string;
  objective: string | null;
  objective_hash: string;
  snapshot_hash: string;
  mapping_snapshot: WorkItemMappingSnapshot;
  state: JiraWorkItemState;
  active: boolean;
  run_id: string | null;
  dispatch_request_id: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  dispatch_attempts: number;
  next_attempt_at: Date | string;
  lease_owner: string | null;
  lease_expires_at: Date | string | null;
  withdraw_requested_at: Date | string | null;
  dispatch_started_at: Date | string | null;
  withdrawn_after_dispatch_at: Date | string | null;
  dispatched_at: Date | string | null;
  cancelled_at: Date | string | null;
  closed_at: Date | string | null;
  run_status: string | null;
  run_reason: string | null;
  publication_ref: WorkItemPublicationRef | null;
  prior_publication_ref: WorkItemPublicationRef | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoNullable(value: Date | string | null): string | null {
  return value === null ? null : iso(value);
}

function mapReceiptRow(row: ReceiptRow): JiraReceiptRecord {
  return {
    id: row.id,
    siteKey: row.site_key,
    deliveryId: row.delivery_id,
    source: row.source,
    webhookEvent: row.webhook_event,
    transitionKind: JIRA_TRANSITION_KINDS.includes(row.transition_kind)
      ? row.transition_kind
      : "ignored",
    issueId: row.issue_id,
    issueKey: row.issue_key,
    projectKey: row.project_key,
    transitionId: row.transition_id,
    issueRevision: row.issue_revision,
    state: JIRA_RECEIPT_STATES.includes(row.state) ? row.state : "received",
    outcomeCode: row.outcome_code,
    errorMessage: row.error_message,
    attemptCount: row.attempt_count,
    nextAttemptAt: iso(row.next_attempt_at),
    leaseOwner: row.lease_owner,
    leaseExpiresAt: isoNullable(row.lease_expires_at),
    payloadHash: row.payload_hash,
    metadata: row.metadata ?? {},
    receivedAt: iso(row.received_at),
    processedAt: isoNullable(row.processed_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapWorkItemRow(row: WorkItemRow): WorkItemRecord {
  return {
    id: row.id,
    siteKey: row.site_key,
    siteUrl: row.site_url,
    issueId: row.issue_id,
    issueKey: row.issue_key,
    projectKey: row.project_key,
    repositoryOwner: row.repository_owner,
    repositoryName: row.repository_name,
    repositoryId: Number(row.repository_id),
    sourceActorId: row.source_actor_id,
    sourceActorLogin: row.source_actor_login,
    deliveryId: row.delivery_id,
    receiptId: row.receipt_id,
    readyTransitionId: row.ready_transition_id,
    issueRevision: row.issue_revision,
    objective: row.objective,
    objectiveHash: row.objective_hash,
    snapshotHash: row.snapshot_hash,
    mappingSnapshot: row.mapping_snapshot,
    state: JIRA_WORK_ITEM_STATES.includes(row.state) ? row.state : "failed",
    active: row.active,
    runId: row.run_id,
    dispatchRequestId: row.dispatch_request_id,
    lastErrorCode: row.last_error_code,
    lastErrorMessage: row.last_error_message,
    dispatchAttempts: row.dispatch_attempts,
    nextAttemptAt: iso(row.next_attempt_at),
    leaseOwner: row.lease_owner,
    leaseExpiresAt: isoNullable(row.lease_expires_at),
    withdrawRequestedAt: isoNullable(row.withdraw_requested_at),
    dispatchStartedAt: isoNullable(row.dispatch_started_at),
    withdrawnAfterDispatchAt: isoNullable(row.withdrawn_after_dispatch_at),
    dispatchedAt: isoNullable(row.dispatched_at),
    cancelledAt: isoNullable(row.cancelled_at),
    closedAt: isoNullable(row.closed_at),
    runStatus: row.run_status,
    runReason: row.run_reason,
    publicationRef: row.publication_ref,
    priorPublicationRef: row.prior_publication_ref,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export interface InsertReceiptInput {
  id: string;
  siteKey: string;
  deliveryId: string;
  source: "webhook" | "reconcile";
  webhookEvent: string;
  transitionKind: JiraTransitionKind;
  issueId: string | null;
  issueKey: string | null;
  projectKey: string | null;
  transitionId: string | null;
  issueRevision: string | null;
  state: JiraReceiptState;
  outcomeCode?: string | null;
  errorMessage?: string | null;
  payloadHash?: string | null;
  metadata?: Record<string, unknown>;
}

export interface InsertWorkItemInput {
  id: string;
  siteKey: string;
  siteUrl: string;
  issueId: string;
  issueKey: string;
  projectKey: string;
  repository: { owner: string; name: string; id: number };
  sourceActorId: string | null;
  sourceActorLogin: string | null;
  deliveryId: string | null;
  receiptId: string | null;
  readyTransitionId: string | null;
  issueRevision: string;
  objective: string;
  objectiveHash: string;
  snapshotHash: string;
  mappingSnapshot: WorkItemMappingSnapshot;
}

export type WithdrawalAction =
  | "cancelled_pre_dispatch"
  | "withdraw_requested"
  | "recorded_after_dispatch"
  | "already_terminal";

export interface WithdrawalResult {
  action: WithdrawalAction;
  workItem: WorkItemRecord;
  runId: string | null;
  newlyRecorded: boolean;
}

export class JiraRepository {
  constructor(private readonly pool: Pool) {}

  async insertReceipt(
    input: InsertReceiptInput,
    queryable: Queryable = this.pool,
  ): Promise<{ inserted: boolean; record: JiraReceiptRecord }> {
    const result = await queryable.query<ReceiptRow>(
      `INSERT INTO jira_webhook_receipts (
         id, site_key, delivery_id, source, webhook_event, transition_kind,
         issue_id, issue_key, project_key, transition_id, issue_revision,
         state, outcome_code, error_message, payload_hash, metadata,
         processed_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
         CASE WHEN $12 IN ('ignored','rejected','superseded') THEN now() ELSE NULL END)
       ON CONFLICT (site_key, delivery_id) DO NOTHING
       RETURNING *`,
      [
        input.id,
        input.siteKey,
        input.deliveryId,
        input.source,
        input.webhookEvent,
        input.transitionKind,
        input.issueId,
        input.issueKey,
        input.projectKey,
        input.transitionId,
        input.issueRevision,
        input.state,
        input.outcomeCode ?? null,
        input.errorMessage ?? null,
        input.payloadHash ?? null,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    if (result.rows[0]) return { inserted: true, record: mapReceiptRow(result.rows[0]) };
    const existing = await this.findReceiptByDelivery(input.siteKey, input.deliveryId, queryable);
    if (!existing) throw new Error("Jira receipt conflict without existing row");
    return { inserted: false, record: existing };
  }

  async findReceiptById(
    id: string,
    queryable: Queryable = this.pool,
  ): Promise<JiraReceiptRecord | null> {
    const result = await queryable.query<ReceiptRow>(
      "SELECT * FROM jira_webhook_receipts WHERE id = $1",
      [id],
    );
    const row = result.rows[0];
    return row ? mapReceiptRow(row) : null;
  }

  async findReceiptByDelivery(
    siteKey: string,
    deliveryId: string,
    queryable: Queryable = this.pool,
  ): Promise<JiraReceiptRecord | null> {
    const result = await queryable.query<ReceiptRow>(
      "SELECT * FROM jira_webhook_receipts WHERE site_key = $1 AND delivery_id = $2",
      [siteKey, deliveryId],
    );
    const row = result.rows[0];
    return row ? mapReceiptRow(row) : null;
  }

  async claimDueReceipts(
    leaseOwner: string,
    nowIso: string,
    leaseMs: number,
    limit: number,
  ): Promise<JiraReceiptRecord[]> {
    const leaseExpires = new Date(Date.parse(nowIso) + leaseMs).toISOString();
    const result = await this.pool.query<ReceiptRow>(
      `WITH due AS (
         SELECT id FROM jira_webhook_receipts
         WHERE (
           state = 'received' AND next_attempt_at <= $2::timestamptz
         ) OR (
           state = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at < $2::timestamptz
         )
         ORDER BY received_at ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT $4
       )
       UPDATE jira_webhook_receipts r
       SET state = 'processing',
           lease_owner = $1,
           lease_expires_at = $3::timestamptz,
           attempt_count = r.attempt_count + 1,
           updated_at = now()
       FROM due
       WHERE r.id = due.id
       RETURNING r.*`,
      [leaseOwner, nowIso, leaseExpires, limit],
    );
    return result.rows.map(mapReceiptRow);
  }

  async finishReceipt(
    id: string,
    state: JiraReceiptState,
    outcomeCode: JiraReceiptOutcome | string,
    errorMessage: string | null,
    metadataPatch: Record<string, unknown> = {},
  ): Promise<JiraReceiptRecord | null> {
    const result = await this.pool.query<ReceiptRow>(
      `UPDATE jira_webhook_receipts SET
         state = $2,
         outcome_code = $3,
         error_message = $4,
         metadata = metadata || $5::jsonb,
         lease_owner = NULL,
         lease_expires_at = NULL,
         processed_at = CASE WHEN $2 IN ('completed','ignored','rejected','superseded') THEN now() ELSE processed_at END,
         updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [id, state, outcomeCode, errorMessage, JSON.stringify(metadataPatch)],
    );
    const row = result.rows[0];
    return row ? mapReceiptRow(row) : null;
  }

  async retryReceipt(
    id: string,
    nextAttemptAt: string,
    outcomeCode: string,
    errorMessage: string | null,
  ): Promise<JiraReceiptRecord | null> {
    const result = await this.pool.query<ReceiptRow>(
      `UPDATE jira_webhook_receipts SET
         state = 'received',
         next_attempt_at = $2::timestamptz,
         outcome_code = $3,
         error_message = $4,
         lease_owner = NULL,
         lease_expires_at = NULL,
         updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [id, nextAttemptAt, outcomeCode, errorMessage],
    );
    const row = result.rows[0];
    return row ? mapReceiptRow(row) : null;
  }

  async claimNextQueuedWorkItem(
    leaseOwner: string,
    nowIso: string,
    leaseMs: number,
  ): Promise<WorkItemRecord | null> {
    const leaseExpires = new Date(Date.parse(nowIso) + leaseMs).toISOString();
    const result = await this.pool.query<WorkItemRow>(
      `WITH next AS (
         SELECT id FROM work_items
         WHERE active = true AND state = 'queued' AND next_attempt_at <= $2::timestamptz
         ORDER BY created_at ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       UPDATE work_items w
       SET state = 'dispatching',
           lease_owner = $1,
           lease_expires_at = $3::timestamptz,
           dispatch_attempts = w.dispatch_attempts + 1,
           updated_at = now()
       FROM next
       WHERE w.id = next.id
       RETURNING w.*`,
      [leaseOwner, nowIso, leaseExpires],
    );
    const row = result.rows[0];
    return row ? mapWorkItemRow(row) : null;
  }

  async findWorkItemById(
    id: string,
    queryable: Queryable = this.pool,
  ): Promise<WorkItemRecord | null> {
    const result = await queryable.query<WorkItemRow>(
      "SELECT * FROM work_items WHERE id = $1",
      [id],
    );
    const row = result.rows[0];
    return row ? mapWorkItemRow(row) : null;
  }

  async findActiveWorkItemByIssue(
    siteKey: string,
    issueId: string,
    queryable: Queryable = this.pool,
  ): Promise<WorkItemRecord | null> {
    const result = await queryable.query<WorkItemRow>(
      "SELECT * FROM work_items WHERE site_key = $1 AND issue_id = $2 AND active = true LIMIT 1",
      [siteKey, issueId],
    );
    const row = result.rows[0];
    return row ? mapWorkItemRow(row) : null;
  }

  async findLatestWorkItemByIssue(
    siteKey: string,
    issueId: string,
    queryable: Queryable = this.pool,
  ): Promise<WorkItemRecord | null> {
    const result = await queryable.query<WorkItemRow>(
      `SELECT * FROM work_items WHERE site_key = $1 AND issue_id = $2
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [siteKey, issueId],
    );
    const row = result.rows[0];
    return row ? mapWorkItemRow(row) : null;
  }

  async findWorkItemByTransition(
    siteKey: string,
    issueId: string,
    transitionId: string,
    queryable: Queryable = this.pool,
  ): Promise<WorkItemRecord | null> {
    const result = await queryable.query<WorkItemRow>(
      `SELECT * FROM work_items
       WHERE site_key = $1 AND issue_id = $2 AND ready_transition_id = $3 LIMIT 1`,
      [siteKey, issueId, transitionId],
    );
    const row = result.rows[0];
    return row ? mapWorkItemRow(row) : null;
  }

  async listActiveWorkItemIssues(limit: number): Promise<Array<{ siteKey: string; issueId: string }>> {
    const result = await this.pool.query<{ site_key: string; issue_id: string }>(
      `SELECT DISTINCT site_key, issue_id FROM work_items
       WHERE active = true ORDER BY site_key, issue_id LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => ({ siteKey: row.site_key, issueId: row.issue_id }));
  }

  async countActiveQueue(): Promise<{ global: number; byProject: Map<string, number>; byRepository: Map<number, number> }> {
    const rows = await this.pool.query<{
      project_key: string;
      repository_id: string | number;
      count: string;
    }>(
      `SELECT project_key, repository_id, COUNT(*)::text AS count
       FROM work_items
       WHERE active = true AND state IN ('queued','dispatching')
       GROUP BY project_key, repository_id`,
    );
    let global = 0;
    const byProject = new Map<string, number>();
    const byRepository = new Map<number, number>();
    for (const row of rows.rows) {
      const count = Number(row.count);
      global += count;
      byProject.set(row.project_key, (byProject.get(row.project_key) ?? 0) + count);
      const repoId = Number(row.repository_id);
      byRepository.set(repoId, (byRepository.get(repoId) ?? 0) + count);
    }
    return { global, byProject, byRepository };
  }

  async queueStats(nowIso: string): Promise<{ depth: number; oldestAgeMs: number }> {
    const result = await this.pool.query<{ count: string; oldest: Date | string | null }>(
      `SELECT COUNT(*)::text AS count, MIN(created_at) AS oldest
       FROM work_items WHERE active = true AND state IN ('queued','dispatching')`,
    );
    const row = result.rows[0];
    const depth = Number(row?.count ?? 0);
    const oldestMs = row?.oldest !== null && row?.oldest !== undefined ? Date.parse(iso(row.oldest)) : null;
    return {
      depth,
      oldestAgeMs: oldestMs === null ? 0 : Math.max(0, Date.parse(nowIso) - oldestMs),
    };
  }

  async queueBoundCounts(
    projectKey: string,
    repositoryId: number,
    queryable: Queryable = this.pool,
  ): Promise<{ global: number; project: number; repository: number }> {
    const result = await queryable.query<{
      global_count: string;
      project_count: string;
      repository_count: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE true)::text AS global_count,
         COUNT(*) FILTER (WHERE project_key = $1)::text AS project_count,
         COUNT(*) FILTER (WHERE repository_id = $2)::text AS repository_count
       FROM work_items
       WHERE active = true AND state IN ('queued','dispatching')`,
      [projectKey, repositoryId],
    );
    const row = result.rows[0];
    return {
      global: Number(row?.global_count ?? 0),
      project: Number(row?.project_count ?? 0),
      repository: Number(row?.repository_count ?? 0),
    };
  }

  async insertWorkItem(
    input: InsertWorkItemInput,
    queryable: Queryable = this.pool,
  ): Promise<WorkItemRecord> {
    const result = await queryable.query<WorkItemRow>(
      `INSERT INTO work_items (
         id, site_key, site_url, issue_id, issue_key, project_key,
         repository_owner, repository_name, repository_id,
         source_actor_id, source_actor_login, delivery_id, receipt_id,
         ready_transition_id, issue_revision, objective, objective_hash,
         snapshot_hash, mapping_snapshot, state, active, next_attempt_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,
         'queued', true, now()
       )
       RETURNING *`,
      [
        input.id,
        input.siteKey,
        input.siteUrl,
        input.issueId,
        input.issueKey,
        input.projectKey,
        input.repository.owner,
        input.repository.name,
        input.repository.id,
        input.sourceActorId,
        input.sourceActorLogin,
        input.deliveryId,
        input.receiptId,
        input.readyTransitionId,
        input.issueRevision,
        input.objective,
        input.objectiveHash,
        input.snapshotHash,
        JSON.stringify(input.mappingSnapshot),
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Work item insert returned no row");
    return mapWorkItemRow(row);
  }

  async lockForDispatch(
    client: PoolClient,
    workItemId: string,
    leaseOwner: string,
    nowIso: string,
  ): Promise<WorkItemRecord | null> {
    const result = await client.query<WorkItemRow>(
      `SELECT * FROM work_items
       WHERE id = $1 AND state = 'dispatching' AND lease_owner = $2
         AND withdraw_requested_at IS NULL
       FOR UPDATE`,
      [workItemId, leaseOwner],
    );
    const row = result.rows[0];
    if (!row) return null;
    void nowIso;
    return mapWorkItemRow(row);
  }

  async linkDispatch(
    client: PoolClient,
    input: {
      workItemId: string;
      leaseOwner: string;
      runId: string;
      dispatchRequestId: string;
    },
  ): Promise<WorkItemRecord | null> {
    const result = await client.query<WorkItemRow>(
      `UPDATE work_items SET
         run_id = COALESCE(run_id, $3),
         dispatch_request_id = COALESCE(dispatch_request_id, $4),
         dispatch_started_at = COALESCE(dispatch_started_at, now()),
         objective = NULL,
         updated_at = now()
       WHERE id = $1 AND state = 'dispatching' AND lease_owner = $2
         AND withdraw_requested_at IS NULL
       RETURNING *`,
      [input.workItemId, input.leaseOwner, input.runId, input.dispatchRequestId],
    );
    const row = result.rows[0];
    return row ? mapWorkItemRow(row) : null;
  }

  async isWithdrawalRequestedForLease(
    workItemId: string,
    leaseOwner: string,
  ): Promise<{ workItem: WorkItemRecord } | null> {
    const result = await this.pool.query<WorkItemRow>(
      `SELECT * FROM work_items
       WHERE id = $1 AND lease_owner = $2 AND withdraw_requested_at IS NOT NULL`,
      [workItemId, leaseOwner],
    );
    const row = result.rows[0];
    return row ? { workItem: mapWorkItemRow(row) } : null;
  }

  async markWorkItemDispatched(input: {
    workItemId: string;
    runId: string;
    dispatchRequestId: string | null;
    withdrawnAfterDispatch: boolean;
  }): Promise<WorkItemRecord | null> {
    const result = await this.pool.query<WorkItemRow>(
      `UPDATE work_items SET
         state = 'dispatched',
         active = true,
         run_id = COALESCE(run_id, $2),
         dispatch_request_id = COALESCE(dispatch_request_id, $3::uuid),
         dispatched_at = COALESCE(dispatched_at, now()),
         withdrawn_after_dispatch_at = CASE
           WHEN $4::boolean THEN COALESCE(withdrawn_after_dispatch_at, now())
           ELSE withdrawn_after_dispatch_at
         END,
         last_error_code = NULL,
         last_error_message = NULL,
         lease_owner = NULL,
         lease_expires_at = NULL,
         updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [input.workItemId, input.runId, input.dispatchRequestId, input.withdrawnAfterDispatch],
    );
    const row = result.rows[0];
    return row ? mapWorkItemRow(row) : null;
  }

  async markWorkItemRetryable(input: {
    workItemId: string;
    code: string;
    message: string;
    nextAttemptAt: string;
  }): Promise<WorkItemRecord | null> {
    const result = await this.pool.query<WorkItemRow>(
      `UPDATE work_items SET
         state = 'queued',
         active = true,
         next_attempt_at = $3::timestamptz,
         last_error_code = $2,
         last_error_message = $4,
         lease_owner = NULL,
         lease_expires_at = NULL,
         updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [input.workItemId, input.code, input.nextAttemptAt, input.message],
    );
    const row = result.rows[0];
    return row ? mapWorkItemRow(row) : null;
  }

  async markWorkItemFailed(input: {
    workItemId: string;
    code: string;
    message: string;
  }): Promise<WorkItemRecord | null> {
    const result = await this.pool.query<WorkItemRow>(
      `UPDATE work_items SET
         state = 'failed',
         active = false,
         objective = NULL,
         closed_at = COALESCE(closed_at, now()),
         last_error_code = $2,
         last_error_message = $3,
         lease_owner = NULL,
         lease_expires_at = NULL,
         updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [input.workItemId, input.code, input.message],
    );
    const row = result.rows[0];
    return row ? mapWorkItemRow(row) : null;
  }

  async markWorkItemCancelled(input: {
    workItemId: string;
    code: string;
    message: string;
  }): Promise<WorkItemRecord | null> {
    const result = await this.pool.query<WorkItemRow>(
      `UPDATE work_items SET
         state = 'cancelled',
         active = false,
         objective = NULL,
         cancelled_at = COALESCE(cancelled_at, now()),
         closed_at = COALESCE(closed_at, now()),
         withdraw_requested_at = COALESCE(withdraw_requested_at, now()),
         last_error_code = $2,
         last_error_message = $3,
         lease_owner = NULL,
         lease_expires_at = NULL,
         updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [input.workItemId, input.code, input.message],
    );
    const row = result.rows[0];
    return row ? mapWorkItemRow(row) : null;
  }

  async applyWithdrawal(
    siteKey: string,
    issueId: string,
  ): Promise<WithdrawalResult | null> {
    return withTransaction(this.pool, async (client) => {
      const existing = await client.query<WorkItemRow>(
        `SELECT * FROM work_items
         WHERE site_key = $1 AND issue_id = $2 AND active = true
         FOR UPDATE`,
        [siteKey, issueId],
      );
      const row = existing.rows[0];
      if (!row) return null;
      const workItem = mapWorkItemRow(row);
      if (
        workItem.state === "completed" ||
        workItem.state === "failed" ||
        workItem.state === "cancelled" ||
        workItem.state === "checkpointed" ||
        !workItem.active
      ) {
        return { action: "already_terminal", workItem, runId: workItem.runId, newlyRecorded: false };
      }
      if (workItem.state === "dispatched") {
        const newlyRecorded = workItem.withdrawnAfterDispatchAt === null;
        const updated = await client.query<WorkItemRow>(
          `UPDATE work_items SET
             withdrawn_after_dispatch_at = COALESCE(withdrawn_after_dispatch_at, now()),
             updated_at = now()
           WHERE id = $1 RETURNING *`,
          [workItem.id],
        );
        return {
          action: "recorded_after_dispatch",
          workItem: mapWorkItemRow(updated.rows[0] ?? row),
          runId: workItem.runId,
          newlyRecorded,
        };
      }
      if (workItem.state === "queued") {
        const updated = await client.query<WorkItemRow>(
          `UPDATE work_items SET
             state = 'cancelled',
             active = false,
             objective = NULL,
             cancelled_at = COALESCE(cancelled_at, now()),
             closed_at = COALESCE(closed_at, now()),
             withdraw_requested_at = COALESCE(withdraw_requested_at, now()),
             last_error_code = 'ready_withdrawn_before_dispatch',
             last_error_message = 'Jira issue left the Ready status before dispatch',
             lease_owner = NULL,
             lease_expires_at = NULL,
             updated_at = now()
           WHERE id = $1 RETURNING *`,
          [workItem.id],
        );
        return {
          action: "cancelled_pre_dispatch",
          workItem: mapWorkItemRow(updated.rows[0] ?? row),
          runId: workItem.runId,
          newlyRecorded: true,
        };
      }
      // dispatching: set the flag; the worker checks it before and after GitHub dispatch.
      const updated = await client.query<WorkItemRow>(
        `UPDATE work_items SET
           withdraw_requested_at = COALESCE(withdraw_requested_at, now()),
           updated_at = now()
         WHERE id = $1 RETURNING *`,
        [workItem.id],
      );
      return {
        action: "withdraw_requested",
        workItem: mapWorkItemRow(updated.rows[0] ?? row),
        runId: workItem.runId,
        newlyRecorded: workItem.withdrawRequestedAt === null,
      };
    });
  }

  async cancelDispatchingLease(
    workItemId: string,
    leaseOwner: string,
    code: string,
    message: string,
  ): Promise<WorkItemRecord | null> {
    const result = await this.pool.query<WorkItemRow>(
      `UPDATE work_items SET
         state = 'cancelled',
         active = false,
         objective = NULL,
         cancelled_at = COALESCE(cancelled_at, now()),
         closed_at = COALESCE(closed_at, now()),
         withdraw_requested_at = COALESCE(withdraw_requested_at, now()),
         last_error_code = $3,
         last_error_message = $4,
         lease_owner = NULL,
         lease_expires_at = NULL,
         updated_at = now()
       WHERE id = $1 AND lease_owner = $2 AND state = 'dispatching'
       RETURNING *`,
      [workItemId, leaseOwner, code, message],
    );
    const row = result.rows[0];
    return row ? mapWorkItemRow(row) : null;
  }

  async listStaleLeasedWorkItems(
    nowIso: string,
    limit: number,
  ): Promise<WorkItemRecord[]> {
    const result = await this.pool.query<WorkItemRow>(
      `SELECT * FROM work_items
       WHERE active = true
         AND (
           (state = 'dispatching' AND lease_expires_at IS NOT NULL AND lease_expires_at < $1::timestamptz)
           OR (state = 'queued' AND lease_owner IS NOT NULL)
         )
       ORDER BY updated_at ASC LIMIT $2`,
      [nowIso, limit],
    );
    return result.rows.map(mapWorkItemRow);
  }

  async resetStaleQueuedLease(workItemId: string): Promise<WorkItemRecord | null> {
    const result = await this.pool.query<WorkItemRow>(
      `UPDATE work_items SET
         state = 'queued',
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_attempt_at = now(),
         updated_at = now()
       WHERE id = $1 AND state IN ('queued','dispatching')
       RETURNING *`,
      [workItemId],
    );
    const row = result.rows[0];
    return row ? mapWorkItemRow(row) : null;
  }

  async linkFollowup(
    client: PoolClient,
    workItemId: string,
    receipt: VerifiedPublicationReceipt,
    childId: string,
    dispatchId: string,
  ): Promise<boolean> {
    const item = await this.findWorkItemById(workItemId, client);
    if (!item) return false;
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`jira-work:${item.siteKey}:${item.issueId}`]);
    const latest = await this.findLatestWorkItemByIssue(item.siteKey, item.issueId, client);
    const active = await this.findActiveWorkItemByIssue(item.siteKey, item.issueId, client);
    if (latest?.id !== workItemId || (active && active.id !== workItemId)) return false;

    const { receiptId, prNumber, prUrl, branch, headSha, candidateHash, baseRef, baseSha, verifiedAt } = receipt;
    const prior: WorkItemPublicationRef = {
      receiptId, prNumber, prUrl, branch, headSha, candidateHash, baseRef, baseSha, verifiedAt,
    };
    // The previous owner may be a non-publishing attempt against the same receipt.
    const linked = await client.query(
      `UPDATE work_items w SET run_id=$2, dispatch_request_id=$3, state='dispatched', active=true,
         prior_publication_ref=$4::jsonb, publication_ref=NULL, run_status=NULL, run_reason=NULL,
         objective=NULL, closed_at=NULL, cancelled_at=NULL, dispatched_at=now(), dispatch_started_at=now(),
         last_error_code=NULL, last_error_message=NULL, lease_owner=NULL, lease_expires_at=NULL, updated_at=now()
       WHERE w.id=$1 AND w.repository_id=$5 AND w.repository_owner=$6 AND w.repository_name=$7
         AND EXISTS (SELECT 1 FROM runs r WHERE r.id=w.run_id AND r.work_item_id=w.id AND r.ended_at IS NOT NULL
           AND (r.id=$8 OR (r.publication_receipt_id=$9 AND r.parent_run_id=$8)))`,
      [workItemId, childId, dispatchId, JSON.stringify(prior), receipt.repository.id,
        receipt.repository.owner, receipt.repository.name, receipt.runId, receiptId],
    );
    if (!linked.rowCount) return false;
    await client.query("UPDATE runs SET work_item_id=$2 WHERE id=$1", [childId, workItemId]);
    return true;
  }

  async closeEndedWorkItems(limit: number = 100): Promise<number> {
    const rows = await this.pool.query<{
      id: string;
      run_id: string | null;
      run_status: string | null;
      run_ended_at: Date | string | null;
      run_result: { reason?: unknown } | null;
      run_error_summary: string | null;
      work_item_state: JiraWorkItemState;
    }>(
      `SELECT w.id, w.run_id, w.state AS work_item_state,
              r.status AS run_status, r.ended_at AS run_ended_at,
              r.result AS run_result, r.error_summary AS run_error_summary
       FROM work_items w
       LEFT JOIN runs r ON r.id = w.run_id
       WHERE w.active = true AND w.run_id IS NOT NULL
         AND (
           r.id IS NULL
           OR r.ended_at IS NOT NULL
         )
       ORDER BY w.updated_at ASC LIMIT $1`,
      [Math.max(1, Math.min(limit, 500))],
    );
    let closed = 0;
    for (const row of rows.rows) {
      const receipt = row.run_id
        ? await this.pool.query<{
            id: string;
            pr_number: string | number;
            pr_url: string;
            branch: string;
            head_sha: string;
            candidate_hash: string;
            base_ref: string;
            base_sha: string;
            verified_at: Date | string;
          }>(
            `SELECT id, pr_number, pr_url, branch, head_sha, candidate_hash,
                    base_ref, base_sha, verified_at
             FROM publication_receipts WHERE run_id = $1
             ORDER BY verified_at DESC LIMIT 1`,
            [row.run_id],
          )
        : { rows: [] };
      const receiptRow = receipt.rows[0];
      const publicationRef: WorkItemPublicationRef | null = receiptRow
        ? {
            receiptId: receiptRow.id,
            prNumber: Number(receiptRow.pr_number),
            prUrl: receiptRow.pr_url,
            branch: receiptRow.branch,
            headSha: receiptRow.head_sha,
            candidateHash: receiptRow.candidate_hash,
            baseRef: receiptRow.base_ref,
            baseSha: receiptRow.base_sha,
            verifiedAt: iso(receiptRow.verified_at),
          }
        : null;
      let state: JiraWorkItemState;
      if (row.run_id === null || row.run_status === null) {
        state = "failed";
      } else if (
        row.run_ended_at !== null &&
        (row.run_status === "completed" ||
          row.run_status === "failed" ||
          row.run_status === "cancelled" ||
          row.run_status === "checkpointed")
      ) {
        state = row.run_status;
      } else {
        continue;
      }
      const reasonRaw = row.run_result?.reason;
      const reason =
        typeof reasonRaw === "string"
          ? reasonRaw.slice(0, 128)
          : row.run_error_summary !== null
            ? row.run_error_summary.slice(0, 128)
            : null;
      const updated = await this.pool.query(
        `UPDATE work_items SET
           state = $2,
           active = false,
           objective = NULL,
           closed_at = COALESCE(closed_at, now()),
           run_status = $3,
           run_reason = $4,
           publication_ref = COALESCE($5::jsonb, publication_ref),
           last_error_code = CASE WHEN $2 = 'failed' AND last_error_code IS NULL THEN 'run_failed' ELSE last_error_code END,
           updated_at = now()
         WHERE id = $1 AND active = true AND run_id = $6`,
        [
          row.id,
          state,
          row.run_id === null ? "missing" : row.run_status,
          reason,
          publicationRef === null ? null : JSON.stringify(publicationRef),
          row.run_id,
        ],
      );
      closed += updated.rowCount ?? 0;
    }
    return closed;
  }

  async closeEndedWorkItemsForIssue(
    siteKey: string,
    issueId: string,
  ): Promise<WorkItemRecord | null> {
    const active = await this.findActiveWorkItemByIssue(siteKey, issueId);
    if (active === null) return null;
    if (active.runId !== null) {
      const run = await this.pool.query<{
        status: string;
        ended_at: Date | string | null;
        result: { reason?: unknown } | null;
        error_summary: string | null;
      }>(
        "SELECT status, ended_at, result, error_summary FROM runs WHERE id = $1",
        [active.runId],
      );
      const row = run.rows[0];
      if (row === undefined || row.ended_at !== null) {
        await this.closeEndedWorkItems(100);
        return null;
      }
    }
    return active;
  }
}
