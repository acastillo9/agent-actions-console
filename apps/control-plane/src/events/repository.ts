import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import {
  PROTOCOL_VERSION,
  WorkflowProjectionSnapshotSchema,
  type BridgeEvent,
  type BridgeEventFor,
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

export interface EventRow {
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

// Patches are strictly a storage format. Never hash, broadcast or acknowledge a
// patch in place of the runner's redacted event. No anchor can itself be a patch.
async function projectionPatch(client: PoolClient, event: BridgeEventFor<"workflow_projection">) {
  const result = await client.query<{ sequence: number; payload: Record<string, unknown> }>(
    `SELECT sequence, payload FROM run_events
     WHERE run_id = $1 AND type = 'workflow_projection' AND projection_base_sequence IS NULL
     ORDER BY sequence DESC LIMIT 1`,
    [event.runId],
  );
  const anchor = result.rows[0];
  if (!anchor) return null;
  const changes = Object.fromEntries(
    Object.entries(event.payload).filter(([key, value]) => !isDeepStrictEqual(anchor.payload[key], value)),
  );
  // Top-level v1 keys are required. Fall back to a new full row if a future
  // schema removes a key, or the changing fields dominate this snapshot.
  const full = JSON.stringify(event.payload);
  const patch = JSON.stringify(changes);
  if (
    Object.keys(anchor.payload).every((key) => Object.hasOwn(event.payload, key)) &&
    byteLength(patch) * 4 < byteLength(full) * 3
  ) {
    return { base: anchor.sequence, payload: patch };
  }
  const match = await client.query<{ sequence: number }>(
    `SELECT sequence FROM run_events WHERE run_id = $1 AND type = 'workflow_projection'
       AND projection_base_sequence IS NULL AND payload = $2::jsonb LIMIT 1`,
    [event.runId, full],
  );
  return match.rows[0] ? { base: match.rows[0].sequence, payload: "{}" } : null;
}

/** Keep the last preview for each call, including calls without a tool_start.
 * Read only small metadata from a bounded, indexed suffix under the run lock. */
async function compactToolUpdates(client: PoolClient, runId: string): Promise<void> {
  const recent = await client.query<{
    sequence: number; timestamp: string; tool_id: string; tool_name: string;
  }>(
    `WITH recent AS (
       SELECT sequence, timestamp, payload->>'toolCallId' AS tool_id, payload->>'toolName' AS tool_name
       FROM run_events WHERE run_id = $1 AND type = 'tool_update' ORDER BY sequence DESC LIMIT 4096
     ), pairs AS (
       SELECT *, lead(sequence) OVER (PARTITION BY tool_id ORDER BY sequence) AS next_update FROM recent
     )
     SELECT sequence, timestamp, tool_id, tool_name FROM pairs p
     WHERE next_update IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM run_events b WHERE b.run_id = $1 AND b.type IN ('tool_start', 'tool_end')
         AND b.payload->>'toolCallId' = p.tool_id AND b.sequence > p.sequence AND b.sequence < p.next_update
     )`,
    [runId],
  );
  const sequences: number[] = [];
  const sizes: number[] = [];
  for (const row of recent.rows) {
    sequences.push(row.sequence);
    sizes.push(byteLength(JSON.stringify({
      protocolVersion: PROTOCOL_VERSION, runId, sequence: row.sequence, timestamp: row.timestamp,
      type: "tool_update", payload: { toolCallId: row.tool_id, toolName: row.tool_name, partialResult: null },
    })));
  }
  if (!sequences.length) return;
  // The original hash remains the idempotency key, not a hash of the tombstone.
  await client.query(
    `UPDATE run_events e SET payload = jsonb_set(e.payload, '{partialResult}', 'null'::jsonb),
                             size_bytes = compact.size_bytes
     FROM unnest($2::integer[], $3::integer[]) AS compact(sequence, size_bytes)
     WHERE e.run_id = $1 AND e.type = 'tool_update' AND e.sequence = compact.sequence`,
    [runId, sequences, sizes],
  );
}

export class EventsRepository {
  constructor(private readonly pool: Pool, private readonly compactProjections = true) {}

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
    const expandedSize = byteLength(serialized);
    if (expandedSize > maxEventBytes) throw new EventTooLargeError(expandedSize, maxEventBytes);
    const hash = eventHash(event);

    const runResult = await client.query<RunLockRow>(
      "SELECT id, latest_sequence FROM runs WHERE id = $1 FOR UPDATE",
      [runId],
    );
    const run = runResult.rows[0];
    if (!run) throw new InvalidEventError(`Run ${runId} does not exist`);

    if (event.sequence <= run.latest_sequence) {
      const existing = await client.query<EventRow>(
        "SELECT * FROM run_event_history WHERE run_id = $1 AND sequence = $2",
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

    const patch = this.compactProjections && event.type === "workflow_projection"
      ? await projectionPatch(client, event)
      : null;
    const payload = JSON.stringify(event.payload);
    const sizeBytes = patch ? expandedSize + byteLength(patch.payload) - byteLength(payload) : expandedSize;
    await client.query(
      `INSERT INTO run_events (run_id, sequence, type, timestamp, payload, size_bytes, hash,
                               projection_base_sequence, expanded_size_bytes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [runId, event.sequence, event.type, event.timestamp, patch?.payload ?? payload, sizeBytes, hash,
        patch?.base ?? null, patch ? expandedSize : null],
    );
    if (event.type === "run_finalized") await compactToolUpdates(client, runId);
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
      `SELECT * FROM run_event_history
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
      "SELECT latest_workflow_projection AS payload FROM runs WHERE id = $1",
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
      `SELECT * FROM run_event_history WHERE run_id = $1 ORDER BY sequence ASC LIMIT $2`,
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
