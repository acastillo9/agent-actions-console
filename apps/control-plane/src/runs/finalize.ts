import type { Pool, PoolClient } from "pg";
import {
  PROTOCOL_VERSION,
  type BridgeEvent,
  type ControlRunStatus,
  type RunFinalizedPayload,
  type RunStatePayload,
} from "@agent-actions-console/protocol";
import { withTransaction } from "../db/migrations.js";
import type { EventsRepository } from "../events/repository.js";

/**
 * Maps the Phase 1 bridge run state into the Phase 2 durable run status.
 * `waiting_for_input` is derived from pending extension dialogs, not a phase.
 */
export function mapRunStateToControlStatus(
  payload: RunStatePayload,
  previous: ControlRunStatus,
): ControlRunStatus {
  switch (payload.status) {
    case "not_started":
      return "ready";
    case "starting":
      return "runner_connecting";
    case "ready":
      return payload.pendingDialogIds.length > 0 ? "waiting_for_input" : "ready";
    case "streaming":
      return payload.pendingDialogIds.length > 0 ? "waiting_for_input" : "running";
    case "stopping":
      return previous === "running" || previous === "waiting_for_input" ? previous : "ready";
    case "stopped":
      // Provisional until run_finalized supplies completed/failed/cancelled.
      return "completed";
    case "failed":
      return "failed";
  }
}

/**
 * Applies run-state and finalization side effects inside the same transaction
 * that persists the event, so status and history cannot diverge.
 */
export async function applyRunEventInTransaction(
  client: PoolClient,
  runId: string,
  event: BridgeEvent,
): Promise<void> {
  switch (event.type) {
    case "run_state": {
      const current = await client.query<{ status: ControlRunStatus; started_at: Date | null }>(
        "SELECT status, started_at FROM runs WHERE id = $1 FOR UPDATE",
        [runId],
      );
      const row = current.rows[0];
      if (!row) return;
      const nextStatus = mapRunStateToControlStatus(event.payload, row.status);
      const startedAt = row.started_at;
      await client.query(
        `UPDATE runs SET
           status = $2,
           pi_session_id = $3,
           pi_session_file = $4,
           model = COALESCE(model, $5),
           thinking_level = COALESCE(thinking_level, $8),
           error_summary = $6,
           started_at = CASE
             WHEN $7 = true AND started_at IS NULL THEN now()
             ELSE started_at
           END,
           updated_at = now()
         WHERE id = $1`,
        [
          runId,
          nextStatus,
          event.payload.sessionId,
          event.payload.sessionFile,
          event.payload.model,
          event.payload.lastError,
          event.payload.status !== "not_started" && startedAt === null,
          event.payload.thinkingLevel ?? null,
        ],
      );
      return;
    }
    case "run_finalized": {
      const payload = event.payload;
      await client.query(
        `UPDATE runs SET
           status = $2,
           ended_at = now(),
           branch = $3,
           pull_request = $4,
           result = $5,
           error_summary = $6,
           pi_session_id = COALESCE($7, pi_session_id),
           status_before_disconnect = NULL,
           updated_at = now()
         WHERE id = $1`,
        [
          runId,
          payload.status,
          payload.branch,
          payload.pullRequest === null ? null : JSON.stringify(payload.pullRequest),
          JSON.stringify(payload),
          payload.error,
          payload.sessionId ?? null,
        ],
      );
      await client.query(
        `UPDATE commands SET state = 'failed', error = $2, updated_at = now()
         WHERE run_id = $1 AND state IN ('pending','delivered')`,
        [
          runId,
          JSON.stringify({
            code: "RUN_ALREADY_FINISHED",
            message: "Run finished before the command completed",
          }),
        ],
      );
      return;
    }
    case "checkpoint_restored": {
      await client.query(
        `UPDATE checkpoints SET
           status = CASE WHEN status = 'available' THEN 'restored' ELSE status END,
           restored_by_run_id = $2,
           restored_at = COALESCE(restored_at, now())
         WHERE id = $1`,
        [event.payload.checkpointId, runId],
      );
      if (event.payload.pendingAnswerDelivered) {
        await client.query(
          `UPDATE runs SET resume_answer_delivered_at = COALESCE(resume_answer_delivered_at, now()),
             updated_at = now()
           WHERE id = $1`,
          [runId],
        );
      }
      return;
    }
    default:
      return;
  }
}

export function makeRunFinalizedEvent(
  runId: string,
  sequence: number,
  payload: RunFinalizedPayload,
  timestamp: string = new Date().toISOString(),
): BridgeEvent {
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId,
    sequence,
    timestamp,
    type: "run_finalized",
    payload,
  };
}

export interface FinalizeRunResult {
  event: BridgeEvent | null;
}

/**
 * Offline-timeout finalization. This only allocates a sequence when no runner
 * writer is registered and the run is still non-terminal.
 */
export async function finalizeOfflineRun(
  pool: Pool,
  events: EventsRepository,
  runId: string,
  maxEventBytes: number,
  errorMessage: string,
): Promise<FinalizeRunResult> {
  return withTransaction(pool, async (client) => {
    const runResult = await client.query<{
      latest_sequence: number;
      status: ControlRunStatus;
      runner_connection_id: string | null;
      ended_at: Date | string | null;
      cancel_requested_at: Date | string | null;
    }>(
      `SELECT latest_sequence, status, runner_connection_id, ended_at, cancel_requested_at
       FROM runs WHERE id = $1 FOR UPDATE`,
      [runId],
    );
    const run = runResult.rows[0];
    if (!run) return { event: null };
    if (run.ended_at !== null || run.runner_connection_id !== null) {
      return { event: null };
    }
    const cancelled = run.cancel_requested_at !== null;
    const event = makeRunFinalizedEvent(runId, run.latest_sequence + 1, {
      status: cancelled ? "cancelled" : "failed",
      reason: cancelled ? "cancelled" : "runner_unreachable",
      summary: cancelled
        ? "Run was cancelled by an operator before the runner finalized."
        : null,
      branch: null,
      pullRequest: null,
      artifacts: [],
      error: cancelled ? null : errorMessage,
    });
    await events.appendInTransaction(client, runId, event, maxEventBytes);
    await applyRunEventInTransaction(client, runId, event);
    return { event };
  });
}

/**
 * Finalizes a queued/disconnected run that has no active runner, used for
 * dispatch timeouts and cancellation of pending browser dispatches.
 */
export async function finalizePendingRun(
  pool: Pool,
  events: EventsRepository,
  runId: string,
  maxEventBytes: number,
  payload: RunFinalizedPayload,
  options: { allowDisconnected?: boolean } = {},
): Promise<FinalizeRunResult> {
  return withTransaction(pool, async (client) => {
    const runResult = await client.query<{
      latest_sequence: number;
      status: ControlRunStatus;
      runner_connection_id: string | null;
      ended_at: Date | string | null;
      cancel_requested_at: Date | string | null;
    }>(
      `SELECT latest_sequence, status, runner_connection_id, ended_at, cancel_requested_at
       FROM runs WHERE id = $1 FOR UPDATE`,
      [runId],
    );
    const run = runResult.rows[0];
    if (!run) return { event: null };
    if (run.ended_at !== null || run.runner_connection_id !== null) {
      return { event: null };
    }
    const allowed =
      run.status === "queued" ||
      run.status === "runner_connecting" ||
      (options.allowDisconnected === true && run.status === "disconnected");
    if (!allowed) return { event: null };
    // Cancellation can win the race between selecting a queued child and
    // taking its row lock. Use the durable decision, not the earlier snapshot.
    const event = makeRunFinalizedEvent(
      runId,
      run.latest_sequence + 1,
      payload.reason === "dispatch_timeout" && run.cancel_requested_at !== null
        ? { ...payload, status: "cancelled", reason: "cancelled", error: null }
        : payload,
    );
    await events.appendInTransaction(client, runId, event, maxEventBytes);
    await applyRunEventInTransaction(client, runId, event);
    return { event };
  });
}
