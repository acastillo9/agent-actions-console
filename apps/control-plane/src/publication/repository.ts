import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  ACTIVE_PUBLICATION_STATES,
  PublicationApprovalBindingSchema,
  PublicationCandidateSchema,
  PublicationFailureSchema,
  PublicationIssueSchema,
  PublicationSnapshotSchema,
  PublicationStateSchema,
  PublicationExternalRefSchema,
  type FactoryApprovalRecord,
  type PublicationApprovalBinding,
  type PublicationCandidate,
  type PublicationExternalRef,
  type PublicationFailure,
  type PublicationIssue,
  type PublicationSnapshot,
  type PublicationState,
  type VerifiedPublicationReceipt,
} from "@agent-actions-console/protocol";
import type { Queryable } from "../runs/repository.js";

export interface PublicationRepositoryIdentity {
  owner: string;
  name: string;
  id: number;
}

export interface PublicationRequestRecord {
  id: string;
  runId: string;
  repository: PublicationRepositoryIdentity;
  toolCallId: string | null;
  candidate: PublicationCandidate | null;
  candidateHash: string | null;
  baseRef: string | null;
  baseSha: string | null;
  branch: string | null;
  headSha: string | null;
  idempotencyKey: string;
  publishable: boolean;
  issues: PublicationIssue[];
  protectedPaths: string[];
  state: PublicationState;
  failure: PublicationFailure | null;
  approvalRecordId: string | null;
  approvalActorType: PublicationApprovalBinding["actorType"];
  approvalActorId: string | null;
  approvalActorLogin: string | null;
  approvalActorRole: PublicationApprovalBinding["actorRole"];
  approvalSelectedChoice: string | null;
  approvedAt: string | null;
  approvalConsumedAt: string | null;
  externalRef: PublicationExternalRef | null;
  prNumber: number | null;
  prUrl: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  publisherAttempts: number;
  createdAt: string;
  updatedAt: string;
}

export interface PublicationClaim {
  record: PublicationRequestRecord;
  mode: "publish" | "read_only" | "inactive";
}

export interface PublicationArtifactRecord {
  publicationRequestId: string;
  name: "candidate.bundle";
  bytes: number;
  sha256: string;
  storageKey: string;
  createdAt: string;
}

export interface PublicationReceiptRecord extends VerifiedPublicationReceipt {
  revision: number;
  previousReceiptId: string | null;
  createdAt: string;
}

interface PublicationRow {
  id: string;
  run_id: string;
  repository_owner: string;
  repository_name: string;
  repository_id: string | number;
  tool_call_id: string | null;
  candidate: unknown;
  candidate_hash: string | null;
  base_ref: string | null;
  base_sha: string | null;
  branch: string | null;
  head_sha: string | null;
  idempotency_key: string;
  publishable: boolean;
  issues: unknown;
  protected_paths: unknown;
  status: PublicationState;
  failure_code: string | null;
  failure_message: string | null;
  failure_retryable: boolean;
  approval_record_id: string | null;
  approval_actor_type: string | null;
  approval_actor_id: string | null;
  approval_actor_login: string | null;
  approval_actor_role: string | null;
  approval_selected_choice: string | null;
  approved_at: Date | string | null;
  approval_consumed_at: Date | string | null;
  external_ref: unknown;
  pr_number: string | number | null;
  pr_url: string | null;
  lease_owner: string | null;
  lease_expires_at: Date | string | null;
  publisher_attempts: number;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ArtifactRow {
  publication_request_id: string;
  name: "candidate.bundle";
  bytes: string | number;
  sha256: string;
  storage_key: string;
  created_at: Date | string;
}

interface ReceiptRow {
  revision: number;
  previous_receipt_id: string | null;
  id: string;
  publication_request_id: string;
  run_id: string;
  repository_owner: string;
  repository_name: string;
  repository_id: string | number;
  base_ref: string;
  base_sha: string;
  branch: string;
  head_sha: string;
  candidate_hash: string;
  idempotency_key: string;
  pr_number: string | number;
  pr_url: string;
  pr_state: "open";
  verification_source: "github_api";
  verified_at: Date | string;
  created_at: Date | string;
}

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function parseCandidate(value: unknown): PublicationCandidate | null {
  if (value === null || value === undefined) return null;
  const parsed = PublicationCandidateSchema.safeParse(value);
  return parsed.success ? (parsed.data as PublicationCandidate) : null;
}

function mapRow(row: PublicationRow): PublicationRequestRecord {
  const issuesRaw = Array.isArray(row.issues) ? row.issues : [];
  const issues: PublicationIssue[] = [];
  for (const item of issuesRaw) {
    const parsed = PublicationIssueSchema.safeParse(item);
    if (parsed.success) issues.push(parsed.data as PublicationIssue);
  }
  const failure =
    row.failure_code !== null && row.failure_message !== null
      ? PublicationFailureSchema.safeParse({
          code: row.failure_code,
          message: row.failure_message,
          retryable: row.failure_retryable,
        })
      : null;
  const stateParsed = PublicationStateSchema.safeParse(row.status);
  const externalParsed =
    row.external_ref === null || row.external_ref === undefined
      ? null
      : PublicationExternalRefSchema.safeParse(row.external_ref);
  return {
    id: row.id,
    runId: row.run_id,
    repository: {
      owner: row.repository_owner,
      name: row.repository_name,
      id: Number(row.repository_id),
    },
    toolCallId: row.tool_call_id,
    candidate: parseCandidate(row.candidate),
    candidateHash: row.candidate_hash,
    baseRef: row.base_ref,
    baseSha: row.base_sha,
    branch: row.branch,
    headSha: row.head_sha,
    idempotencyKey: row.idempotency_key,
    publishable: row.publishable === true,
    issues,
    protectedPaths: Array.isArray(row.protected_paths)
      ? row.protected_paths.filter((value): value is string => typeof value === "string")
      : [],
    state: stateParsed.success ? stateParsed.data : "failed",
    failure: failure?.success ? failure.data : null,
    approvalRecordId: row.approval_record_id,
    approvalActorType: row.approval_actor_type as PublicationApprovalBinding["actorType"],
    approvalActorId: row.approval_actor_id,
    approvalActorLogin: row.approval_actor_login,
    approvalActorRole: row.approval_actor_role as PublicationApprovalBinding["actorRole"],
    approvalSelectedChoice: row.approval_selected_choice,
    approvedAt: iso(row.approved_at),
    approvalConsumedAt: iso(row.approval_consumed_at),
    externalRef: externalParsed?.success ? externalParsed.data : null,
    prNumber: row.pr_number === null || row.pr_number === undefined ? null : Number(row.pr_number),
    prUrl: row.pr_url,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: iso(row.lease_expires_at),
    publisherAttempts: row.publisher_attempts,
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: iso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

function mapArtifactRow(row: ArtifactRow): PublicationArtifactRecord {
  return {
    publicationRequestId: row.publication_request_id,
    name: row.name,
    bytes: Number(row.bytes),
    sha256: row.sha256,
    storageKey: row.storage_key,
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
  };
}

function mapReceiptRow(row: ReceiptRow): PublicationReceiptRecord {
  return {
    receiptId: row.id,
    revision: row.revision,
    previousReceiptId: row.previous_receipt_id,
    requestId: row.publication_request_id,
    runId: row.run_id,
    repository: {
      owner: row.repository_owner,
      name: row.repository_name,
      id: Number(row.repository_id),
    },
    baseRef: row.base_ref,
    baseSha: row.base_sha,
    branch: row.branch,
    headSha: row.head_sha,
    candidateHash: row.candidate_hash,
    idempotencyKey: row.idempotency_key,
    prNumber: Number(row.pr_number),
    prUrl: row.pr_url,
    prState: row.pr_state,
    verificationSource: row.verification_source,
    verifiedAt: iso(row.verified_at) ?? new Date(0).toISOString(),
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
  };
}

export function publicationApprovalBinding(
  record: PublicationRequestRecord,
): PublicationApprovalBinding | null {
  if (
    record.approvedAt === null ||
    record.candidateHash === null ||
    record.baseRef === null ||
    record.baseSha === null ||
    record.branch === null ||
    record.headSha === null
  ) {
    return null;
  }
  const parsed = PublicationApprovalBindingSchema.safeParse({
    requestId: record.id,
    candidateHash: record.candidateHash,
    repository: record.repository,
    baseRef: record.baseRef,
    baseSha: record.baseSha,
    branch: record.branch,
    headSha: record.headSha,
    approvalRecordId: record.approvalRecordId,
    actorType: record.approvalActorType,
    actorId: record.approvalActorId,
    actorLogin: record.approvalActorLogin,
    actorRole: record.approvalActorRole,
    approvedAt: record.approvedAt,
    consumedAt: record.approvalConsumedAt,
  });
  return parsed.success ? (parsed.data as PublicationApprovalBinding) : null;
}

export function verifiedReceiptFromRecord(receipt: PublicationReceiptRecord): VerifiedPublicationReceipt {
  return {
    receiptId: receipt.receiptId,
    ...(receipt.previousReceiptId !== null
      ? { revision: receipt.revision, previousReceiptId: receipt.previousReceiptId }
      : {}),
    requestId: receipt.requestId,
    runId: receipt.runId,
    repository: receipt.repository,
    baseRef: receipt.baseRef,
    baseSha: receipt.baseSha,
    branch: receipt.branch,
    headSha: receipt.headSha,
    candidateHash: receipt.candidateHash,
    idempotencyKey: receipt.idempotencyKey,
    prNumber: receipt.prNumber,
    prUrl: receipt.prUrl,
    prState: receipt.prState,
    verificationSource: receipt.verificationSource,
    verifiedAt: receipt.verifiedAt,
  };
}

export function toPublicationSnapshot(
  record: PublicationRequestRecord,
  artifact: PublicationArtifactRecord | null,
  receipt: PublicationReceiptRecord | null,
): PublicationSnapshot {
  const snapshot = {
    requestId: record.id,
    runId: record.runId,
    repository: record.repository,
    state: record.state,
    publishable: record.publishable,
    issues: record.issues,
    candidate: record.candidate,
    candidateHash: record.candidateHash,
    idempotencyKey: record.idempotencyKey,
    approval: publicationApprovalBinding(record),
    artifact:
      artifact === null
        ? null
        : {
            name: artifact.name,
            bytes: artifact.bytes,
            sha256: artifact.sha256,
          },
    receipt: receipt === null ? null : verifiedReceiptFromRecord(receipt),
    failure: record.failure,
    externalRef: record.externalRef,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  return PublicationSnapshotSchema.parse(snapshot) as PublicationSnapshot;
}

export interface CreatePublicationRequestInput {
  id?: string;
  runId: string;
  repository: PublicationRepositoryIdentity;
  toolCallId?: string | null;
  candidate?: PublicationCandidate | null;
  candidateHash?: string | null;
  baseRef?: string | null;
  baseSha?: string | null;
  branch?: string | null;
  headSha?: string | null;
  idempotencyKey: string;
  publishable: boolean;
  issues?: PublicationIssue[];
  protectedPaths?: string[];
  state: PublicationState;
  failure?: PublicationFailure | null;
  externalRef?: PublicationExternalRef | null;
  now?: string;
  queryable?: Queryable;
}

export interface PublicationPatch {
  candidate?: PublicationCandidate | null;
  candidateHash?: string | null;
  baseRef?: string | null;
  baseSha?: string | null;
  branch?: string | null;
  headSha?: string | null;
  publishable?: boolean;
  issues?: PublicationIssue[];
  protectedPaths?: string[];
  state?: PublicationState;
  failure?: PublicationFailure | null;
  approvalRecordId?: string | null;
  approvalActorType?: PublicationApprovalBinding["actorType"];
  approvalActorId?: string | null;
  approvalActorLogin?: string | null;
  approvalActorRole?: PublicationApprovalBinding["actorRole"];
  approvalSelectedChoice?: string | null;
  approvedAt?: string | null;
  approvalConsumedAt?: string | null;
  externalRef?: PublicationExternalRef | null;
  prNumber?: number | null;
  prUrl?: string | null;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  publisherAttempts?: number;
}

export class PublicationRepository {
  constructor(private readonly pool: Pool) {}

  async create(
    input: CreatePublicationRequestInput,
    queryable: Queryable = this.pool,
  ): Promise<PublicationRequestRecord> {
    const id = input.id ?? randomUUID();
    const result = await queryable.query<PublicationRow>(
      `INSERT INTO publication_requests
         (id, run_id, repository_owner, repository_name, repository_id, tool_call_id,
          candidate, candidate_hash, base_ref, base_sha, branch, head_sha,
          idempotency_key, publishable, issues, protected_paths, status,
          failure_code, failure_message, failure_retryable, external_ref,
          created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,
         COALESCE($22::timestamptz, now()), COALESCE($22::timestamptz, now()))
       RETURNING *`,
      [
        id,
        input.runId,
        input.repository.owner,
        input.repository.name,
        input.repository.id,
        input.toolCallId ?? null,
        input.candidate === undefined || input.candidate === null
          ? null
          : JSON.stringify(input.candidate),
        input.candidateHash ?? null,
        input.baseRef ?? null,
        input.baseSha ?? null,
        input.branch ?? null,
        input.headSha ?? null,
        input.idempotencyKey,
        input.publishable,
        JSON.stringify(input.issues ?? []),
        JSON.stringify(input.protectedPaths ?? []),
        input.state,
        input.failure?.code ?? null,
        input.failure?.message ?? null,
        input.failure?.retryable === true,
        input.externalRef === undefined || input.externalRef === null
          ? null
          : JSON.stringify(input.externalRef),
        input.now ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Publication insert returned no row");
    return mapRow(row);
  }

  async findById(
    id: string,
    queryable: Queryable = this.pool,
  ): Promise<PublicationRequestRecord | null> {
    const result = await queryable.query<PublicationRow>(
      "SELECT * FROM publication_requests WHERE id = $1",
      [id],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  // Combined transactions always acquire runs → publication_requests → approvals.
  // A stopped runner is provisionally 'completed' while it waits for an approved update.
  async lockRun(client: PoolClient, runId: string) {
    const { rows } = await client.query<{ active: boolean; stopped: boolean; offline: boolean }>(
      `SELECT ended_at IS NULL AND result IS NULL AND cancel_requested_at IS NULL
              AND status NOT IN ('failed','cancelled','checkpointed') AS active,
              status = 'completed' AS stopped,
              cancel_requested_at IS NULL AND status = 'failed' AND result->>'reason' = 'runner_unreachable' AS offline
       FROM runs WHERE id = $1 FOR UPDATE`,
      [runId],
    );
    return rows[0] ?? null;
  }

  async lockById(client: PoolClient, id: string): Promise<PublicationRequestRecord | null> {
    const result = await client.query<PublicationRow>(
      "SELECT * FROM publication_requests WHERE id = $1 FOR UPDATE",
      [id],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async findLatestByRunId(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<PublicationRequestRecord | null> {
    const result = await queryable.query<PublicationRow>(
      `SELECT * FROM publication_requests WHERE run_id = $1
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [runId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async findActiveByRunId(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<PublicationRequestRecord | null> {
    const active = [...ACTIVE_PUBLICATION_STATES];
    const result = await queryable.query<PublicationRow>(
      `SELECT * FROM publication_requests
       WHERE run_id = $1 AND status = ANY($2::text[])
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [runId, active],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async lockActiveByRunId(
    client: PoolClient,
    runId: string,
  ): Promise<PublicationRequestRecord | null> {
    const active = [...ACTIVE_PUBLICATION_STATES];
    const result = await client.query<PublicationRow>(
      `SELECT * FROM publication_requests
       WHERE run_id = $1 AND status = ANY($2::text[])
       ORDER BY created_at DESC, id DESC LIMIT 1
       FOR UPDATE`,
      [runId, active],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async listAwaitingUpload(
    limit: number = 50,
    queryable: Queryable = this.pool,
  ): Promise<PublicationRequestRecord[]> {
    const result = await queryable.query<PublicationRow>(
      `SELECT r.* FROM publication_requests r
       WHERE r.status = 'approved'
         AND NOT EXISTS (
           SELECT 1 FROM publication_artifacts a WHERE a.publication_request_id = r.id
         )
       ORDER BY r.updated_at ASC
       LIMIT $1`,
      [limit],
    );
    return result.rows.map(mapRow);
  }

  async findByIdempotency(
    repositoryId: number,
    idempotencyKey: string,
    queryable: Queryable = this.pool,
  ): Promise<PublicationRequestRecord | null> {
    const result = await queryable.query<PublicationRow>(
      `SELECT * FROM publication_requests
       WHERE repository_id = $1 AND idempotency_key = $2`,
      [repositoryId, idempotencyKey],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async update(
    id: string,
    patch: PublicationPatch,
    queryable: Queryable = this.pool,
  ): Promise<PublicationRequestRecord | null> {
    const result = await queryable.query<PublicationRow>(
      `UPDATE publication_requests SET
         candidate = COALESCE($2, candidate),
         candidate_hash = CASE WHEN $3::boolean THEN $4 ELSE candidate_hash END,
         base_ref = CASE WHEN $5::boolean THEN $6 ELSE base_ref END,
         base_sha = CASE WHEN $7::boolean THEN $8 ELSE base_sha END,
         branch = CASE WHEN $9::boolean THEN $10 ELSE branch END,
         head_sha = CASE WHEN $11::boolean THEN $12 ELSE head_sha END,
         publishable = COALESCE($13, publishable),
         issues = COALESCE($14::jsonb, issues),
         protected_paths = COALESCE($15::jsonb, protected_paths),
         status = COALESCE($16, status),
         failure_code = CASE WHEN $17::boolean THEN $18 ELSE failure_code END,
         failure_message = CASE WHEN $17::boolean THEN $19 ELSE failure_message END,
         failure_retryable = CASE WHEN $17::boolean THEN $20 ELSE failure_retryable END,
         approval_record_id = CASE WHEN $21::boolean THEN $22 ELSE approval_record_id END,
         approval_actor_type = CASE WHEN $21::boolean THEN $23 ELSE approval_actor_type END,
         approval_actor_id = CASE WHEN $21::boolean THEN $24 ELSE approval_actor_id END,
         approval_actor_login = CASE WHEN $21::boolean THEN $25 ELSE approval_actor_login END,
         approval_actor_role = CASE WHEN $21::boolean THEN $26 ELSE approval_actor_role END,
         approval_selected_choice = CASE WHEN $21::boolean THEN $27 ELSE approval_selected_choice END,
         approved_at = CASE WHEN $21::boolean THEN $28::timestamptz ELSE approved_at END,
         approval_consumed_at = CASE WHEN $29::boolean THEN $30::timestamptz ELSE approval_consumed_at END,
         external_ref = CASE WHEN $31::boolean THEN $32::jsonb ELSE external_ref END,
         lease_owner = CASE WHEN $33::boolean THEN $34 ELSE lease_owner END,
         lease_expires_at = CASE WHEN $33::boolean THEN $35::timestamptz ELSE lease_expires_at END,
         publisher_attempts = COALESCE($36, publisher_attempts),
         pr_number = CASE WHEN $37::boolean THEN $38 ELSE pr_number END,
         pr_url = CASE WHEN $37::boolean THEN $39 ELSE pr_url END,
         updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [
        id,
        patch.candidate !== undefined && patch.candidate !== null
          ? JSON.stringify(patch.candidate)
          : null,
        patch.candidateHash !== undefined,
        patch.candidateHash ?? null,
        patch.baseRef !== undefined,
        patch.baseRef ?? null,
        patch.baseSha !== undefined,
        patch.baseSha ?? null,
        patch.branch !== undefined,
        patch.branch ?? null,
        patch.headSha !== undefined,
        patch.headSha ?? null,
        patch.publishable !== undefined ? patch.publishable : null,
        patch.issues !== undefined ? JSON.stringify(patch.issues) : null,
        patch.protectedPaths !== undefined ? JSON.stringify(patch.protectedPaths) : null,
        patch.state !== undefined ? patch.state : null,
        patch.failure !== undefined,
        patch.failure?.code ?? null,
        patch.failure?.message ?? null,
        patch.failure?.retryable === true,
        patch.approvalRecordId !== undefined ||
          patch.approvalActorType !== undefined ||
          patch.approvalActorId !== undefined ||
          patch.approvalActorLogin !== undefined ||
          patch.approvalActorRole !== undefined ||
          patch.approvalSelectedChoice !== undefined ||
          patch.approvedAt !== undefined,
        patch.approvalRecordId ?? null,
        patch.approvalActorType ?? null,
        patch.approvalActorId ?? null,
        patch.approvalActorLogin ?? null,
        patch.approvalActorRole ?? null,
        patch.approvalSelectedChoice ?? null,
        patch.approvedAt ?? null,
        patch.approvalConsumedAt !== undefined,
        patch.approvalConsumedAt ?? null,
        patch.externalRef !== undefined,
        patch.externalRef === null || patch.externalRef === undefined
          ? null
          : JSON.stringify(patch.externalRef),
        patch.leaseOwner !== undefined || patch.leaseExpiresAt !== undefined,
        patch.leaseOwner ?? null,
        patch.leaseExpiresAt ?? null,
        patch.publisherAttempts !== undefined ? patch.publisherAttempts : null,
        patch.prNumber !== undefined || patch.prUrl !== undefined,
        patch.prNumber ?? null,
        patch.prUrl ?? null,
      ],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async transition(
    id: string,
    expectedStates: readonly PublicationState[],
    patch: PublicationPatch,
    queryable: Queryable = this.pool,
  ): Promise<PublicationRequestRecord | null> {
    const existing = await queryable.query<PublicationRow>(
      "SELECT * FROM publication_requests WHERE id = $1",
      [id],
    );
    const row = existing.rows[0];
    if (!row || !expectedStates.includes(row.status)) return null;
    return this.update(id, patch, queryable);
  }

  async claimNext(
    owner: string,
    options: {
      now: string;
      leaseExpiresAt: string;
      maxAttempts: number;
      inProgressIds?: string[];
      states?: readonly PublicationState[];
    },
    client: PoolClient,
  ): Promise<PublicationClaim | null> {
    const states = options.states ?? ["uploading", "publishing", "pushed", "pr_created"];
    // Only the pre-push upload stage can start a child write. A crashed inspection
    // must remain claimable even if an older worker already exceeded the cap.
    // Read lineage without locking the run: this statement locks only the request.
    const result = await client.query<PublicationRow & { mode: PublicationClaim["mode"] }>(
      `WITH due AS (
         SELECT p.id, CASE
           WHEN r.cancel_requested_at IS NOT NULL THEN 'inactive'
           WHEN r.status = 'failed' AND r.result->>'reason' = 'runner_unreachable' THEN 'read_only'
           WHEN r.ended_at IS NOT NULL OR r.result IS NOT NULL OR r.status IN ('failed','cancelled','checkpointed') THEN 'inactive'
           WHEN p.publisher_attempts >= $2 OR (r.parent_run_id IS NOT NULL AND p.status <> 'uploading') THEN 'read_only'
           ELSE 'publish' END AS mode
         FROM publication_requests p JOIN runs r ON r.id = p.run_id
         WHERE p.status = ANY($1::text[])
           AND (p.lease_expires_at IS NULL OR p.lease_expires_at <= $3::timestamptz)
           AND p.id <> ALL($4::uuid[])
         ORDER BY p.updated_at, p.created_at, p.id
         LIMIT 1 FOR UPDATE OF p SKIP LOCKED
       )
       UPDATE publication_requests p SET lease_owner = $5, lease_expires_at = $6::timestamptz,
         publisher_attempts = p.publisher_attempts + CASE WHEN due.mode = 'publish' THEN 1 ELSE 0 END,
         updated_at = now()
       FROM due WHERE p.id = due.id RETURNING p.*, due.mode`,
      [[...states], options.maxAttempts, options.now, options.inProgressIds ?? [], owner, options.leaseExpiresAt],
    );
    const row = result.rows[0];
    return row ? { record: mapRow(row), mode: row.mode } : null;
  }

  async insertArtifact(
    input: {
      publicationRequestId: string;
      name: "candidate.bundle";
      bytes: number;
      sha256: string;
      storageKey: string;
    },
    queryable: Queryable = this.pool,
  ): Promise<PublicationArtifactRecord> {
    const result = await queryable.query<ArtifactRow>(
      `INSERT INTO publication_artifacts
         (publication_request_id, name, bytes, sha256, storage_key)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING *`,
      [
        input.publicationRequestId,
        input.name,
        input.bytes,
        input.sha256,
        input.storageKey,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Publication artifact insert returned no row");
    return mapArtifactRow(row);
  }

  async findArtifact(
    publicationRequestId: string,
    name: "candidate.bundle" = "candidate.bundle",
    queryable: Queryable = this.pool,
  ): Promise<PublicationArtifactRecord | null> {
    const result = await queryable.query<ArtifactRow>(
      `SELECT * FROM publication_artifacts
       WHERE publication_request_id = $1 AND name = $2`,
      [publicationRequestId, name],
    );
    const row = result.rows[0];
    return row ? mapArtifactRow(row) : null;
  }

  async insertReceipt(
    input: {
      id?: string;
      requestId: string;
      runId: string;
      repository: PublicationRepositoryIdentity;
      baseRef: string;
      baseSha: string;
      branch: string;
      headSha: string;
      candidateHash: string;
      idempotencyKey: string;
      prNumber: number;
      prUrl: string;
      verifiedAt: string;
      previousReceiptId?: string | null;
    },
    queryable: Queryable = this.pool,
  ): Promise<PublicationReceiptRecord> {
    const result = await queryable.query<ReceiptRow>(
      `INSERT INTO publication_receipts
         (id, publication_request_id, run_id, repository_owner, repository_name, repository_id,
          base_ref, base_sha, branch, head_sha, candidate_hash, idempotency_key,
          pr_number, pr_url, pr_state, verification_source, verified_at, previous_receipt_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'open','github_api',$15::timestamptz,$16)
       RETURNING *`,
      [
        input.id ?? randomUUID(),
        input.requestId,
        input.runId,
        input.repository.owner,
        input.repository.name,
        input.repository.id,
        input.baseRef,
        input.baseSha,
        input.branch,
        input.headSha,
        input.candidateHash,
        input.idempotencyKey,
        input.prNumber,
        input.prUrl,
        input.verifiedAt,
        input.previousReceiptId ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Publication receipt insert returned no row");
    return mapReceiptRow(row);
  }

  async findReceiptByRequestId(
    requestId: string,
    queryable: Queryable = this.pool,
  ): Promise<PublicationReceiptRecord | null> {
    const result = await queryable.query<ReceiptRow>(
      "SELECT * FROM publication_receipts WHERE publication_request_id = $1",
      [requestId],
    );
    const row = result.rows[0];
    return row ? mapReceiptRow(row) : null;
  }

  async findReceiptByRunId(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<PublicationReceiptRecord | null> {
    const result = await queryable.query<ReceiptRow>(
      `SELECT * FROM publication_receipts WHERE run_id = $1
       ORDER BY revision DESC, verified_at DESC, id DESC LIMIT 1`,
      [runId],
    );
    const row = result.rows[0];
    return row ? mapReceiptRow(row) : null;
  }

  async findReceiptByRepositoryPrNumber(
    repositoryId: number,
    prNumber: number,
    queryable: Queryable = this.pool,
  ): Promise<PublicationReceiptRecord | null> {
    const result = await queryable.query<ReceiptRow>(
      `SELECT p.* FROM publication_receipts p
       JOIN github_feedback_prs f ON f.repository_id = p.repository_id AND f.pr_number = p.pr_number
         AND f.latest_receipt_id = p.id
       WHERE p.repository_id = $1 AND p.pr_number = $2
       ORDER BY p.revision DESC LIMIT 1`,
      [repositoryId, prNumber],
    );
    const row = result.rows[0];
    return row ? mapReceiptRow(row) : null;
  }

  async strandedFollowups(): Promise<string[]> {
    const { rows } = await this.pool.query<{ run_id: string }>(
      `SELECT q.run_id FROM publication_requests q JOIN runs r ON r.id=q.run_id
       WHERE r.parent_run_id IS NOT NULL AND r.ended_at IS NOT NULL
         AND q.status IN ('requested','candidate_pending','awaiting_approval','approved','uploading')
       ORDER BY q.updated_at LIMIT 50`,
    );
    return rows.map(({ run_id }) => run_id);
  }

  async feedbackInitiator(runId: string, db: Queryable = this.pool, publishing = false): Promise<string | null> {
    const { rows } = await db.query<{ feedback_actor_id: string | null }>(
      `SELECT feedback_actor_id FROM runs WHERE id = $1 AND parent_run_id IS NOT NULL
         AND cancel_requested_at IS NULL AND ended_at IS NULL AND result IS NULL
         AND status NOT IN ('failed','cancelled','checkpointed')
         AND (status <> 'completed' OR $2)`,
      [runId, publishing],
    );
    return rows[0]?.feedback_actor_id ?? null;
  }

  async lockApproval(client: PoolClient, id: string): Promise<void> {
    await client.query("SELECT id FROM run_approval_records WHERE id = $1 FOR UPDATE", [id]);
  }

  async bindApprovalRecord(
    approvalRecordId: string,
    publicationRequestId: string,
    candidateHash: string,
    queryable: Queryable = this.pool,
  ): Promise<void> {
    await queryable.query(
      `UPDATE run_approval_records SET
         publication_request_id = $2,
         candidate_hash = $3,
         updated_at = now()
       WHERE id = $1`,
      [approvalRecordId, publicationRequestId, candidateHash],
    );
  }

  async markApprovalConsumed(
    approvalRecordId: string,
    consumedAt: string,
    queryable: Queryable = this.pool,
  ): Promise<void> {
    await queryable.query(
      `UPDATE run_approval_records SET approval_consumed_at = $2::timestamptz, updated_at = now()
       WHERE id = $1`,
      [approvalRecordId, consumedAt],
    );
  }

  async snapshotForRun(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<PublicationSnapshot | null> {
    const record = await this.findLatestByRunId(runId, queryable);
    if (!record) return null;
    const artifact = await this.findArtifact(record.id, "candidate.bundle", queryable);
    const receipt = await this.findReceiptByRequestId(record.id, queryable);
    return toPublicationSnapshot(record, artifact, receipt);
  }

  async snapshotForRequest(
    requestId: string,
    queryable: Queryable = this.pool,
  ): Promise<PublicationSnapshot | null> {
    const record = await this.findById(requestId, queryable);
    if (!record) return null;
    const artifact = await this.findArtifact(record.id, "candidate.bundle", queryable);
    const receipt = await this.findReceiptByRequestId(record.id, queryable);
    return toPublicationSnapshot(record, artifact, receipt);
  }

  async approvalRecordById(
    id: string,
    queryable: Queryable = this.pool,
  ): Promise<FactoryApprovalRecord | null> {
    const result = await queryable.query<{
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
      publication_request_id: string | null;
      candidate_hash: string | null;
      approval_consumed_at: Date | string | null;
    }>("SELECT * FROM run_approval_records WHERE id = $1", [id]);
    const row = result.rows[0];
    if (!row) return null;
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
      recordedAt: iso(row.recorded_at) ?? new Date(0).toISOString(),
      publicationRequestId: row.publication_request_id,
      candidateHash: row.candidate_hash,
      approvalConsumedAt: iso(row.approval_consumed_at),
    };
  }

  async listArtifactStorageKeysForExpiringRuns(
    runCutoff: string,
    queryable: Queryable = this.pool,
  ): Promise<string[]> {
    const result = await queryable.query<{ storage_key: string }>(
      `SELECT a.storage_key
       FROM publication_artifacts a
       JOIN publication_requests r ON r.id = a.publication_request_id
       JOIN runs run ON run.id = r.run_id
       WHERE run.ended_at IS NOT NULL AND run.ended_at < $1::timestamptz`,
      [runCutoff],
    );
    return result.rows.map((row) => row.storage_key);
  }
}
