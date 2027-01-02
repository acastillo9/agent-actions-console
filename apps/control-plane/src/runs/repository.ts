import type { Pool, PoolClient } from "pg";
import {
  normalizePublicationBaseRef,
  PUBLICATION_LIMITS,
  type BootstrapState,
  type ControlRunStatus,
  type FactoryState,
  type FactoryVerificationState,
  type FinishOptionId,
  type RunFinalizedPayload,
  type RunOrchestrationSnapshot,
  type RunPullRequestRef,
  type PublicationSnapshot,
  type PrFeedbackSnapshot,
  type RunSourceRef,
  type StartMode,
  type SupervisionPolicy,
  type JiraSyncCategory,
  type JiraSyncRunSnapshot,
  type JiraSyncOperationKind,
  type JiraOutboxState,
  type ThinkingLevel,
} from "@agent-actions-console/protocol";

export type Queryable = Pool | PoolClient;

export interface RunOrchestrationBase {
  startMode: StartMode;
  supervisionPolicy: SupervisionPolicy;
  bootstrapState: BootstrapState;
  bootstrapError: string | null;
  factoryState: FactoryState;
  factoryStateReason: string | null;
  verificationState: FactoryVerificationState;
  finishOption: FinishOptionId | null;
}

export interface RunRecord {
  id: string;
  repositoryOwner: string;
  repositoryName: string;
  repositoryId: number;
  workflowRepository?: { owner: string; name: string; id: number };
  githubRunId: number | null;
  githubRunAttempt: number | null;
  ref: string;
  sha: string;
  target: string | null;
  objective: string | null;
  model: string | null;
  thinkingLevel: ThinkingLevel | null;
  executionMode: string | null;
  status: ControlRunStatus;
  statusBeforeDisconnect: ControlRunStatus | null;
  runnerConnectionId: string | null;
  runnerConnectedAt: string | null;
  runnerLastSeenAt: string | null;
  runnerDisconnectedAt: string | null;
  latestSequence: number;
  piSessionId: string | null;
  piSessionFile: string | null;
  branch: string | null;
  pullRequest: RunPullRequestRef | null;
  errorSummary: string | null;
  result: RunFinalizedPayload | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
  dispatchRequestId: string | null;
  dispatchState: string | null;
  dispatchError: string | null;
  dispatchedAt: string | null;
  createdBy: string | null;
  workflowRef: string | null;
  workflowSha: string | null;
  checkoutBindingHash: string | null;
  resumeFromRunId: string | null;
  resumeFromCheckpointId: string | null;
  resumeAnswer: string | null;
  resumeAnswerDeliveredAt: string | null;
  cancelRequestedAt: string | null;
  workItemId: string | null;
  source: RunSourceRef | null;
  orchestration: RunOrchestrationBase | null;
  jiraSync: JiraSyncRunSnapshot | null;
}

export interface RunSummary {
  id: string;
  runId: string;
  repository: { owner: string; name: string; id: number };
  githubRunId: number | null;
  githubRunAttempt: number | null;
  ref: string;
  sha: string;
  status: ControlRunStatus;
  model: string | null;
  thinkingLevel?: ThinkingLevel | null;
  executionMode: string | null;
  runnerConnected: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  piSessionId: string | null;
  branch: string | null;
  pullRequest: RunPullRequestRef | null;
  dispatchState?: string | null;
  dispatchError?: string | null;
  resumeFromRunId?: string | null;
  createdBy?: string | null;
  startMode?: StartMode;
  supervisionPolicy?: SupervisionPolicy;
  bootstrapState?: BootstrapState;
  bootstrapError?: string | null;
  factoryState?: FactoryState;
  factoryStateReason?: string | null;
  verificationState?: FactoryVerificationState;
  finishOption?: FinishOptionId | null;
  source?: RunSourceRef;
  jiraSync?: JiraSyncRunSnapshot;
  prFeedback?: PrFeedbackSnapshot;
}

export interface RunDetail extends RunSummary {
  workflowRepository: { owner: string; name: string; id: number };
  target: string | null;
  objective: string | null;
  piSessionFile: string | null;
  errorSummary: string | null;
  result: RunFinalizedPayload | null;
  latestSequence: number;
  ref: string;
  sha: string;
  workflowRef?: string | null;
  workflowSha?: string | null;
  resumeFromCheckpointId?: string | null;
  resumeAnswerDeliveredAt?: string | null;
  cancelRequestedAt?: string | null;
  orchestration?: RunOrchestrationSnapshot | null;
  publication?: PublicationSnapshot | null;
}

export interface CreateRunInput {
  id: string;
  repository: { owner: string; name: string; id: number };
  workflowRepository?: { owner: string; name: string; id: number };
  githubRunId?: number | null;
  githubRunAttempt?: number | null;
  ref: string;
  sha: string;
  target?: string;
  objective?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel | null;
  executionMode?: string;
  status?: ControlRunStatus;
  dispatchRequestId?: string;
  dispatchState?: string;
  dispatchedAt?: string;
  createdBy?: string;
  workflowRef?: string;
  workflowSha?: string;
  checkoutBindingHash?: string;
  resumeFromRunId?: string;
  resumeFromCheckpointId?: string;
  resumeAnswer?: string;
  workItemId?: string;
}

interface RunRow {
  id: string;
  repository_owner: string;
  repository_name: string;
  repository_id: string | number;
  workflow_repository_owner?: string | null;
  workflow_repository_name?: string | null;
  workflow_repository_id?: string | number | null;
  github_run_id: string | number | null;
  github_run_attempt: number | null;
  ref: string;
  sha: string;
  target: string | null;
  objective: string | null;
  model: string | null;
  thinking_level?: ThinkingLevel | null;
  execution_mode: string | null;
  status: ControlRunStatus;
  status_before_disconnect: ControlRunStatus | null;
  runner_connection_id: string | null;
  runner_connected_at: Date | string | null;
  runner_last_seen_at: Date | string | null;
  runner_disconnected_at: Date | string | null;
  latest_sequence: number;
  pi_session_id: string | null;
  pi_session_file: string | null;
  branch: string | null;
  pull_request: RunPullRequestRef | null;
  error_summary: string | null;
  result: RunFinalizedPayload | null;
  started_at: Date | string | null;
  ended_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  dispatch_request_id: string | null;
  dispatch_state: string | null;
  dispatch_error: string | null;
  dispatched_at: Date | string | null;
  created_by: string | null;
  workflow_ref: string | null;
  workflow_sha: string | null;
  checkout_binding_hash?: string | null;
  resume_from_run_id: string | null;
  resume_from_checkpoint_id: string | null;
  resume_answer: string | null;
  resume_answer_delivered_at: Date | string | null;
  cancel_requested_at: Date | string | null;
  work_item_id?: string | null;
  jira_work_item_id?: string | null;
  source_state?: string | null;
  source_site_key?: string | null;
  source_site_url?: string | null;
  source_issue_id?: string | null;
  source_issue_key?: string | null;
  source_project_key?: string | null;
  jira_issue_revision?: string | null;
  jira_publication_ref?: {
    receiptId?: unknown;
    prNumber?: unknown;
    prUrl?: unknown;
    branch?: unknown;
    headSha?: unknown;
    candidateHash?: unknown;
    verifiedAt?: unknown;
  } | null;
  jira_sync_desired_state?: JiraSyncCategory | null;
  jira_sync_desired_version?: string | number | null;
  jira_sync_applied_state?: JiraSyncCategory | null;
  jira_sync_applied_version?: string | number | null;
  jira_sync_last_transition_id?: string | null;
  jira_sync_last_transition_name?: string | null;
  jira_sync_last_transition_at?: Date | string | null;
  jira_sync_last_comment_id?: string | null;
  jira_sync_last_comment_at?: Date | string | null;
  jira_sync_operation_id?: string | null;
  jira_sync_operation_state?: JiraOutboxState | null;
  jira_sync_operation_kind?: JiraSyncOperationKind | null;
  jira_sync_operation_attempts?: number | null;
  jira_sync_next_attempt_at?: Date | string | null;
  jira_sync_last_error_category?: string | null;
  jira_sync_last_error_code?: string | null;
  jira_sync_dead_letter_count?: number | string | null;
  orch_start_mode?: StartMode | null;
  orch_supervision_policy?: SupervisionPolicy | null;
  orch_bootstrap_state?: BootstrapState | null;
  orch_bootstrap_error?: string | null;
  orch_factory_state?: FactoryState | null;
  orch_factory_state_reason?: string | null;
  orch_verification_state?: FactoryVerificationState | null;
  orch_finish_option?: FinishOptionId | null;
}

// Do not detoast or transfer latest_workflow_projection for listings, polling,
// heartbeats or command authorization. Only projection readers need its body.
const runFields = [
  "id", "repository_owner", "repository_name", "repository_id", "workflow_repository_owner",
  "workflow_repository_name", "workflow_repository_id", "github_run_id", "github_run_attempt",
  "ref", "sha", "target", "objective", "model", "thinking_level", "execution_mode", "status",
  "status_before_disconnect", "runner_connection_id", "runner_connected_at", "runner_last_seen_at",
  "runner_disconnected_at", "latest_sequence", "pi_session_id", "pi_session_file", "branch",
  "pull_request", "error_summary", "result", "started_at", "ended_at", "created_at", "updated_at",
  "dispatch_request_id", "dispatch_state", "dispatch_error", "dispatched_at", "created_by",
  "workflow_ref", "workflow_sha", "checkout_binding_hash", "resume_from_run_id",
  "resume_from_checkpoint_id", "resume_answer", "resume_answer_delivered_at", "cancel_requested_at",
  "work_item_id",
] satisfies (keyof RunRow)[];
const runColumns = runFields.join(", ");
const joinedRunColumns = runFields.map((field) => `r.${field}`).join(", ");

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapJiraSync(row: RunRow): JiraSyncRunSnapshot | null {
  if (
    row.jira_work_item_id === undefined ||
    row.jira_work_item_id === null ||
    row.source_site_key === undefined ||
    row.source_site_key === null ||
    row.source_site_url === undefined ||
    row.source_site_url === null ||
    row.source_issue_id === undefined ||
    row.source_issue_id === null ||
    row.source_issue_key === undefined ||
    row.source_issue_key === null ||
    row.source_project_key === undefined ||
    row.source_project_key === null ||
    row.source_state === undefined ||
    row.source_state === null ||
    row.jira_sync_desired_state === undefined ||
    row.jira_sync_desired_state === null ||
    row.jira_sync_desired_version === undefined ||
    row.jira_sync_desired_version === null
  ) {
    return null;
  }
  const pubRef = row.jira_publication_ref;
  const verifiedPublication =
    pubRef !== null &&
    pubRef !== undefined &&
    typeof pubRef.receiptId === "string" &&
    typeof pubRef.prUrl === "string" &&
    pubRef.prUrl.startsWith("https://") &&
    typeof pubRef.branch === "string" &&
    typeof pubRef.headSha === "string" &&
    typeof pubRef.candidateHash === "string" &&
    typeof pubRef.verifiedAt === "string" &&
    typeof pubRef.prNumber === "number"
      ? {
          receiptId: pubRef.receiptId,
          prNumber: pubRef.prNumber,
          prUrl: pubRef.prUrl,
          branch: pubRef.branch,
          headSha: pubRef.headSha,
          candidateHash: pubRef.candidateHash,
          verifiedAt: pubRef.verifiedAt,
        }
      : null;
  const lastTransitionAt = row.jira_sync_last_transition_at ?? null;
  const lastCommentAt = row.jira_sync_last_comment_at ?? null;
  return {
    workItemId: row.jira_work_item_id,
    siteKey: row.source_site_key,
    siteUrl: row.source_site_url,
    issueId: row.source_issue_id,
    issueKey: row.source_issue_key,
    projectKey: row.source_project_key,
    issueUrl: `${row.source_site_url.replace(/\/$/, "")}/browse/${encodeURIComponent(row.source_issue_key)}`,
    workItemState: row.source_state as RunSourceRef["state"],
    issueRevision: row.jira_issue_revision ?? "",
    desiredState: row.jira_sync_desired_state,
    desiredVersion: Number(row.jira_sync_desired_version),
    appliedState: row.jira_sync_applied_state ?? null,
    appliedVersion:
      row.jira_sync_applied_version === null || row.jira_sync_applied_version === undefined
        ? null
        : Number(row.jira_sync_applied_version),
    operation:
      row.jira_sync_operation_id !== undefined &&
      row.jira_sync_operation_id !== null &&
      row.jira_sync_operation_state !== undefined &&
      row.jira_sync_operation_state !== null
        ? {
            id: row.jira_sync_operation_id,
            kind: row.jira_sync_operation_kind ?? "state_sync",
            state: row.jira_sync_operation_state,
            attempts: row.jira_sync_operation_attempts ?? 0,
            nextAttemptAt: iso(row.jira_sync_next_attempt_at ?? new Date(0)) ?? new Date(0).toISOString(),
            lastErrorCategory: row.jira_sync_last_error_category ?? null,
            lastErrorCode: row.jira_sync_last_error_code ?? null,
          }
        : null,
    deadLetterCount: Number(row.jira_sync_dead_letter_count ?? 0),
    lastTransition:
      lastTransitionAt === null
        ? null
        : {
            id: row.jira_sync_last_transition_id ?? null,
            statusName: row.jira_sync_last_transition_name ?? null,
            at: iso(lastTransitionAt) ?? new Date(0).toISOString(),
          },
    lastComment:
      lastCommentAt === null
        ? null
        : {
            id: row.jira_sync_last_comment_id ?? null,
            at: iso(lastCommentAt) ?? new Date(0).toISOString(),
          },
    lastErrorCategory: row.jira_sync_last_error_category ?? null,
    lastErrorCode: row.jira_sync_last_error_code ?? null,
    verifiedPublication,
  };
}

function mapRunRow(row: RunRow): RunRecord {
  return {
    id: row.id,
    repositoryOwner: row.repository_owner,
    repositoryName: row.repository_name,
    repositoryId: Number(row.repository_id),
    workflowRepository: {
      owner: row.workflow_repository_owner ?? row.repository_owner,
      name: row.workflow_repository_name ?? row.repository_name,
      id: Number(row.workflow_repository_id ?? row.repository_id),
    },
    githubRunId: row.github_run_id === null ? null : Number(row.github_run_id),
    githubRunAttempt: row.github_run_attempt,
    ref: row.ref,
    sha: row.sha,
    target: row.target,
    objective: row.objective,
    model: row.model,
    thinkingLevel: row.thinking_level ?? null,
    executionMode: row.execution_mode,
    status: row.status,
    statusBeforeDisconnect: row.status_before_disconnect,
    runnerConnectionId: row.runner_connection_id,
    runnerConnectedAt: iso(row.runner_connected_at),
    runnerLastSeenAt: iso(row.runner_last_seen_at),
    runnerDisconnectedAt: iso(row.runner_disconnected_at),
    latestSequence: row.latest_sequence,
    piSessionId: row.pi_session_id,
    piSessionFile: row.pi_session_file,
    branch: row.branch,
    pullRequest: row.pull_request,
    errorSummary: row.error_summary,
    result: row.result,
    startedAt: iso(row.started_at),
    endedAt: iso(row.ended_at),
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: iso(row.updated_at) ?? new Date(0).toISOString(),
    dispatchRequestId: row.dispatch_request_id,
    dispatchState: row.dispatch_state,
    dispatchError: row.dispatch_error,
    dispatchedAt: iso(row.dispatched_at),
    createdBy: row.created_by,
    workflowRef: row.workflow_ref,
    workflowSha: row.workflow_sha,
    checkoutBindingHash: row.checkout_binding_hash ?? null,
    resumeFromRunId: row.resume_from_run_id,
    resumeFromCheckpointId: row.resume_from_checkpoint_id,
    resumeAnswer: row.resume_answer,
    resumeAnswerDeliveredAt: iso(row.resume_answer_delivered_at),
    cancelRequestedAt: iso(row.cancel_requested_at),
    workItemId: row.work_item_id ?? null,
    source:
      row.jira_work_item_id !== undefined &&
      row.jira_work_item_id !== null &&
      row.source_site_key !== undefined &&
      row.source_site_key !== null &&
      row.source_site_url !== undefined &&
      row.source_site_url !== null &&
      row.source_issue_id !== undefined &&
      row.source_issue_id !== null &&
      row.source_issue_key !== undefined &&
      row.source_issue_key !== null &&
      row.source_project_key !== undefined &&
      row.source_project_key !== null &&
      row.source_state !== undefined &&
      row.source_state !== null
        ? {
            type: "jira",
            workItemId: row.jira_work_item_id,
            state: row.source_state as RunSourceRef["state"],
            siteKey: row.source_site_key,
            siteUrl: row.source_site_url,
            issueId: row.source_issue_id,
            issueKey: row.source_issue_key,
            projectKey: row.source_project_key,
            issueUrl: `${row.source_site_url.replace(/\/$/, "")}/browse/${encodeURIComponent(row.source_issue_key)}`,
          }
        : null,
    orchestration:
      row.orch_start_mode !== undefined && row.orch_start_mode !== null
        ? {
            startMode: row.orch_start_mode,
            supervisionPolicy: row.orch_supervision_policy ?? "legacy",
            bootstrapState: row.orch_bootstrap_state ?? "not_required",
            bootstrapError: row.orch_bootstrap_error ?? null,
            factoryState: row.orch_factory_state ?? "not_applicable",
            factoryStateReason: row.orch_factory_state_reason ?? null,
            verificationState: row.orch_verification_state ?? "none",
            finishOption: row.orch_finish_option ?? null,
          }
        : null,
    jiraSync: mapJiraSync(row),
  };
}

export function toRunSummary(run: RunRecord): RunSummary {
  const runnerConnected =
    run.runnerConnectionId !== null &&
    run.status !== "disconnected" &&
    run.status !== "queued" &&
    run.status !== "completed" &&
    run.status !== "failed" &&
    run.status !== "cancelled" &&
    run.status !== "checkpointed";
  return {
    id: run.id,
    runId: run.id,
    repository: { owner: run.repositoryOwner, name: run.repositoryName, id: run.repositoryId },
    githubRunId: run.githubRunId,
    githubRunAttempt: run.githubRunAttempt,
    ref: run.ref,
    sha: run.sha,
    status: run.status,
    model: run.model,
    ...(run.thinkingLevel !== null ? { thinkingLevel: run.thinkingLevel } : {}),
    executionMode: run.executionMode,
    runnerConnected,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    piSessionId: run.piSessionId,
    branch: run.branch,
    pullRequest: run.pullRequest,
    dispatchState: run.dispatchState,
    dispatchError: run.dispatchError,
    resumeFromRunId: run.resumeFromRunId,
    createdBy: run.createdBy,
    ...(run.source !== null ? { source: run.source } : {}),
    ...(run.jiraSync !== null ? { jiraSync: run.jiraSync } : {}),
    ...(run.orchestration !== null
      ? {
          startMode: run.orchestration.startMode,
          supervisionPolicy: run.orchestration.supervisionPolicy,
          bootstrapState: run.orchestration.bootstrapState,
          bootstrapError: run.orchestration.bootstrapError,
          factoryState: run.orchestration.factoryState,
          factoryStateReason: run.orchestration.factoryStateReason,
          verificationState: run.orchestration.verificationState,
          finishOption: run.orchestration.finishOption,
        }
      : {}),
  };
}

export function toRunDetail(run: RunRecord): RunDetail {
  return {
    ...toRunSummary(run),
    workflowRepository: run.workflowRepository ?? {
      owner: run.repositoryOwner,
      name: run.repositoryName,
      id: run.repositoryId,
    },
    target: run.target,
    objective: run.objective,
    piSessionFile: run.piSessionFile,
    errorSummary: run.errorSummary,
    result: run.result,
    latestSequence: run.latestSequence,
    ref: run.ref,
    sha: run.sha,
    workflowRef: run.workflowRef,
    workflowSha: run.workflowSha,
    resumeFromCheckpointId: run.resumeFromCheckpointId,
    resumeAnswerDeliveredAt: run.resumeAnswerDeliveredAt,
    cancelRequestedAt: run.cancelRequestedAt,
  };
}

export interface RunListFilter {
  repositories?: Array<{ owner: string; name: string }>;
  jiraIssueId?: string;
  jiraIssueKey?: string;
  jiraSiteKey?: string;
}

export class RunsRepository {
  constructor(private readonly pool: Pool) {}

  async findById(id: string, queryable: Queryable = this.pool): Promise<RunRecord | null> {
    const result = await queryable.query<RunRow>(
      `SELECT ${joinedRunColumns},
              w.id AS jira_work_item_id,
              w.state AS source_state,
              w.site_key AS source_site_key,
              w.site_url AS source_site_url,
              w.issue_id AS source_issue_id,
              w.issue_key AS source_issue_key,
              w.project_key AS source_project_key,
              w.issue_revision AS jira_issue_revision,
              w.publication_ref AS jira_publication_ref,
              s.desired_state AS jira_sync_desired_state,
              s.desired_version AS jira_sync_desired_version,
              s.applied_state AS jira_sync_applied_state,
              s.applied_version AS jira_sync_applied_version,
              s.last_transition_id AS jira_sync_last_transition_id,
              s.last_transition_name AS jira_sync_last_transition_name,
              s.last_transition_at AS jira_sync_last_transition_at,
              s.last_comment_id AS jira_sync_last_comment_id,
              s.last_comment_at AS jira_sync_last_comment_at,
              lo.id AS jira_sync_operation_id,
              lo.state AS jira_sync_operation_state,
              lo.operation_kind AS jira_sync_operation_kind,
              lo.attempts AS jira_sync_operation_attempts,
              lo.next_attempt_at AS jira_sync_next_attempt_at,
              lo.last_error_category AS jira_sync_last_error_category,
              lo.last_error_code AS jira_sync_last_error_code,
              dl.dead_letter_count AS jira_sync_dead_letter_count,
              o.start_mode AS orch_start_mode,
              o.supervision_policy AS orch_supervision_policy,
              o.bootstrap_state AS orch_bootstrap_state,
              o.bootstrap_error AS orch_bootstrap_error,
              o.factory_state AS orch_factory_state,
              o.factory_state_reason AS orch_factory_state_reason,
              o.verification_state AS orch_verification_state,
              o.finish_option AS orch_finish_option
       FROM runs r
       LEFT JOIN run_orchestration o ON o.run_id = r.id
       LEFT JOIN work_items w ON w.id = r.work_item_id
       LEFT JOIN jira_work_item_sync_states s ON s.work_item_id = w.id
       LEFT JOIN LATERAL (
         SELECT id, state, operation_kind, attempts, next_attempt_at,
                last_error_category, last_error_code
         FROM jira_outbox_operations o
         WHERE o.work_item_id = w.id
         ORDER BY o.seq DESC LIMIT 1
       ) lo ON true
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS dead_letter_count
         FROM jira_outbox_operations o
         WHERE o.work_item_id = w.id AND o.state = 'dead_letter'
       ) dl ON true
       WHERE r.id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row ? mapRunRow(row) : null;
  }

  /** The original branch is pinned in each resume dispatch so a second checkpoint
   * remains publishable even after retention removes its earliest ancestor. */
  async publicationBaseRef(run: RunRecord, db: Queryable = this.pool): Promise<string | null> {
    if (run.resumeFromCheckpointId === null && run.resumeFromRunId === null) {
      const ref = normalizePublicationBaseRef(run.ref);
      return ref && ref.length <= PUBLICATION_LIMITS.maxBaseRefChars ? ref : null;
    }
    if (run.ref !== run.sha || run.dispatchRequestId === null) return null;
    const result = await db.query<{ base_ref: string | null }>(
      `SELECT request->>'publicationBaseRef' AS base_ref FROM dispatch_requests
       WHERE id = $1 AND run_id = $2 AND repository_id = $3
         AND request->>'targetRef' = $4 AND request->>'checkpointId' = $5
         AND request->>'resumeFromRunId' = $6`,
      [run.dispatchRequestId, run.id, run.repositoryId, run.sha, run.resumeFromCheckpointId, run.resumeFromRunId],
    );
    const ref = result.rows[0]?.base_ref;
    return ref && ref.length <= PUBLICATION_LIMITS.maxBaseRefChars && normalizePublicationBaseRef(ref) === ref
      ? ref : null;
  }

  async findByRunKey(
    repositoryId: number,
    githubRunId: number,
    githubRunAttempt: number,
    queryable: Queryable = this.pool,
  ): Promise<RunRecord | null> {
    const result = await queryable.query<RunRow>(
      `SELECT ${joinedRunColumns},
              w.id AS jira_work_item_id,
              w.state AS source_state,
              w.site_key AS source_site_key,
              w.site_url AS source_site_url,
              w.issue_id AS source_issue_id,
              w.issue_key AS source_issue_key,
              w.project_key AS source_project_key,
              w.issue_revision AS jira_issue_revision,
              w.publication_ref AS jira_publication_ref,
              s.desired_state AS jira_sync_desired_state,
              s.desired_version AS jira_sync_desired_version,
              s.applied_state AS jira_sync_applied_state,
              s.applied_version AS jira_sync_applied_version,
              s.last_transition_id AS jira_sync_last_transition_id,
              s.last_transition_name AS jira_sync_last_transition_name,
              s.last_transition_at AS jira_sync_last_transition_at,
              s.last_comment_id AS jira_sync_last_comment_id,
              s.last_comment_at AS jira_sync_last_comment_at,
              lo.id AS jira_sync_operation_id,
              lo.state AS jira_sync_operation_state,
              lo.operation_kind AS jira_sync_operation_kind,
              lo.attempts AS jira_sync_operation_attempts,
              lo.next_attempt_at AS jira_sync_next_attempt_at,
              lo.last_error_category AS jira_sync_last_error_category,
              lo.last_error_code AS jira_sync_last_error_code,
              dl.dead_letter_count AS jira_sync_dead_letter_count,
              o.start_mode AS orch_start_mode,
              o.supervision_policy AS orch_supervision_policy,
              o.bootstrap_state AS orch_bootstrap_state,
              o.bootstrap_error AS orch_bootstrap_error,
              o.factory_state AS orch_factory_state,
              o.factory_state_reason AS orch_factory_state_reason,
              o.verification_state AS orch_verification_state,
              o.finish_option AS orch_finish_option
       FROM runs r
       LEFT JOIN run_orchestration o ON o.run_id = r.id
       LEFT JOIN work_items w ON w.id = r.work_item_id
       LEFT JOIN jira_work_item_sync_states s ON s.work_item_id = w.id
       LEFT JOIN LATERAL (
         SELECT id, state, operation_kind, attempts, next_attempt_at,
                last_error_category, last_error_code
         FROM jira_outbox_operations o
         WHERE o.work_item_id = w.id
         ORDER BY o.seq DESC LIMIT 1
       ) lo ON true
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS dead_letter_count
         FROM jira_outbox_operations o
         WHERE o.work_item_id = w.id AND o.state = 'dead_letter'
       ) dl ON true
       WHERE r.workflow_repository_id = $1 AND r.github_run_id = $2 AND r.github_run_attempt = $3`,
      [repositoryId, githubRunId, githubRunAttempt],
    );
    const row = result.rows[0];
    return row ? mapRunRow(row) : null;
  }

  async create(input: CreateRunInput, queryable: Queryable = this.pool): Promise<RunRecord> {
    const result = await queryable.query<RunRow>(
      `INSERT INTO runs (
         id, repository_owner, repository_name, repository_id,
         workflow_repository_owner, workflow_repository_name, workflow_repository_id,
         github_run_id, github_run_attempt, ref, sha, target, objective,
         model, thinking_level, execution_mode, status, dispatch_request_id, dispatch_state,
         dispatched_at, created_by, workflow_ref, workflow_sha,
         checkout_binding_hash,
         resume_from_run_id, resume_from_checkpoint_id, resume_answer, work_item_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
       RETURNING ${runColumns}`,
      [
        input.id,
        input.repository.owner,
        input.repository.name,
        input.repository.id,
        (input.workflowRepository ?? input.repository).owner,
        (input.workflowRepository ?? input.repository).name,
        (input.workflowRepository ?? input.repository).id,
        input.githubRunId ?? null,
        input.githubRunAttempt ?? null,
        input.ref,
        input.sha,
        input.target ?? null,
        input.objective ?? null,
        input.model ?? null,
        input.thinkingLevel ?? null,
        input.executionMode ?? null,
        input.status ?? "runner_connecting",
        input.dispatchRequestId ?? null,
        input.dispatchState ?? null,
        input.dispatchedAt ?? null,
        input.createdBy ?? null,
        input.workflowRef ?? null,
        input.workflowSha ?? null,
        input.checkoutBindingHash ?? null,
        input.resumeFromRunId ?? null,
        input.resumeFromCheckpointId ?? null,
        input.resumeAnswer ?? null,
        input.workItemId ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Run insert returned no row");
    return mapRunRow(row);
  }

  async bindWorkflowAttempt(
    runId: string,
    identity: {
      githubRunId: number;
      githubRunAttempt: number;
      workflowRef: string;
      workflowSha: string;
      workflowRepository: { owner: string; name: string; id: number };
    },
    queryable: Queryable = this.pool,
  ): Promise<RunRecord | null> {
    const result = await queryable.query<RunRow>(
      `UPDATE runs SET
         github_run_id = COALESCE(github_run_id, $2),
         github_run_attempt = COALESCE(github_run_attempt, $3),
         workflow_ref = $4,
         workflow_sha = $5,
         workflow_repository_owner = $6,
         workflow_repository_name = $7,
         workflow_repository_id = $8,
         updated_at = now()
       WHERE id = $1
         AND workflow_repository_id = $8
         AND ended_at IS NULL AND result IS NULL AND cancel_requested_at IS NULL
         AND (github_run_id IS NULL OR github_run_id = $2)
         AND (github_run_attempt IS NULL OR github_run_attempt = $3)
       RETURNING ${runColumns}`,
      [
        runId,
        identity.githubRunId,
        identity.githubRunAttempt,
        identity.workflowRef,
        identity.workflowSha,
        identity.workflowRepository.owner,
        identity.workflowRepository.name,
        identity.workflowRepository.id,
      ],
    );
    const row = result.rows[0];
    return row ? mapRunRow(row) : null;
  }

  async bindDispatchedIdentity(
    runId: string,
    identity: {
      githubRunId: number;
      githubRunAttempt: number;
      ref: string;
      sha: string;
      workflowRef?: string;
      workflowSha?: string;
      workflowRepository: { owner: string; name: string; id: number };
    },
    queryable: Queryable = this.pool,
  ): Promise<RunRecord | null> {
    const result = await queryable.query<RunRow>(
      `UPDATE runs SET
         github_run_id = COALESCE(github_run_id, $2),
         github_run_attempt = COALESCE(github_run_attempt, $3),
         ref = $4,
         sha = $5,
         workflow_ref = COALESCE($6, workflow_ref),
         workflow_sha = COALESCE($7, workflow_sha),
         workflow_repository_owner = $8,
         workflow_repository_name = $9,
         workflow_repository_id = $10,
         updated_at = now()
       WHERE id = $1
         AND workflow_repository_id = $10
       RETURNING ${runColumns}`,
      [
        runId,
        identity.githubRunId,
        identity.githubRunAttempt,
        identity.ref,
        identity.sha,
        identity.workflowRef ?? null,
        identity.workflowSha ?? null,
        identity.workflowRepository.owner,
        identity.workflowRepository.name,
        identity.workflowRepository.id,
      ],
    );
    const row = result.rows[0];
    return row ? mapRunRow(row) : null;
  }

  async updateDispatchState(
    runId: string,
    state: string,
    error: string | null,
    queryable: Queryable = this.pool,
  ): Promise<RunRecord | null> {
    const result = await queryable.query<RunRow>(
      `UPDATE runs SET dispatch_state = $2, dispatch_error = $3, updated_at = now()
       WHERE id = $1 RETURNING ${runColumns}`,
      [runId, state, error],
    );
    const row = result.rows[0];
    return row ? mapRunRow(row) : null;
  }

  async markCancelRequested(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<RunRecord | null> {
    const result = await queryable.query<RunRow>(
      `UPDATE runs SET cancel_requested_at = COALESCE(cancel_requested_at, now()), updated_at = now()
       WHERE id = $1 RETURNING ${runColumns}`,
      [runId],
    );
    const row = result.rows[0];
    return row ? mapRunRow(row) : null;
  }

  async markResumeAnswerDelivered(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<void> {
    await queryable.query(
      `UPDATE runs SET resume_answer_delivered_at = COALESCE(resume_answer_delivered_at, now()),
         updated_at = now()
       WHERE id = $1`,
      [runId],
    );
  }

  async countActiveByRepository(
    repositoryId: number,
    queryable: Queryable = this.pool,
  ): Promise<number> {
    const result = await queryable.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM runs
       WHERE repository_id = $1
         AND ended_at IS NULL
         AND status NOT IN ('completed','failed','cancelled','checkpointed')`,
      [repositoryId],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async listPendingDispatchesOlderThan(
    olderThanIso: string,
    limit: number = 100,
    queryable: Queryable = this.pool,
  ): Promise<RunRecord[]> {
    const result = await queryable.query<RunRow>(
      `SELECT ${runColumns} FROM runs
       WHERE status = 'queued'
         AND ended_at IS NULL
         -- A checkout grant binds the Actions attempt before the child has
         -- connected. Checkout or initial registration can still fail.
         AND (github_run_id IS NULL OR (parent_run_id IS NOT NULL AND runner_connected_at IS NULL))
         AND runner_connection_id IS NULL
         AND dispatch_state IN ('pending','dispatched')
         AND COALESCE(dispatched_at, created_at) < $1
       ORDER BY created_at ASC
       LIMIT $2`,
      [olderThanIso, limit],
    );
    return result.rows.map(mapRunRow);
  }

  async listDisconnectedRuns(
    limit: number = 100,
    queryable: Queryable = this.pool,
  ): Promise<RunRecord[]> {
    const result = await queryable.query<RunRow>(
      `SELECT ${runColumns} FROM runs
       WHERE status = 'disconnected'
         AND ended_at IS NULL
         AND runner_connection_id IS NULL
       ORDER BY COALESCE(runner_disconnected_at, updated_at) ASC
       LIMIT $1`,
      [limit],
    );
    return result.rows.map(mapRunRow);
  }

  async markRunnerConnected(
    runId: string,
    connectionId: string,
    queryable: Queryable = this.pool,
  ): Promise<RunRecord | null> {
    const result = await queryable.query<RunRow>(
      `UPDATE runs SET
         status = CASE
           WHEN status = 'disconnected' THEN COALESCE(status_before_disconnect, 'runner_connecting')
           WHEN status = 'queued' THEN 'runner_connecting'
           ELSE status
         END,
         status_before_disconnect = NULL,
         runner_connection_id = $2,
         runner_connected_at = now(),
         runner_last_seen_at = now(),
         runner_disconnected_at = NULL,
         updated_at = now()
       WHERE id = $1 AND ended_at IS NULL AND result IS NULL
       RETURNING ${runColumns}`,
      [runId, connectionId],
    );
    const row = result.rows[0];
    return row ? mapRunRow(row) : null;
  }

  async touchRunner(
    runId: string,
    connectionId: string,
    queryable: Queryable = this.pool,
  ): Promise<void> {
    await queryable.query(
      `UPDATE runs SET runner_last_seen_at = now()
       WHERE id = $1 AND runner_connection_id = $2`,
      [runId, connectionId],
    );
  }

  async markRunnerDisconnected(
    runId: string,
    connectionId: string,
    queryable: Queryable = this.pool,
  ): Promise<RunRecord | null> {
    const result = await queryable.query<RunRow>(
      `UPDATE runs SET
         runner_connection_id = NULL,
         runner_disconnected_at = now(),
         updated_at = now(),
         status_before_disconnect = CASE
           WHEN ended_at IS NOT NULL THEN NULL
           WHEN status = 'disconnected' THEN status_before_disconnect
           ELSE status
         END,
         status = CASE
           WHEN ended_at IS NOT NULL THEN status
           ELSE 'disconnected'
         END
       WHERE id = $1 AND runner_connection_id = $2
       RETURNING ${runColumns}`,
      [runId, connectionId],
    );
    const row = result.rows[0];
    return row ? mapRunRow(row) : null;
  }

  async listSummaries(limit: number, filter: RunListFilter = {}): Promise<RunSummary[]> {
    const repos = filter.repositories;
    const projection = `${joinedRunColumns},
              w.id AS jira_work_item_id,
              w.state AS source_state,
              w.site_key AS source_site_key,
              w.site_url AS source_site_url,
              w.issue_id AS source_issue_id,
              w.issue_key AS source_issue_key,
              w.project_key AS source_project_key,
              w.issue_revision AS jira_issue_revision,
              w.publication_ref AS jira_publication_ref,
              s.desired_state AS jira_sync_desired_state,
              s.desired_version AS jira_sync_desired_version,
              s.applied_state AS jira_sync_applied_state,
              s.applied_version AS jira_sync_applied_version,
              s.last_transition_id AS jira_sync_last_transition_id,
              s.last_transition_name AS jira_sync_last_transition_name,
              s.last_transition_at AS jira_sync_last_transition_at,
              s.last_comment_id AS jira_sync_last_comment_id,
              s.last_comment_at AS jira_sync_last_comment_at,
              lo.id AS jira_sync_operation_id,
              lo.state AS jira_sync_operation_state,
              lo.operation_kind AS jira_sync_operation_kind,
              lo.attempts AS jira_sync_operation_attempts,
              lo.next_attempt_at AS jira_sync_next_attempt_at,
              lo.last_error_category AS jira_sync_last_error_category,
              lo.last_error_code AS jira_sync_last_error_code,
              dl.dead_letter_count AS jira_sync_dead_letter_count,
              o.start_mode AS orch_start_mode,
              o.supervision_policy AS orch_supervision_policy,
              o.bootstrap_state AS orch_bootstrap_state,
              o.bootstrap_error AS orch_bootstrap_error,
              o.factory_state AS orch_factory_state,
              o.factory_state_reason AS orch_factory_state_reason,
              o.verification_state AS orch_verification_state,
              o.finish_option AS orch_finish_option`;
    if (repos !== undefined && repos.length === 0) return [];
    const params: unknown[] = [limit];
    const clauses: string[] = [];
    if (repos !== undefined) {
      const repoClauses: string[] = [];
      for (const repo of repos) {
        const ownerParam = params.push(repo.owner.toLowerCase());
        const nameParam = params.push(repo.name.toLowerCase());
        repoClauses.push(
          `(lower(r.repository_owner) = $${ownerParam} AND lower(r.repository_name) = $${nameParam})`,
        );
      }
      clauses.push(`(${repoClauses.join(" OR ")})`);
    }
    if (filter.jiraIssueId !== undefined) {
      const param = params.push(filter.jiraIssueId);
      clauses.push(`w.issue_id = $${param}`);
    }
    if (filter.jiraIssueKey !== undefined) {
      const param = params.push(filter.jiraIssueKey.toUpperCase());
      clauses.push(`upper(w.issue_key) = $${param}`);
    }
    if (filter.jiraSiteKey !== undefined) {
      const param = params.push(filter.jiraSiteKey);
      clauses.push(`w.site_key = $${param}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const result = await this.pool.query<RunRow>(
      `SELECT ${projection} FROM runs r
       LEFT JOIN run_orchestration o ON o.run_id = r.id
       LEFT JOIN work_items w ON w.id = r.work_item_id
       LEFT JOIN jira_work_item_sync_states s ON s.work_item_id = w.id
       LEFT JOIN LATERAL (
         SELECT id, state, operation_kind, attempts, next_attempt_at,
                last_error_category, last_error_code
         FROM jira_outbox_operations o
         WHERE o.work_item_id = w.id
         ORDER BY o.seq DESC LIMIT 1
       ) lo ON true
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS dead_letter_count
         FROM jira_outbox_operations o
         WHERE o.work_item_id = w.id AND o.state = 'dead_letter'
       ) dl ON true
       ${where}
       ORDER BY r.created_at DESC, r.id DESC LIMIT $1`,
      params,
    );
    return result.rows.map((row) => toRunSummary(mapRunRow(row)));
  }
}
