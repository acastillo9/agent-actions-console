import type { Pool, PoolClient } from "pg";
import { withTransaction } from "./db/migrations.js";
import type { FeedbackEvent } from "./github/webhook.js";
import type { Redactor } from "./redaction.js";

export interface AuditActor {
  type: "operator" | "dev-token" | "runner" | "system" | "github" | "jira";
  id?: string | null;
  login?: string | null;
}

export interface AuditEntry {
  actor: AuditActor;
  runId?: string | null;
  action: string;
  target?: string | null;
  result: "allowed" | "denied" | "success" | "failure" | "error";
  correlationId?: string | null;
  details?: Record<string, unknown>;
}

export interface AuditRecord {
  id: string;
  occurredAt: string;
  actorType: string;
  actorId: string | null;
  actorLogin: string | null;
  runId: string | null;
  action: string;
  target: string | null;
  result: string;
  correlationId: string | null;
  details: Record<string, unknown>;
}

interface AuditRow {
  id: string;
  occurred_at: Date | string;
  actor_type: string;
  actor_id: string | null;
  actor_login: string | null;
  run_id: string | null;
  action: string;
  target: string | null;
  result: string;
  correlation_id: string | null;
  details: Record<string, unknown>;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapRow(row: AuditRow): AuditRecord {
  return {
    id: String(row.id),
    occurredAt: iso(row.occurred_at),
    actorType: row.actor_type,
    actorId: row.actor_id,
    actorLogin: row.actor_login,
    runId: row.run_id,
    action: row.action,
    target: row.target,
    result: row.result,
    correlationId: row.correlation_id,
    details: row.details,
  };
}

export class AuditRepository {
  constructor(
    private readonly pool: Pool,
    private readonly redactor: Redactor,
  ) {}

  async record(entry: AuditEntry, queryable?: PoolClient): Promise<void> {
    const details = entry.details === undefined
      ? {}
      : (this.redactor.redactUnknown(entry.details) as Record<string, unknown>);
    const serialized = JSON.stringify(details);
    const boundedDetails =
      serialized.length > 4_000
        ? { truncated: true, preview: this.redactor.redactText(serialized, 3_900) }
        : details;
    const params = [
      entry.actor.type,
      entry.actor.id === undefined ? null : entry.actor.id?.slice(0, 256) ?? null,
      entry.actor.login === undefined ? null : entry.actor.login?.slice(0, 100) ?? null,
      entry.runId ?? null,
      this.redactor.redactText(entry.action).slice(0, 128),
      entry.target === undefined || entry.target === null
        ? null
        : this.redactor.redactText(entry.target).slice(0, 512),
      entry.result,
      entry.correlationId === undefined || entry.correlationId === null
        ? null
        : this.redactor.redactText(entry.correlationId).slice(0, 256),
      JSON.stringify(boundedDetails),
    ];
    if (queryable !== undefined) {
      await queryable.query(
        `INSERT INTO audit_log
           (actor_type, actor_id, actor_login, run_id, action, target, result, correlation_id, details)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        params,
      );
      return;
    }
    await withTransaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO audit_log
           (actor_type, actor_id, actor_login, run_id, action, target, result, correlation_id, details)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        params,
      );
    });
  }

  /** Best-effort audit that must never break the request path. */
  async recordBestEffort(entry: AuditEntry): Promise<void> {
    try {
      await this.record(entry);
    } catch {
      // Audit failure is reported through metrics/health, never silently used to bypass auth.
    }
  }

  /** Project only correlation and outcome metadata; never spread a delivery or inspection into audit. */
  async recordFeedbackOutcome(
    actor: AuditActor,
    delivery: FeedbackEvent,
    runId: string | null,
    outcome: "completed" | "failed" | "ignored" | "pending",
    code: string,
  ): Promise<void> {
    await this.recordBestEffort({
      actor, action: "github_feedback", runId, correlationId: delivery.deliveryId,
      result: outcome === "failed" ? "failure" : outcome === "ignored" ? "denied" : "success",
      details: { outcome, code, repositoryId: delivery.repositoryId, event: delivery.event },
    });
  }

  async listRecent(limit: number = 100): Promise<AuditRecord[]> {
    const result = await this.pool.query<AuditRow>(
      "SELECT * FROM audit_log ORDER BY occurred_at DESC, id DESC LIMIT $1",
      [Math.max(1, Math.min(limit, 1_000))],
    );
    return result.rows.map(mapRow);
  }

  async purgeOlderThan(cutoffIso: string): Promise<number> {
    // Only the retention maintenance path deletes audit rows; the append-only
    // trigger remains in force for normal application operations.
    return withTransaction(this.pool, async (client) => {
      await client.query("ALTER TABLE audit_log DISABLE TRIGGER audit_log_append_only_trigger");
      const result = await client.query("DELETE FROM audit_log WHERE occurred_at < $1", [cutoffIso]);
      await client.query("ALTER TABLE audit_log ENABLE TRIGGER audit_log_append_only_trigger");
      return result.rowCount ?? 0;
    });
  }
}
