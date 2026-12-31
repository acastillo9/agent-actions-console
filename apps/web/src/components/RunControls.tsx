import { useState, type ReactElement } from "react";
import type { RunStatePayload, RunStatus } from "@agent-actions-console/protocol";
import type { ConnectionStatus } from "../state/run";
import { Play, Square } from "./Icons";

export interface RunControlsProps {
  connectionStatus: ConnectionStatus;
  clients: number | null;
  run: RunStatePayload;
  lastSettled: { aborted: boolean; timestamp: string } | null;
  connectionLabel?: string;
  shutdownLabel?: string;
  shutdownDisabled?: boolean;
  shutdownDescriptionId?: string;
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

function agentStatusTone(run: RunStatePayload, lastSettled: { aborted: boolean } | null): string {
  switch (run.status) {
    case "streaming":
    case "starting":
      return "badge-info";
    case "ready":
      return lastSettled?.aborted ? "badge-warning" : "badge-success";
    case "stopping":
      return "badge-warning";
    case "failed":
      return "badge-danger";
    case "not_started":
    case "stopped":
      return "";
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
  connectionLabel = "Bridge",
  shutdownLabel = "Shutdown bridge",
  shutdownDisabled = false,
  shutdownDescriptionId,
  onStart,
  onAbort,
  onShutdown,
}: RunControlsProps): ReactElement {
  const [clearQueue, setClearQueue] = useState(false);
  const connected = connectionStatus === "connected";
  const status: RunStatus = run.status;
  const queuedTotal = run.queue.steering.length + run.queue.followUp.length;
  const canStop = connected && status === "streaming";
  const isStreaming = status === "streaming" || status === "starting";
  const agentTone = agentStatusTone(run, lastSettled);
  const hasInlineDetails = shouldShowQueue(run) || Boolean(run.lastError);

  const connectionDotClass =
    connectionStatus === "connected"
      ? "status-dot status-dot-live"
      : connectionStatus === "connecting"
        ? "status-dot status-dot-warning"
        : "status-dot status-dot-offline";

  const agentDotClass = isStreaming
    ? "status-dot status-dot-pulsing"
    : status === "ready" && !lastSettled?.aborted
      ? "status-dot status-dot-live"
      : status === "failed"
        ? "status-dot status-dot-offline"
        : status === "stopping" || (status === "ready" && lastSettled?.aborted)
          ? "status-dot status-dot-warning"
          : "status-dot";

  return (
    <section className="run-controls" aria-label="Run controls" data-testid="run-controls">
      <div className="run-controls-primary">
        <div className="status-row">
          <span
            className={`badge run-control-pill run-control-connection-${connectionStatus}`}
            data-testid="connection-status"
            data-connection={connectionStatus}
          >
            <span className={connectionDotClass} aria-hidden="true" />
            <span>
              {connectionLabel}: {CONNECTION_LABEL[connectionStatus]}
              {clients !== null ? ` (${clients} client${clients === 1 ? "" : "s"})` : ""}
            </span>
          </span>
          <span
            className={`badge run-control-pill${agentTone ? ` ${agentTone}` : ""}`}
            data-testid="agent-status"
            data-agent-status={status}
            data-streaming={isStreaming ? "true" : "false"}
          >
            <span className={agentDotClass} aria-hidden="true" />
            <span>{agentStatusLabel(run, lastSettled)}</span>
          </span>
        </div>

        <div className="control-buttons">
          <button
            type="button"
            className="btn-primary workspace-control-btn"
            data-testid="start-button"
            disabled={!connected || status !== "not_started"}
            onClick={onStart}
          >
            <Play size={13} />
            <span>Start run</span>
          </button>
          <button
            type="button"
            className="btn-danger-outline workspace-control-btn"
            data-testid="stop-button"
            disabled={!canStop}
            title={canStop ? "Abort the active run" : "No active run to stop"}
            onClick={() => onAbort(clearQueue)}
          >
            <Square size={12} />
            <span>Stop agent</span>
          </button>
          <label
            className={`checkbox-label checkbox-pill${canStop ? "" : " checkbox-label-disabled"}`}
            title={
              canStop
                ? "When checked, Stop agent sends clear_queue before aborting the active run"
                : "Available while the agent is streaming"
            }
          >
            <input
              type="checkbox"
              data-testid="clear-queue-checkbox"
              checked={clearQueue}
              disabled={!canStop}
              onChange={(event) => setClearQueue(event.target.checked)}
            />
            <span>Clear queue</span>
            {queuedTotal > 0 ? (
              <span className="queue-count-badge" data-testid="clear-queue-count">
                {queuedTotal}
              </span>
            ) : null}
          </label>
          <button
            type="button"
            className="btn-secondary workspace-control-btn"
            data-testid="shutdown-button"
            disabled={!connected || shutdownDisabled || status === "stopping" || status === "stopped"}
            aria-describedby={shutdownDescriptionId}
            onClick={onShutdown}
          >
            {shutdownLabel}
          </button>
        </div>
      </div>

      {hasInlineDetails ? (
        <div className="run-controls-inline-meta">
          {shouldShowQueue(run) ? (
            <div className="queue run-controls-queue" data-testid="queue-status">
              {run.queue.steering.length > 0 ? (
                <span className="run-queue-chip">
                  Queued steer: <strong>{run.queue.steering.length}</strong>
                </span>
              ) : null}
              {run.queue.followUp.length > 0 ? (
                <span className="run-queue-chip">
                  Queued follow-ups: <strong>{run.queue.followUp.length}</strong>
                </span>
              ) : null}
            </div>
          ) : null}

          {run.lastError ? (
            <p className="error run-controls-error" role="alert" data-testid="run-error">
              {run.lastError}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
