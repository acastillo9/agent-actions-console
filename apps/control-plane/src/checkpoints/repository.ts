import type { Pool, PoolClient } from "pg";
import {
  CheckpointSummarySchema,
  type CheckpointArtifactRef,
  type CheckpointSummary,
} from "@agent-actions-console/protocol";
import type { Queryable } from "../runs/repository.js";

export type CheckpointStatus = "available" | "restored" | "expired" | "revoked";

export interface StoredCheckpointArtifact extends CheckpointArtifactRef {
  storageKey: string;
}

export interface CheckpointRecord {
  id: string;
  sourceRunId: string;
  repository: { owner: string; name: string; id: number } | null;
  summary: CheckpointSummary;
  status: CheckpointStatus;
  createdAt: string;
  expiresAt: string;
  restoredByRunId: string | null;
  restoredAt: string | null;
  artifacts: StoredCheckpointArtifact[];
}

interface CheckpointRow {
  id: string;
  source_run_id: string;
  repository_owner: string | null;
  repository_name: string | null;
  repository_id: string | number | null;
  summary: unknown;
  status: CheckpointStatus;
  created_at: Date | string;
  expires_at: Date | string;
  restored_by_run_id: string | null;
  restored_at: Date | string | null;
}

interface ArtifactRow {
  checkpoint_id: string;
  name: string;
  bytes: string | number;
  sha256: string;
  storage_key: string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapCheckpoint(row: CheckpointRow, artifacts: StoredCheckpointArtifact[]): CheckpointRecord {
  const parsed = CheckpointSummarySchema.parse(row.summary);
  return {
    id: row.id,
    sourceRunId: row.source_run_id,
    repository:
      row.repository_owner !== null && row.repository_name !== null && row.repository_id !== null
        ? {
            owner: row.repository_owner,
            name: row.repository_name,
            id: Number(row.repository_id),
          }
        : null,
    summary: parsed,
    status: row.status,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    restoredByRunId: row.restored_by_run_id,
    restoredAt: row.restored_at === null ? null : iso(row.restored_at),
    artifacts,
  };
}

export class CheckpointsRepository {
  constructor(private readonly pool: Pool) {}

  async create(
    summary: CheckpointSummary,
    artifacts: StoredCheckpointArtifact[],
    expiresAt: string,
    queryable: Queryable = this.pool,
  ): Promise<CheckpointRecord> {
    await queryable.query(
      `INSERT INTO checkpoints
         (id, source_run_id, repository_owner, repository_name, repository_id,
          base_sha, head_sha, branch, session_id, session_leaf_id, session_file_name,
          summary, status, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'available',$13)`,
      [
        summary.checkpointId,
        summary.sourceRunId,
        summary.repository?.owner ?? null,
        summary.repository?.name ?? null,
        summary.repository?.id ?? null,
        summary.baseSha,
        summary.headSha,
        summary.branch,
        summary.sessionId,
        summary.sessionLeafId,
        summary.sessionFileName,
        JSON.stringify(summary),
        expiresAt,
      ],
    );
    for (const artifact of artifacts) {
      await queryable.query(
        `INSERT INTO checkpoint_artifacts (checkpoint_id, name, bytes, sha256, storage_key)
         VALUES ($1,$2,$3,$4,$5)`,
        [summary.checkpointId, artifact.name, artifact.bytes, artifact.sha256, artifact.storageKey],
      );
    }
    const created = await this.findById(summary.checkpointId, queryable);
    if (!created) throw new Error("Checkpoint insert returned no row");
    return created;
  }

  async findById(id: string, queryable: Queryable = this.pool): Promise<CheckpointRecord | null> {
    const result = await queryable.query<CheckpointRow>(
      "SELECT * FROM checkpoints WHERE id = $1",
      [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    const artifacts = await this.artifactsFor(id, queryable);
    return mapCheckpoint(row, artifacts);
  }

  async findLatestBySourceRun(
    sourceRunId: string,
    queryable: Queryable = this.pool,
  ): Promise<CheckpointRecord | null> {
    const result = await queryable.query<CheckpointRow>(
      `SELECT * FROM checkpoints WHERE source_run_id = $1
       ORDER BY created_at DESC, id DESC LIMIT 1`,
      [sourceRunId],
    );
    const row = result.rows[0];
    if (!row) return null;
    const artifacts = await this.artifactsFor(row.id, queryable);
    return mapCheckpoint(row, artifacts);
  }

  async artifactsFor(
    checkpointId: string,
    queryable: Queryable = this.pool,
  ): Promise<StoredCheckpointArtifact[]> {
    const result = await queryable.query<ArtifactRow>(
      "SELECT * FROM checkpoint_artifacts WHERE checkpoint_id = $1 ORDER BY name ASC",
      [checkpointId],
    );
    return result.rows.map((row) => ({
      name: row.name,
      bytes: Number(row.bytes),
      sha256: row.sha256,
      storageKey: row.storage_key,
    }));
  }

  async updateStatus(
    id: string,
    status: CheckpointStatus,
    restoredByRunId?: string | null,
    queryable: Queryable = this.pool,
  ): Promise<void> {
    await queryable.query(
      `UPDATE checkpoints SET status = $2,
         restored_by_run_id = COALESCE($3, restored_by_run_id),
         restored_at = CASE WHEN $3 IS NOT NULL THEN COALESCE(restored_at, now()) ELSE restored_at END
       WHERE id = $1`,
      [id, status, restoredByRunId ?? null],
    );
  }

  async listExpired(nowIso: string, queryable: Queryable = this.pool): Promise<CheckpointRecord[]> {
    const result = await queryable.query<CheckpointRow>(
      "SELECT * FROM checkpoints WHERE expires_at < $1 ORDER BY created_at ASC",
      [nowIso],
    );
    const records: CheckpointRecord[] = [];
    for (const row of result.rows) {
      const artifacts = await this.artifactsFor(row.id, queryable);
      records.push(mapCheckpoint(row, artifacts));
    }
    return records;
  }
}

export async function deleteCheckpointRows(
  queryable: PoolClient,
  checkpointId: string,
): Promise<void> {
  await queryable.query("DELETE FROM checkpoints WHERE id = $1", [checkpointId]);
}
