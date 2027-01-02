import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  APPROVAL_DECISION_STATES,
  BOOTSTRAP_STATES,
  FACTORY_PHASE_STATES,
  FACTORY_STATES,
  FACTORY_VERIFICATION_STATES,
  FACTORY_FINISH_STATES,
  FACTORY_PUBLICATION_STATES,
  FACTORY_POLICY_VERSION,
  START_MODES,
  SupervisionPolicySchema,
  type BootstrapState,
  type FactoryApprovalRecord,
  type FactoryFinishState,
  type FactoryGateState,
  type FactoryPhaseState,
  type FactoryState,
  type FactoryVerificationException,
  type FactoryVerificationState,
  type StartMode,
  type SupervisionPolicy,
  type RunOrchestrationSnapshot,
} from "@agent-actions-console/protocol";
import type { Queryable } from "../runs/repository.js";

export interface OrchestrationRecord {
  runId: string;
  startMode: StartMode;
  supervisionPolicy: SupervisionPolicy;
  policyVersion: number;
  bootstrapState: BootstrapState;
  bootstrapStartCommandId: string | null;
  bootstrapPromptCommandId: string | null;
  objectiveHash: string | null;
  bootstrapError: string | null;
  factoryState: FactoryState;
  factoryStateReason: string | null;
  gates: FactoryGateState;
  verificationFailures: string[];
  createdAt: string;
  updatedAt: string;
}

export interface OrchestrationPatch {
  bootstrapState?: BootstrapState;
  bootstrapStartCommandId?: string | null;
  bootstrapPromptCommandId?: string | null;
  objectiveHash?: string | null;
  bootstrapError?: string | null;
  factoryState?: FactoryState;
  factoryStateReason?: string | null;
  gates?: Partial<FactoryGateState>;
  verificationFailures?: string[];
}

interface OrchestrationRow {
  run_id: string;
  start_mode: StartMode;
  supervision_policy: SupervisionPolicy;
  policy_version: number;
  bootstrap_state: BootstrapState;
  bootstrap_start_command_id: string | null;
  bootstrap_prompt_command_id: string | null;
  objective_hash: string | null;
  bootstrap_error: string | null;
  factory_state: FactoryState;
  factory_state_reason: string | null;
  bootstrap_gate: FactoryGateState["bootstrap"];
  design_approval_state: FactoryGateState["designApproval"];
  plan_approval_state: FactoryGateState["planApproval"];
  execution_state: FactoryPhaseState;
  review_state: FactoryPhaseState;
  verification_state: FactoryVerificationState;
  finish_decision_state: FactoryFinishState;
  finish_option: FactoryGateState["finishOption"];
  publication_state: FactoryGateState["publication"];
  verification_failures: unknown;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ApprovalRow {
  id: string;
  run_id: string;
  kind: FactoryApprovalRecord["kind"];
  outcome: FactoryApprovalRecord["outcome"];
  approved: boolean;
  selected_choice: string | null;
  structured_approval_id: string | null;
  dialog_request_id: string | null;
  tool_call_id: string | null;
  summary: string;
  artifact_path: string | null;
  candidate_revision: string | null;
  actor_type: FactoryApprovalRecord["actorType"];
  actor_id: string | null;
  actor_login: string | null;
  actor_role: FactoryApprovalRecord["actorRole"];
  timed_out: boolean;
  recorded_at: Date | string;
  publication_request_id?: string | null;
  candidate_hash?: string | null;
  approval_consumed_at?: Date | string | null;
}

interface ExceptionRow {
  id: string;
  run_id: string;
  reason: string;
  actor_type: FactoryVerificationException["actorType"];
  actor_id: string | null;
  actor_login: string | null;
  actor_role: FactoryVerificationException["actorRole"];
  candidate_revision: string | null;
  created_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapOrchestrationRow(row: OrchestrationRow): OrchestrationRecord {
  const failures = Array.isArray(row.verification_failures)
    ? row.verification_failures.filter((item): item is string => typeof item === "string")
    : [];
  return {
    runId: row.run_id,
    startMode: START_MODES.includes(row.start_mode) ? row.start_mode : "manual",
    supervisionPolicy: SupervisionPolicySchema.parse(row.supervision_policy),
    policyVersion: row.policy_version,
    bootstrapState: BOOTSTRAP_STATES.includes(row.bootstrap_state)
      ? row.bootstrap_state
      : "not_required",
    bootstrapStartCommandId: row.bootstrap_start_command_id,
    bootstrapPromptCommandId: row.bootstrap_prompt_command_id,
    objectiveHash: row.objective_hash,
    bootstrapError: row.bootstrap_error,
    factoryState: FACTORY_STATES.includes(row.factory_state)
      ? row.factory_state
      : "not_applicable",
    factoryStateReason: row.factory_state_reason,
    gates: {
      bootstrap: row.bootstrap_gate,
      designApproval: APPROVAL_DECISION_STATES.includes(row.design_approval_state)
        ? row.design_approval_state
        : "none",
      planApproval: APPROVAL_DECISION_STATES.includes(row.plan_approval_state)
        ? row.plan_approval_state
        : "none",
      execution: FACTORY_PHASE_STATES.includes(row.execution_state)
        ? row.execution_state
        : "none",
      review: FACTORY_PHASE_STATES.includes(row.review_state) ? row.review_state : "none",
      verification: FACTORY_VERIFICATION_STATES.includes(row.verification_state)
        ? row.verification_state
        : "none",
      finish: FACTORY_FINISH_STATES.includes(row.finish_decision_state)
        ? row.finish_decision_state
        : "none",
      finishOption: row.finish_option,
      publication: FACTORY_PUBLICATION_STATES.includes(row.publication_state)
        ? row.publication_state
        : "not_required",
    },
    verificationFailures: failures,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapApprovalRow(row: ApprovalRow): FactoryApprovalRecord {
  return {
    id: row.id,
    runId: row.run_id,
    kind: row.kind,
    outcome: row.outcome,
    approved: row.approved,
    selectedChoice: row.selected_choice,
    structuredApprovalId: row.structured_approval_id,
    dialogRequestId: row.dialog_request_id,
    toolCallId: row.tool_call_id,
    summary: row.summary,
    artifactPath: row.artifact_path,
    candidateRevision: row.candidate_revision,
    actorType: row.actor_type,
    actorId: row.actor_id,
    actorLogin: row.actor_login,
    actorRole: row.actor_role,
    timedOut: row.timed_out,
    recordedAt: iso(row.recorded_at),
    publicationRequestId: row.publication_request_id ?? null,
    candidateHash: row.candidate_hash ?? null,
    approvalConsumedAt: row.approval_consumed_at ? iso(row.approval_consumed_at) : null,
  };
}

function mapExceptionRow(row: ExceptionRow): FactoryVerificationException {
  return {
    id: row.id,
    runId: row.run_id,
    reason: row.reason,
    actorType: row.actor_type,
    actorId: row.actor_id,
    actorLogin: row.actor_login,
    actorRole: row.actor_role,
    candidateRevision: row.candidate_revision,
    createdAt: iso(row.created_at),
  };
}

export interface EnsureOrchestrationInput {
  startMode?: StartMode;
  supervisionPolicy?: SupervisionPolicy;
  bootstrapState?: BootstrapState;
}

export interface ApprovalUpsertInput {
  runId: string;
  kind: FactoryApprovalRecord["kind"];
  outcome: FactoryApprovalRecord["outcome"];
  approved: boolean;
  selectedChoice: string | null;
  structuredApprovalId?: string | null;
  dialogRequestId?: string | null;
  toolCallId?: string | null;
  summary?: string;
  artifactPath?: string | null;
  candidateRevision?: string | null;
  actorType?: FactoryApprovalRecord["actorType"];
  actorId?: string | null;
  actorLogin?: string | null;
  actorRole?: FactoryApprovalRecord["actorRole"];
  timedOut?: boolean;
  recordedAt?: string;
  publicationRequestId?: string | null;
  candidateHash?: string | null;
  approvalConsumedAt?: string | null;
}

export interface VerificationExceptionInput {
  runId: string;
  reason: string;
  actorType?: FactoryVerificationException["actorType"];
  actorId?: string | null;
  actorLogin?: string | null;
  actorRole?: FactoryVerificationException["actorRole"];
  candidateRevision?: string | null;
}

export class OrchestrationRepository {
  constructor(private readonly pool: Pool) {}

  async ensure(
    runId: string,
    input: EnsureOrchestrationInput = {},
    queryable: Queryable = this.pool,
  ): Promise<OrchestrationRecord> {
    const startMode = input.startMode ?? "manual";
    const supervisionPolicy = input.supervisionPolicy ?? "legacy";
    const bootstrapState =
      input.bootstrapState ?? (startMode === "automatic" ? "pending" : "not_required");
    const bootstrapGate =
      bootstrapState === "failed"
        ? "failed"
        : bootstrapState === "prompt_accepted"
          ? "satisfied"
          : bootstrapState === "skipped_resume"
            ? "skipped_resume"
            : startMode === "automatic"
              ? "pending"
              : "not_required";
    const factoryState: FactoryState =
      supervisionPolicy === "legacy"
        ? "not_applicable"
        : bootstrapState === "failed"
          ? "failed"
          : startMode === "automatic" &&
              bootstrapState !== "prompt_accepted" &&
              bootstrapState !== "skipped_resume"
            ? "bootstrapping"
            : "active";
    const factoryStateReason: string | null =
      supervisionPolicy === "legacy"
        ? null
        : bootstrapState === "failed"
          ? "bootstrap_failed"
          : factoryState === "bootstrapping"
            ? `bootstrap_${bootstrapState}`
            : null;
    await queryable.query(
      `INSERT INTO run_orchestration
         (run_id, start_mode, supervision_policy, policy_version, bootstrap_state,
          bootstrap_gate, factory_state, factory_state_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (run_id) DO NOTHING`,
      [
        runId,
        startMode,
        supervisionPolicy,
        FACTORY_POLICY_VERSION,
        bootstrapState,
        bootstrapGate,
        factoryState,
        factoryStateReason,
      ],
    );
    const existing = await this.findByRunId(runId, queryable);
    if (!existing) throw new Error("Orchestration row insert returned no row");
    return existing;
  }

  async findByRunId(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<OrchestrationRecord | null> {
    const result = await queryable.query<OrchestrationRow>(
      "SELECT * FROM run_orchestration WHERE run_id = $1",
      [runId],
    );
    const row = result.rows[0];
    return row ? mapOrchestrationRow(row) : null;
  }

  async update(
    runId: string,
    patch: OrchestrationPatch,
    queryable: Queryable = this.pool,
  ): Promise<OrchestrationRecord> {
    const current = await this.ensure(runId, {}, queryable);
    const gates = { ...current.gates, ...(patch.gates ?? {}) };
    const result = await queryable.query<OrchestrationRow>(
      `UPDATE run_orchestration SET
         bootstrap_state = $2,
         bootstrap_start_command_id = $3,
         bootstrap_prompt_command_id = $4,
         objective_hash = $5,
         bootstrap_error = $6,
         factory_state = $7,
         factory_state_reason = $8,
         bootstrap_gate = $9,
         design_approval_state = $10,
         plan_approval_state = $11,
         execution_state = $12,
         review_state = $13,
         verification_state = $14,
         finish_decision_state = $15,
         finish_option = $16,
         publication_state = $17,
         verification_failures = $18,
         updated_at = now()
       WHERE run_id = $1
       RETURNING *`,
      [
        runId,
        patch.bootstrapState ?? current.bootstrapState,
        patch.bootstrapStartCommandId !== undefined
          ? patch.bootstrapStartCommandId
          : current.bootstrapStartCommandId,
        patch.bootstrapPromptCommandId !== undefined
          ? patch.bootstrapPromptCommandId
          : current.bootstrapPromptCommandId,
        patch.objectiveHash !== undefined ? patch.objectiveHash : current.objectiveHash,
        patch.bootstrapError !== undefined ? patch.bootstrapError : current.bootstrapError,
        patch.factoryState ?? current.factoryState,
        patch.factoryStateReason !== undefined
          ? patch.factoryStateReason
          : current.factoryStateReason,
        gates.bootstrap,
        gates.designApproval,
        gates.planApproval,
        gates.execution,
        gates.review,
        gates.verification,
        gates.finish,
        gates.finishOption,
        gates.publication,
        JSON.stringify(patch.verificationFailures ?? current.verificationFailures),
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Orchestration update returned no row");
    return mapOrchestrationRow(row);
  }

  async findMatchingApproval(
    input: Pick<ApprovalUpsertInput, "runId" | "structuredApprovalId" | "dialogRequestId">,
    queryable: Queryable = this.pool,
  ): Promise<FactoryApprovalRecord | null> {
    const match = await queryable.query<ApprovalRow>(
      `SELECT * FROM run_approval_records
       WHERE run_id = $1 AND (
         ($2::text IS NOT NULL AND structured_approval_id = $2) OR
         ($3::text IS NOT NULL AND dialog_request_id = $3)
       )
       ORDER BY created_at DESC LIMIT 1`,
      [input.runId, input.structuredApprovalId ?? null, input.dialogRequestId ?? null],
    );
    const row = match.rows[0];
    return row ? mapApprovalRow(row) : null;
  }

  async upsertApproval(
    input: ApprovalUpsertInput,
    queryable: Queryable = this.pool,
  ): Promise<FactoryApprovalRecord> {
    const existing = await this.findMatchingApproval(input, queryable);
    if (existing) {
      const incomingSystem = input.actorType === "system";
      const preserveExistingActor =
        incomingSystem && existing.actorLogin !== null && existing.actorLogin.length > 0;
      const actorType = preserveExistingActor
        ? existing.actorType
        : (input.actorType ?? existing.actorType);
      const actorId = preserveExistingActor
        ? existing.actorId
        : (input.actorId ?? existing.actorId);
      const actorLogin = preserveExistingActor
        ? existing.actorLogin
        : (input.actorLogin ?? existing.actorLogin);
      const actorRole = preserveExistingActor
        ? existing.actorRole
        : (input.actorRole ?? existing.actorRole);
      const result = await queryable.query<ApprovalRow>(
        `UPDATE run_approval_records SET
           kind = $2,
           outcome = $3,
           approved = $4,
           selected_choice = $5,
           structured_approval_id = COALESCE($6, structured_approval_id),
           dialog_request_id = COALESCE($7, dialog_request_id),
           tool_call_id = COALESCE($8, tool_call_id),
           summary = CASE WHEN $9 = '' THEN summary ELSE $9 END,
           artifact_path = COALESCE($10, artifact_path),
           candidate_revision = COALESCE($11, candidate_revision),
           actor_type = $12,
           actor_id = $13,
           actor_login = $14,
           actor_role = $15,
           timed_out = $16,
           recorded_at = COALESCE($17::timestamptz, recorded_at),
           publication_request_id = COALESCE($18, publication_request_id),
           candidate_hash = COALESCE($19, candidate_hash),
           approval_consumed_at = COALESCE($20::timestamptz, approval_consumed_at),
           updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          existing.id,
          input.kind,
          input.outcome,
          input.approved,
          input.selectedChoice,
          input.structuredApprovalId ?? null,
          input.dialogRequestId ?? null,
          input.toolCallId ?? null,
          input.summary ?? "",
          input.artifactPath ?? null,
          input.candidateRevision ?? null,
          actorType,
          actorId,
          actorLogin,
          actorRole,
          input.timedOut === true,
          input.recordedAt ?? null,
          input.publicationRequestId ?? null,
          input.candidateHash ?? null,
          input.approvalConsumedAt ?? null,
        ],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Approval update returned no row");
      return mapApprovalRow(row);
    }
    const result = await queryable.query<ApprovalRow>(
      `INSERT INTO run_approval_records
         (id, run_id, kind, outcome, approved, selected_choice, structured_approval_id,
          dialog_request_id, tool_call_id, summary, artifact_path, candidate_revision,
          actor_type, actor_id, actor_login, actor_role, timed_out, recorded_at,
          publication_request_id, candidate_hash, approval_consumed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,COALESCE($18::timestamptz, now()),$19,$20,$21::timestamptz)
       RETURNING *`,
      [
        randomUUID(),
        input.runId,
        input.kind,
        input.outcome,
        input.approved,
        input.selectedChoice,
        input.structuredApprovalId ?? null,
        input.dialogRequestId ?? null,
        input.toolCallId ?? null,
        input.summary ?? "",
        input.artifactPath ?? null,
        input.candidateRevision ?? null,
        input.actorType ?? null,
        input.actorId ?? null,
        input.actorLogin ?? null,
        input.actorRole ?? null,
        input.timedOut === true,
        input.recordedAt ?? null,
        input.publicationRequestId ?? null,
        input.candidateHash ?? null,
        input.approvalConsumedAt ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Approval insert returned no row");
    return mapApprovalRow(row);
  }

  /** The latest finish, including negative outcomes, independent of the bounded UI history. */
  async findLatestFinishApproval(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<FactoryApprovalRecord | null> {
    const result = await queryable.query<ApprovalRow>(
      `SELECT * FROM run_approval_records WHERE run_id = $1 AND kind = 'finish'
       ORDER BY recorded_at DESC, created_at DESC, id DESC LIMIT 1`,
      [runId],
    );
    const row = result.rows[0];
    return row ? mapApprovalRow(row) : null;
  }

  async listApprovals(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<FactoryApprovalRecord[]> {
    const result = await queryable.query<ApprovalRow>(
      `SELECT * FROM run_approval_records WHERE run_id = $1
       ORDER BY recorded_at ASC, created_at ASC LIMIT 50`,
      [runId],
    );
    return result.rows.map(mapApprovalRow);
  }

  async createVerificationException(
    input: VerificationExceptionInput,
    queryable: Queryable = this.pool,
  ): Promise<FactoryVerificationException | null> {
    // A cancellation or finalization can race the browser's confirmation.
    const result = await queryable.query<ExceptionRow>(
      `INSERT INTO run_verification_exceptions
         (id, run_id, reason, actor_type, actor_id, actor_login, actor_role, candidate_revision)
       SELECT $1, id, $3, $4, $5, $6, $7, $8 FROM runs
       WHERE id = $2 AND ended_at IS NULL AND result IS NULL AND cancel_requested_at IS NULL
         AND status NOT IN ('completed', 'cancelled', 'failed', 'checkpointed')
       FOR UPDATE
       RETURNING *`,
      [
        randomUUID(),
        input.runId,
        input.reason,
        input.actorType ?? null,
        input.actorId ?? null,
        input.actorLogin ?? null,
        input.actorRole ?? null,
        input.candidateRevision ?? null,
      ],
    );
    const row = result.rows[0];
    return row ? mapExceptionRow(row) : null;
  }

  async findLatestVerificationException(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<FactoryVerificationException | null> {
    const result = await queryable.query<ExceptionRow>(
      `SELECT * FROM run_verification_exceptions WHERE run_id = $1
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [runId],
    );
    const row = result.rows[0];
    return row ? mapExceptionRow(row) : null;
  }

  async snapshot(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<RunOrchestrationSnapshot | null> {
    const record = await this.findByRunId(runId, queryable);
    if (!record) return null;
    const approvals = await this.listApprovals(runId, queryable);
    const verificationException = await this.findLatestVerificationException(runId, queryable);
    return {
      schemaVersion: 1,
      startMode: record.startMode,
      supervisionPolicy: record.supervisionPolicy,
      policyVersion: record.policyVersion,
      bootstrapState: record.bootstrapState,
      bootstrapStartCommandId: record.bootstrapStartCommandId,
      bootstrapPromptCommandId: record.bootstrapPromptCommandId,
      objectiveHash: record.objectiveHash,
      bootstrapError: record.bootstrapError,
      factoryState: record.factoryState,
      factoryStateReason: record.factoryStateReason,
      gates: record.gates,
      verificationFailures: record.verificationFailures,
      approvals,
      verificationException,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  async listAutomaticRunIds(limit: number = 50, queryable: Queryable = this.pool): Promise<string[]> {
    const result = await queryable.query<{ run_id: string }>(
      `SELECT o.run_id
       FROM run_orchestration o
       JOIN runs r ON r.id = o.run_id
       WHERE o.start_mode = 'automatic'
         AND o.bootstrap_state NOT IN ('prompt_accepted','failed','skipped_resume')
         AND r.ended_at IS NULL
       ORDER BY o.updated_at ASC
       LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => row.run_id);
  }

  async queryableTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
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
}
