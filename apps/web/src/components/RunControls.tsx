import { useState } from "react";
import type { RunStatePayload, RunStatus } from "@agent-actions-console/protocol";
import type { ConnectionStatus } from "../state/run";

export interface RunControlsProps {
  connectionStatus: ConnectionStatus;
  clients: number | null;
  run: RunStatePayload;
  lastSettled: { aborted: boolean; timestamp: string } | null;
  onStart: () => void;
  onAbort: (clearQueue: boolean) => void;
  onShutdown: () => void;
}

function agentStatusLabel(run: RunStatePayload, lastSettled: { aborted: boolean } | null): string {
  switch (run.status) {
    case "not_started":
      return "Not started";
    case "starting":
      return "Agent starting";
    case "ready":
      return lastSettled?.aborted ? "Agent stopped" : "Agent ready";
    case "streaming":
      return "Agent streaming";
    case "stopping":
      return "Agent stopping";
    case "stopped":
      return "Agent stopped";
    case "failed":
      return "Agent failed";
  }
}

const CONNECTION_LABEL: Record<ConnectionStatus, string> = {
  connecting: "Connecting",
  connected: "Connected",
  disconnected: "Disconnected",
};

function shouldShowQueue(run: RunStatePayload): boolean {
  return run.queue.steering.length > 0 || run.queue.followUp.length > 0;
}

export function RunControls({
  connectionStatus,
  clients,
  run,
  lastSettled,
  onStart,
  onAbort,
  onShutdown,
}: RunControlsProps) {
  const [clearQueue, setClearQueue] = useState(false);
  const connected = connectionStatus === "connected";
  const status: RunStatus = run.status;

  return (
    <section className="panel run-controls" aria-label="Run controls" data-testid="run-controls">
      <div className="status-row">
        <span className="badge" data-testid="connection-status">
          Bridge: {CONNECTION_LABEL[connectionStatus]}
          {clients !== null ? ` (${clients} client${clients === 1 ? "" : "s"})` : ""}
        </span>
        <span className="badge" data-testid="agent-status">
          {agentStatusLabel(run, lastSettled)}
        </span>
      </div>

      <div className="run-meta">
        <span>Status: {status}</span>
        {run.model ? <span>Model: {run.model}</span> : null}
        {run.sessionId ? <span>Session: {run.sessionId}</span> : null}
        {run.cwd ? <span>cwd: {run.cwd}</span> : null}
      </div>

      {shouldShowQueue(run) ? (
        <div className="queue" data-testid="queue-status">
          {run.queue.steering.length > 0 ? (
            <p>
              Queued steer: <strong>{run.queue.steering.length}</strong>
            </p>
          ) : null}
          {run.queue.followUp.length > 0 ? (
            <p>
              Queued follow-ups: <strong>{run.queue.followUp.length}</strong>
            </p>
          ) : null}
        </div>
      ) : null}

      {run.lastError ? (
        <p className="error" data-testid="run-error">
          {run.lastError}
        </p>
      ) : null}

      <div className="control-buttons">
        <button
          type="button"
          data-testid="start-button"
          disabled={!connected || status !== "not_started"}
          onClick={onStart}
        >
          Start run
        </button>
        <button
          type="button"
          data-testid="stop-button"
          disabled={!connected || (status !== "ready" && status !== "streaming")}
          onClick={() => onAbort(clearQueue)}
        >
          Stop agent
        </button>
        <label className="checkbox-label">
          <input
            type="checkbox"
            data-testid="clear-queue-checkbox"
            checked={clearQueue}
            onChange={(event) => setClearQueue(event.target.checked)}
          />
          Clear queued messages before stop
        </label>
        <button
          type="button"
          data-testid="shutdown-button"
          disabled={!connected || status === "stopping" || status === "stopped"}
          onClick={onShutdown}
        >
          Shutdown bridge
        </button>
      </div>
    </section>
  );
}
