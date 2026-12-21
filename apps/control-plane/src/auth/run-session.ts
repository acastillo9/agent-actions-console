import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { OidcClaims } from "./github-oidc.js";
import { hashSecret, randomToken } from "./crypto.js";

export const RUNNER_SESSION_PREFIX = "aac_rs_";

export interface RunnerSessionRecord {
  id: string;
  runId: string;
  repositoryId: number;
  githubRunId: number | null;
  githubRunAttempt: number | null;
  issuedAt: string;
  expiresAt: string;
  revokedAt: string | null;
  graceUntil: string | null;
}

export type RunnerAuthContext =
  | { kind: "dev-token" }
  | { kind: "oidc"; claims: OidcClaims; token: string }
  | { kind: "session"; session: RunnerSessionRecord; token: string };

export interface RunnerSessionRow {
  id: string;
  run_id: string;
  repository_id: string | number;
  github_run_id: string | number | null;
  github_run_attempt: number | null;
  issued_at: Date | string;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  grace_until: Date | string | null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapRow(row: RunnerSessionRow): RunnerSessionRecord {
  return {
    id: row.id,
    runId: row.run_id,
    repositoryId: Number(row.repository_id),
    githubRunId: row.github_run_id === null ? null : Number(row.github_run_id),
    githubRunAttempt: row.github_run_attempt,
    issuedAt: iso(row.issued_at),
    expiresAt: iso(row.expires_at),
    revokedAt: row.revoked_at === null ? null : iso(row.revoked_at),
    graceUntil: row.grace_until === null ? null : iso(row.grace_until),
  };
}

export class RunnerSessionStore {
  constructor(
    private readonly pool: Pool,
    private readonly sessionSecret: string,
  ) {}

  private hashToken(token: string): string {
    return hashSecret(this.sessionSecret, `runner-session:v1:${token}`);
  }

  isSessionToken(token: string): boolean {
    return token.startsWith(RUNNER_SESSION_PREFIX);
  }

  async create(
    input: {
      runId: string;
      repositoryId: number;
      githubRunId: number | null;
      githubRunAttempt: number | null;
      ttlMs: number;
      oidcJtiHash?: string | null;
    },
    client?: PoolClient,
    nowMs: number = Date.now(),
  ): Promise<{ id: string; token: string; expiresAt: string }> {
    const id = randomUUID();
    const token = `${RUNNER_SESSION_PREFIX}${randomToken(32)}`;
    const tokenHash = this.hashToken(token);
    const expiresAt = new Date(nowMs + input.ttlMs).toISOString();
    const query = client ?? this.pool;
    await query.query(
      `INSERT INTO runner_sessions
         (id, token_hash, run_id, repository_id, github_run_id, github_run_attempt, issued_at, expires_at, oidc_jti_hash)
       VALUES ($1,$2,$3,$4,$5,$6,now(),$7,$8)`,
      [
        id,
        tokenHash,
        input.runId,
        input.repositoryId,
        input.githubRunId,
        input.githubRunAttempt,
        expiresAt,
        input.oidcJtiHash ?? null,
      ],
    );
    return { id, token, expiresAt };
  }

  async findValidByToken(
    token: string,
    nowMs: number = Date.now(),
  ): Promise<RunnerSessionRecord | null> {
    if (!this.isSessionToken(token)) return null;
    const result = await this.pool.query<RunnerSessionRow>(
      `SELECT * FROM runner_sessions
       WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > $2`,
      [this.hashToken(token), new Date(nowMs).toISOString()],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async findById(id: string): Promise<RunnerSessionRecord | null> {
    const result = await this.pool.query<RunnerSessionRow>(
      "SELECT * FROM runner_sessions WHERE id = $1",
      [id],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async revokeSession(
    id: string,
    graceMs: number = 0,
    client?: PoolClient,
  ): Promise<void> {
    const query = client ?? this.pool;
    await query.query(
      `UPDATE runner_sessions
       SET revoked_at = COALESCE(revoked_at, now()),
           grace_until = COALESCE(grace_until, $2)
       WHERE id = $1`,
      [id, new Date(Date.now() + graceMs).toISOString()],
    );
  }

  /** Revokes all runner sessions for a finalized/cancelled run with bounded reconnect grace. */
  async revokeForRun(
    runId: string,
    graceMs: number,
    client?: PoolClient,
  ): Promise<void> {
    const query = client ?? this.pool;
    await query.query(
      `UPDATE runner_sessions
       SET revoked_at = COALESCE(revoked_at, now()),
           grace_until = COALESCE(grace_until, $2)
       WHERE run_id = $1 AND revoked_at IS NULL`,
      [runId, new Date(Date.now() + graceMs).toISOString()],
    );
  }

  async pruneExpired(nowMs: number = Date.now()): Promise<number> {
    const result = await this.pool.query(
      "DELETE FROM runner_sessions WHERE expires_at < $1",
      [new Date(nowMs).toISOString()],
    );
    return result.rowCount ?? 0;
  }
}
