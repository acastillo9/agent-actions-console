import type { Pool } from "pg";
import type { Queryable } from "../runs/repository.js";

export type DispatchState = "pending" | "retrying" | "dispatched" | "failed" | "cancelled";

export interface DispatchRequestRecord {
  id: string;
  idempotencyKey: string;
  actorId: string;
  requestHash: string;
  state: DispatchState;
  repository: { owner: string; name: string; id: number | null };
  workflowRef: string;
  request: Record<string, unknown>;
  runId: string | null;
  githubRunId: number | null;
  githubRunAttempt: number | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

interface DispatchRow {
  id: string;
  idempotency_key: string;
  actor_id: string;
  request_hash: string;
  state: DispatchState;
  repository_owner: string;
  repository_name: string;
  repository_id: string | number | null;
  workflow_ref: string;
  request: Record<string, unknown>;
  run_id: string | null;
  github_run_id: string | number | null;
  github_run_attempt: number | null;
  error: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapRow(row: DispatchRow): DispatchRequestRecord {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    actorId: row.actor_id,
    requestHash: row.request_hash,
    state: row.state,
    repository: {
      owner: row.repository_owner,
      name: row.repository_name,
      id: row.repository_id === null ? null : Number(row.repository_id),
    },
    workflowRef: row.workflow_ref,
    request: row.request,
    runId: row.run_id,
    githubRunId: row.github_run_id === null ? null : Number(row.github_run_id),
    githubRunAttempt: row.github_run_attempt,
    error: row.error,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export interface InsertDispatchInput {
  id: string;
  idempotencyKey: string;
  actorId: string;
  requestHash: string;
  repository: { owner: string; name: string; id?: number | null };
  workflowRef: string;
  request: Record<string, unknown>;
  runId: string;
}

export class DispatchRepository {
  constructor(private readonly pool: Pool) {}

  async insertPending(
    input: InsertDispatchInput,
    queryable: Queryable = this.pool,
  ): Promise<{ inserted: boolean; record: DispatchRequestRecord }> {
    const result = await queryable.query<DispatchRow>(
      `INSERT INTO dispatch_requests
         (id, idempotency_key, actor_id, request_hash, state, repository_owner,
          repository_name, repository_id, workflow_ref, request, run_id)
       VALUES ($1,$2,$3,$4,'pending',$5,$6,$7,$8,$9,$10)
       ON CONFLICT (actor_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [
        input.id,
        input.idempotencyKey,
        input.actorId,
        input.requestHash,
        input.repository.owner,
        input.repository.name,
        input.repository.id ?? null,
        input.workflowRef,
        JSON.stringify(input.request),
        input.runId,
      ],
    );
    if (result.rows[0]) return { inserted: true, record: mapRow(result.rows[0]) };
    const existing = await this.findByKey(input.actorId, input.idempotencyKey, queryable);
    if (!existing) throw new Error("Dispatch idempotency conflict without existing row");
    return { inserted: false, record: existing };
  }

  async findByKey(
    actorId: string,
    idempotencyKey: string,
    queryable: Queryable = this.pool,
  ): Promise<DispatchRequestRecord | null> {
    const result = await queryable.query<DispatchRow>(
      "SELECT * FROM dispatch_requests WHERE actor_id = $1 AND idempotency_key = $2",
      [actorId, idempotencyKey],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async findById(id: string, queryable: Queryable = this.pool): Promise<DispatchRequestRecord | null> {
    const result = await queryable.query<DispatchRow>(
      "SELECT * FROM dispatch_requests WHERE id = $1",
      [id],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async markState(
    id: string,
    state: DispatchState,
    error: string | null,
    queryable: Queryable = this.pool,
  ): Promise<void> {
    await queryable.query(
      `UPDATE dispatch_requests SET state = $2, error = $3, updated_at = now() WHERE id = $1`,
      [id, state, error],
    );
  }

  async markDispatched(
    id: string,
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<void> {
    await queryable.query(
      `UPDATE dispatch_requests SET state = 'dispatched', run_id = COALESCE(run_id, $2),
         error = NULL, updated_at = now() WHERE id = $1`,
      [id, runId],
    );
  }

  async countByActorSince(
    actorId: string,
    sinceIso: string,
    queryable: Queryable = this.pool,
  ): Promise<number> {
    const result = await queryable.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM dispatch_requests
       WHERE actor_id = $1 AND created_at >= $2`,
      [actorId, sinceIso],
    );
    return Number(result.rows[0]?.count ?? 0);
  }
}
