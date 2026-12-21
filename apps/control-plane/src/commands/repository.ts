import type { Pool, PoolClient } from "pg";
import type { BrowserCommand, ErrorCode } from "@agent-actions-console/protocol";
import type { Queryable } from "../runs/repository.js";

export type CommandState = "pending" | "delivered" | "completed" | "failed";

export interface CommandSenderActor {
  type?: string | null;
  id?: string | null;
  role?: string | null;
}

export interface CommandRecord {
  runId: string;
  commandId: string;
  commandType: string;
  sender: string;
  senderType: string | null;
  senderId: string | null;
  senderRole: string | null;
  requestHash: string;
  request: BrowserCommand;
  state: CommandState;
  deliveryAttempts: number;
  result: unknown;
  error: { code: ErrorCode; message: string; details?: unknown } | null;
  createdAt: string;
  updatedAt: string;
}

interface CommandRow {
  run_id: string;
  command_id: string;
  command_type: string;
  sender: string;
  sender_type?: string | null;
  sender_id?: string | null;
  sender_role?: string | null;
  request_hash: string;
  request: BrowserCommand;
  state: CommandState;
  delivery_attempts: number;
  result: unknown;
  error: { code: ErrorCode; message: string; details?: unknown } | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapRow(row: CommandRow): CommandRecord {
  return {
    runId: row.run_id,
    commandId: row.command_id,
    commandType: row.command_type,
    sender: row.sender,
    senderType: row.sender_type ?? null,
    senderId: row.sender_id ?? null,
    senderRole: row.sender_role ?? null,
    requestHash: row.request_hash,
    request: row.request,
    state: row.state,
    deliveryAttempts: row.delivery_attempts,
    result: row.result,
    error: row.error,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export class CommandsRepository {
  constructor(private readonly pool: Pool) {}

  async find(
    runId: string,
    commandId: string,
    queryable: Queryable = this.pool,
  ): Promise<CommandRecord | null> {
    const result = await queryable.query<CommandRow>(
      "SELECT * FROM commands WHERE run_id = $1 AND command_id = $2",
      [runId, commandId],
    );
    const row = result.rows[0];
    return row ? mapRow(row) : null;
  }

  async insertPending(
    runId: string,
    command: BrowserCommand,
    requestHash: string,
    queryable: Queryable = this.pool,
    sender: string = "operator",
    actor?: CommandSenderActor,
  ): Promise<{ inserted: boolean; record: CommandRecord }> {
    const inserted = await queryable.query<CommandRow>(
      `INSERT INTO commands
         (run_id, command_id, command_type, sender, sender_type, sender_id, sender_role,
          request_hash, request, state)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending')
       ON CONFLICT (run_id, command_id) DO NOTHING
       RETURNING *`,
      [
        runId,
        command.commandId,
        command.type,
        sender.slice(0, 128),
        actor?.type?.slice(0, 64) ?? null,
        actor?.id?.slice(0, 256) ?? null,
        actor?.role?.slice(0, 64) ?? null,
        requestHash,
        JSON.stringify(command),
      ],
    );
    if (inserted.rows[0]) return { inserted: true, record: mapRow(inserted.rows[0]) };
    const existing = await this.find(runId, command.commandId, queryable);
    if (!existing) throw new Error("Command insert conflict without existing row");
    return { inserted: false, record: existing };
  }

  async markDelivered(
    runId: string,
    commandId: string,
    queryable: Queryable = this.pool,
  ): Promise<void> {
    await queryable.query(
      `UPDATE commands SET state = 'delivered', delivery_attempts = delivery_attempts + 1,
         updated_at = now()
       WHERE run_id = $1 AND command_id = $2 AND state IN ('pending','delivered')`,
      [runId, commandId],
    );
  }

  async markFailedDelivery(
    runId: string,
    commandId: string,
    error: { code: ErrorCode; message: string; details?: unknown },
    queryable: Queryable = this.pool,
  ): Promise<void> {
    await queryable.query(
      `UPDATE commands SET state = 'failed', error = $3,
         delivery_attempts = delivery_attempts + 1, updated_at = now()
       WHERE run_id = $1 AND command_id = $2 AND state IN ('pending','delivered')`,
      [runId, commandId, JSON.stringify(error)],
    );
  }

  async markCompletedFromEvent(
    client: PoolClient,
    runId: string,
    commandId: string,
    ok: boolean,
    payload: { data?: unknown; code?: ErrorCode; message?: string; details?: unknown },
  ): Promise<void> {
    if (ok) {
      await client.query(
        `UPDATE commands SET state = 'completed', result = $3, error = NULL, updated_at = now()
         WHERE run_id = $1 AND command_id = $2`,
        [runId, commandId, payload.data === undefined ? null : JSON.stringify(payload.data)],
      );
    } else {
      await client.query(
        `UPDATE commands SET state = 'failed', error = $3, updated_at = now()
         WHERE run_id = $1 AND command_id = $2`,
        [
          runId,
          commandId,
          JSON.stringify({
            code: payload.code ?? "INTERNAL_ERROR",
            message: payload.message ?? "Command failed",
            ...(payload.details !== undefined ? { details: payload.details } : {}),
          }),
        ],
      );
    }
  }

  async listUnfinished(
    runId: string,
    limit: number,
    queryable: Queryable = this.pool,
  ): Promise<CommandRecord[]> {
    const result = await queryable.query<CommandRow>(
      `SELECT * FROM commands
       WHERE run_id = $1 AND state IN ('pending','delivered')
       ORDER BY created_at ASC, command_id ASC
       LIMIT $2`,
      [runId, limit],
    );
    return result.rows.map(mapRow);
  }

  async failUnfinished(
    client: PoolClient,
    runId: string,
    error: { code: ErrorCode; message: string },
  ): Promise<void> {
    await client.query(
      `UPDATE commands SET state = 'failed', error = $2, updated_at = now()
       WHERE run_id = $1 AND state IN ('pending','delivered')`,
      [runId, JSON.stringify(error)],
    );
  }
}
