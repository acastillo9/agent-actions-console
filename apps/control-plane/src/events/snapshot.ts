import type { PoolClient } from "pg";
import { RunStore, validateBridgeEvent, type RunUiState } from "@agent-actions-console/protocol";
import { storedRowToEvent, type EventRow } from "./repository.js";

const MAX_EVENTS = 100_000;
const MAX_INPUT_BYTES = 32 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;

export class SnapshotError extends Error {
  constructor(readonly code: "SNAPSHOT_TOO_LARGE" | "SNAPSHOT_UNAVAILABLE") {
    super(code);
  }
}

/** The caller reads the run and history in one repeatable-read transaction. */
export async function reduceRunSnapshot(
  client: PoolClient,
  runId: string,
  atSequence: number,
): Promise<RunUiState> {
  if (atSequence > MAX_EVENTS) throw new SnapshotError("SNAPSHOT_TOO_LARGE");
  const store = new RunStore();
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
      store.applyEvent(event);
      cursor = event.sequence;
    }
  }
  const state = store.getSnapshot();
  if (state.lastSequence !== atSequence) throw new SnapshotError("SNAPSHOT_UNAVAILABLE");
  return state;
}
