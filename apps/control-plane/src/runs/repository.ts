import type { Pool, PoolClient } from "pg";
import {
  type ControlRunStatus,
  type RunFinalizedPayload,
  type RunPullRequestRef,
} from "@agent-actions-console/protocol";

export type Queryable = Pool | PoolClient;

export interface RunRecord {
  id: string;
  repositoryOwner: string;
  repositoryName: string;
  repositoryId: number;
  githubRunId: number;
  githubRunAttempt: number;
  ref: string;
  sha: string;
  target: string | null;
  objective: string | null;
  model: string | null;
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
}

export interface RunSummary {
  id: string;
  runId: string;
  repository: { owner: string; name: string; id: number };
  githubRunId: number;
  githubRunAttempt: number;
  ref: string;
  sha: string;
  status: ControlRunStatus;
  model: string | null;
  executionMode: string | null;
  runnerConnected: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  piSessionId: string | null;
  branch: string | null;
  pullRequest: RunPullRequestRef | null;
}

export interface RunDetail extends RunSummary {
  target: string | null;
  objective: string | null;
  piSessionFile: string | null;
  errorSummary: string | null;
  result: RunFinalizedPayload | null;
  latestSequence: number;
}

export interface CreateRunInput {
  id: string;
  repository: { owner: string; name: string; id: number };
  githubRunId: number;
  githubRunAttempt: number;
  ref: string;
  sha: string;
  target?: string;
  objective?: string;
  model?: string;
  executionMode?: string;
  status?: ControlRunStatus;
}

interface RunRow {
  id: string;
  repository_owner: string;
  repository_name: string;
  repository_id: string | number;
  github_run_id: string | number;
  github_run_attempt: number;
  ref: string;
  sha: string;
  target: string | null;
  objective: string | null;
  model: string | null;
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
}

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapRunRow(row: RunRow): RunRecord {
  return {
    id: row.id,
    repositoryOwner: row.repository_owner,
    repositoryName: row.repository_name,
    repositoryId: Number(row.repository_id),
    githubRunId: Number(row.github_run_id),
    githubRunAttempt: row.github_run_attempt,
    ref: row.ref,
    sha: row.sha,
    target: row.target,
    objective: row.objective,
    model: row.model,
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
  };
}

export function toRunSummary(run: RunRecord): RunSummary {
  const runnerConnected =
    run.runnerConnectionId !== null &&
    run.status !== "disconnected" &&
    run.status !== "queued" &&
    run.status !== "completed" &&
    run.status !== "failed" &&
    run.status !== "cancelled";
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
    executionMode: run.executionMode,
    runnerConnected,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    piSessionId: run.piSessionId,
    branch: run.branch,
    pullRequest: run.pullRequest,
  };
}

export function toRunDetail(run: RunRecord): RunDetail {
  return {
    ...toRunSummary(run),
    target: run.target,
    objective: run.objective,
    piSessionFile: run.piSessionFile,
    errorSummary: run.errorSummary,
    result: run.result,
    latestSequence: run.latestSequence,
  };
}

export class RunsRepository {
  constructor(private readonly pool: Pool) {}

  async findById(id: string, queryable: Queryable = this.pool): Promise<RunRecord | null> {
    const result = await queryable.query<RunRow>("SELECT * FROM runs WHERE id = $1", [id]);
    const row = result.rows[0];
    return row ? mapRunRow(row) : null;
  }

  async findByRunKey(
    repositoryId: number,
    githubRunId: number,
    githubRunAttempt: number,
    queryable: Queryable = this.pool,
  ): Promise<RunRecord | null> {
    const result = await queryable.query<RunRow>(
      `SELECT * FROM runs
       WHERE repository_id = $1 AND github_run_id = $2 AND github_run_attempt = $3`,
      [repositoryId, githubRunId, githubRunAttempt],
    );
    const row = result.rows[0];
    return row ? mapRunRow(row) : null;
  }

  async create(input: CreateRunInput, queryable: Queryable = this.pool): Promise<RunRecord> {
    const result = await queryable.query<RunRow>(
      `INSERT INTO runs (
         id, repository_owner, repository_name, repository_id,
         github_run_id, github_run_attempt, ref, sha, target, objective,
         model, execution_mode, status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [
        input.id,
        input.repository.owner,
        input.repository.name,
        input.repository.id,
        input.githubRunId,
        input.githubRunAttempt,
        input.ref,
        input.sha,
        input.target ?? null,
        input.objective ?? null,
        input.model ?? null,
        input.executionMode ?? null,
        input.status ?? "runner_connecting",
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Run insert returned no row");
    return mapRunRow(row);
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
       WHERE id = $1
       RETURNING *`,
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
       RETURNING *`,
      [runId, connectionId],
    );
    const row = result.rows[0];
    return row ? mapRunRow(row) : null;
  }

  async listSummaries(limit: number): Promise<RunSummary[]> {
    const result = await this.pool.query<RunRow>(
      "SELECT * FROM runs ORDER BY created_at DESC, id DESC LIMIT $1",
      [limit],
    );
    return result.rows.map((row) => toRunSummary(mapRunRow(row)));
  }
}
