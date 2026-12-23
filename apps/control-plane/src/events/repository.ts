import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  PROTOCOL_VERSION,
  WorkflowProjectionSnapshotSchema,
  type BridgeEvent,
  type EventPayloads,
  type EventType,
  type RunStatePayload,
  type WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";
import type { Queryable } from "../runs/repository.js";

export class EventTooLargeError extends Error {
  constructor(bytes: number, maxBytes: number) {
    super(`Event is ${bytes} bytes, exceeding the ${maxBytes}-byte limit`);
    this.name = "EventTooLargeError";
  }
}

export class SequenceConflictError extends Error {
  constructor(runId: string, sequence: number) {
    super(`Conflicting event for run ${runId} sequence ${sequence}`);
    this.name = "SequenceConflictError";
  }
}

export class SequenceGapError extends Error {
  constructor(runId: string, expected: number, received: number) {
    super(`Expected sequence ${expected} for run ${runId}, received ${received}`);
    this.name = "SequenceGapError";
  }
}

export class InvalidEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidEventError";
  }
}

export interface AppendEventResult {
  duplicate: boolean;
  latestSequence: number;
  hash: string;
  sizeBytes: number;
  /** Canonical persisted event (stored row on duplicate, inserted event on append). */
  event: BridgeEvent;
}

export interface EventPage {
  events: BridgeEvent[];
  hasMore: boolean;
  latestSequence: number;
  oldestSequence: number | null;
}

interface EventRow {
  run_id: string;
  sequence: number;
  type: EventType;
  timestamp: string;
  payload: unknown;
  size_bytes: number;
  hash: string;
}

interface RunLockRow {
  id: string;
  latest_sequence: number;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
}

export function eventHash(event: BridgeEvent): string {
  return createHash("sha256").update(stableJson(event)).digest("hex");
}

export function storedRowToEvent(row: EventRow): BridgeEvent {
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId: row.run_id,
    sequence: row.sequence,
    timestamp: row.timestamp,
    type: row.type,
    payload: row.payload as EventPayloads[EventType],
  } as BridgeEvent;
}

export class EventsRepository {
  constructor(private readonly pool: Pool) {}

  async appendInTransaction(
    client: PoolClient,
    runId: string,
    event: BridgeEvent,
    maxEventBytes: number,
  ): Promise<AppendEventResult> {
    if (event.runId !== runId) {
      throw new InvalidEventError("Event runId does not match target run");
    }
    if (!Number.isInteger(event.sequence) || event.sequence < 1) {
      throw new InvalidEventError("Logged run events require a positive integer sequence");
    }
    if (typeof event.timestamp !== "string" || Number.isNaN(Date.parse(event.timestamp))) {
      throw new InvalidEventError("Event timestamp must be an ISO timestamp");
    }
    const serialized = JSON.stringify(event);
    const sizeBytes = byteLength(serialized);
    if (sizeBytes > maxEventBytes) throw new EventTooLargeError(sizeBytes, maxEventBytes);
    const hash = eventHash(event);

    const runResult = await client.query<RunLockRow>(
      "SELECT id, latest_sequence FROM runs WHERE id = $1 FOR UPDATE",
      [runId],
    );
    const run = runResult.rows[0];
    if (!run) throw new InvalidEventError(`Run ${runId} does not exist`);

    if (event.sequence <= run.latest_sequence) {
      const existing = await client.query<EventRow>(
        "SELECT * FROM run_events WHERE run_id = $1 AND sequence = $2",
        [runId, event.sequence],
      );
      const row = existing.rows[0];
      if (!row || row.hash !== hash) throw new SequenceConflictError(runId, event.sequence);
      return {
        duplicate: true,
        latestSequence: run.latest_sequence,
        hash,
        sizeBytes: row.size_bytes,
        event: storedRowToEvent(row),
      };
    }

    if (event.sequence !== run.latest_sequence + 1) {
      throw new SequenceGapError(runId, run.latest_sequence + 1, event.sequence);
    }

    await client.query(
      `INSERT INTO run_events (run_id, sequence, type, timestamp, payload, size_bytes, hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [runId, event.sequence, event.type, event.timestamp, JSON.stringify(event.payload), sizeBytes, hash],
    );
    await client.query(
      "UPDATE runs SET latest_sequence = $2, updated_at = now() WHERE id = $1",
      [runId, event.sequence],
    );
    return {
      duplicate: false,
      latestSequence: event.sequence,
      hash,
      sizeBytes,
      event,
    };
  }

  async eventsAfter(
    runId: string,
    afterSequence: number,
    limit: number,
    queryable: Queryable = this.pool,
  ): Promise<EventPage> {
    const safeLimit = Math.max(1, limit);
    const eventsResult = await queryable.query<EventRow>(
      `SELECT * FROM run_events
       WHERE run_id = $1 AND sequence > $2
       ORDER BY sequence ASC
       LIMIT $3`,
      [runId, afterSequence, safeLimit + 1],
    );
    const hasMore = eventsResult.rows.length > safeLimit;
    const rows = hasMore ? eventsResult.rows.slice(0, safeLimit) : eventsResult.rows;
    const bounds = await this.bounds(runId, queryable);
    return {
      events: rows.map(storedRowToEvent),
      hasMore,
      latestSequence: bounds.latestSequence,
      oldestSequence: bounds.oldestSequence,
    };
  }

  async bounds(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<{ latestSequence: number; oldestSequence: number | null }> {
    const result = await queryable.query<{
      latest_sequence: number;
      oldest_sequence: number | null;
    }>(
      `SELECT r.latest_sequence,
              (SELECT MIN(e.sequence) FROM run_events e WHERE e.run_id = r.id) AS oldest_sequence
       FROM runs r WHERE r.id = $1`,
      [runId],
    );
    const row = result.rows[0];
    return {
      latestSequence: row?.latest_sequence ?? 0,
      oldestSequence: row?.oldest_sequence ?? null,
    };
  }

  async count(runId: string): Promise<number> {
    const result = await this.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM run_events WHERE run_id = $1",
      [runId],
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async latestWorkflowProjection(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<WorkflowProjectionSnapshot | null> {
    const result = await queryable.query<{ payload: unknown }>(
      `SELECT payload FROM run_events
       WHERE run_id = $1 AND type = 'workflow_projection'
       ORDER BY sequence DESC LIMIT 1`,
      [runId],
    );
    const payload = result.rows[0]?.payload;
    if (payload === undefined) return null;
    const parsed = WorkflowProjectionSnapshotSchema.safeParse(payload);
    return parsed.success ? (parsed.data as WorkflowProjectionSnapshot) : null;
  }

  async allEvents(
    runId: string,
    limit: number = 100_000,
    queryable: Queryable = this.pool,
  ): Promise<BridgeEvent[]> {
    const result = await queryable.query<EventRow>(
      `SELECT * FROM run_events WHERE run_id = $1 ORDER BY sequence ASC LIMIT $2`,
      [runId, limit],
    );
    return result.rows.map(storedRowToEvent);
  }

  async dialogMethodForRequest(
    runId: string,
    requestId: string,
    queryable: Queryable = this.pool,
  ): Promise<string | null> {
    const result = await queryable.query<{ method: string | null }>(
      `SELECT payload->>'method' AS method FROM run_events
       WHERE run_id = $1 AND type = 'extension_ui_request'
         AND payload->>'requestId' = $2
       ORDER BY sequence DESC LIMIT 1`,
      [runId, requestId],
    );
    return result.rows[0]?.method ?? null;
  }

  async latestRunState(
    runId: string,
    queryable: Queryable = this.pool,
  ): Promise<RunStatePayload | null> {
    const result = await queryable.query<{ payload: unknown }>(
      `SELECT payload FROM run_events
       WHERE run_id = $1 AND type = 'run_state'
       ORDER BY sequence DESC LIMIT 1`,
      [runId],
    );
    const payload = result.rows[0]?.payload;
    if (typeof payload !== "object" || payload === null) return null;
    return payload as RunStatePayload;
  }
}
