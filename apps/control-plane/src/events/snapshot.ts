import type { PoolClient } from "pg";
import { RunStore, validateBridgeEvent, type BridgeEvent, type RunUiState } from "@agent-actions-console/protocol";
import { storedRowToEvent, type EventRow } from "./repository.js";

const MAX_EVENTS = 100_000;
const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const MAX_SCAN_UNITS = 8_000_000;

export class SnapshotError extends Error {
  constructor(readonly code: "SNAPSHOT_TOO_LARGE" | "SNAPSHOT_UNAVAILABLE") {
    super(code);
  }
}

// The immutable UI reducer searches/copies lists. Separately bound that work:
// thousands of tiny distinct calls can cost more CPU than a large message.
function scanUnits(state: RunUiState, event: BridgeEvent): number {
  switch (event.type) {
    case "tool_start":
    case "tool_update":
    case "tool_end":
      return state.tools.length;
    case "assistant_delta":
    case "message_block_completed": {
      const blocks = Object.keys(state.messages.at(-1)?.blocks ?? {}).length;
      return state.messages.length + blocks * Math.ceil(Math.log2(blocks + 1));
    }
    case "message_completed":
    case "run_state":
    case "agent_settled":
    case "process_exit":
    case "run_finalized":
      return state.messages.length;
    case "extension_ui_request":
      if (event.payload.method === "setStatus") return Object.keys(state.extensionStatus).length;
      if (event.payload.method === "setWidget") return Object.keys(state.extensionWidgets).length;
      return state.dialogs.length;
    case "dialog_resolved":
      return state.dialogs.length;
    default:
      return 0;
  }
}

export function serializeRunSnapshot(snapshot: { run: unknown; state: RunUiState; atSequence: number }): string {
  // Stop early on large retained strings (e.g. a streaming message contains
  // both blocks and derived text). Also count escaping and structural JSON.
  let remaining = MAX_SNAPSHOT_BYTES;
  const json = JSON.stringify(snapshot, (_, value: unknown) => {
    if (typeof value === "string") remaining -= Buffer.byteLength(value);
    if (remaining < 0) throw new SnapshotError("SNAPSHOT_TOO_LARGE");
    return value;
  });
  if (Buffer.byteLength(json) > MAX_SNAPSHOT_BYTES) throw new SnapshotError("SNAPSHOT_TOO_LARGE");
  return json;
}

/** The caller reads the run and history in one repeatable-read transaction. */
export async function reduceRunSnapshot(
  client: PoolClient,
  runId: string,
  atSequence: number,
): Promise<RunUiState> {
  if (atSequence > MAX_EVENTS) throw new SnapshotError("SNAPSHOT_TOO_LARGE");
  // Check trusted ingest sizes before fetching or expanding any JSONB. Even
  // one 64-row page of otherwise valid large events can exceed the budget.
  const budget = await client.query<{ too_large: boolean }>(
    `SELECT SUM(COALESCE(expanded_size_bytes, size_bytes)) > $3 AS too_large
     FROM run_events WHERE run_id = $1 AND sequence <= $2`,
    [runId, atSequence, MAX_INPUT_BYTES],
  );
  if (budget.rows[0]?.too_large) throw new SnapshotError("SNAPSHOT_TOO_LARGE");
  const store = new RunStore();
  let remainingWork = MAX_SCAN_UNITS;
  let cursor = 0;
  let bytes = 0;
  while (cursor < atSequence) {
    const { rows } = await client.query<EventRow>(
      `SELECT * FROM run_event_history
       WHERE run_id = $1 AND sequence > $2 AND sequence <= $3 ORDER BY sequence LIMIT 64`,
      [runId, cursor, atSequence],
    );
    if (rows.length === 0) throw new SnapshotError("SNAPSHOT_UNAVAILABLE");
    for (const row of rows) {
      const event = storedRowToEvent(row);
      // size_bytes is the compact representation, not the expanded replay cost.
      bytes += Buffer.byteLength(JSON.stringify(event));
      if (bytes > MAX_INPUT_BYTES) throw new SnapshotError("SNAPSHOT_TOO_LARGE");
      if (event.sequence !== cursor + 1 || !validateBridgeEvent(event).ok) {
        throw new SnapshotError("SNAPSHOT_UNAVAILABLE");
      }
      remainingWork -= scanUnits(store.getSnapshot(), event);
      if (remainingWork < 0) throw new SnapshotError("SNAPSHOT_TOO_LARGE");
      store.applyEvent(event);
      cursor = event.sequence;
    }
  }
  const state = store.getSnapshot();
  if (state.lastSequence !== atSequence) throw new SnapshotError("SNAPSHOT_UNAVAILABLE");
  return state;
}
