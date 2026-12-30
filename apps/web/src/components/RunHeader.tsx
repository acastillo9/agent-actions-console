import { useEffect, useState, type ReactElement } from "react";
import type { WorkflowProjectionSnapshot } from "@agent-actions-console/protocol";
import type { ConnectionStatus } from "../state/run";
import { CopyButton } from "./CopyButton";

export interface RunHeaderInfo {
  runId?: string | null;
  repository?: { owner: string; name: string } | null;
  refName?: string | null;
  sha?: string | null;
  createdAt?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  status?: string | null;
  model?: string | null;
  executionMode?: string | null;
  costUsd?: number | null;
  runnerConnected?: boolean | null;
  nowMs?: number;
}

export interface RunHeaderProps extends RunHeaderInfo {
  connectionStatus: ConnectionStatus;
  connectionLabel?: string;
  runnerConnected?: boolean | null;
  projection: WorkflowProjectionSnapshot | null;
  nowMs?: number;
}

function shortSha(sha: string | null | undefined): string {
  if (!sha) return "—";
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

function statusBadgeTone(status: string | null | undefined): string {
  switch (status) {
    case "completed":
      return "badge-success";
    case "failed":
    case "disconnected":
      return "badge-danger";
    case "waiting_for_input":
    case "stopping":
      return "badge-warning";
    case "checkpointed":
      return "badge-paused";
    case "queued":
    case "runner_connecting":
    case "ready":
    case "running":
    case "starting":
    case "streaming":
      return "badge-info";
    default:
      return "";
  }
}

function formatElapsed(
  startedAt: string | null | undefined,
  createdAt: string | null | undefined,
  endedAt: string | null | undefined,
  nowMs: number | undefined,
): string {
  const startRaw = startedAt ?? createdAt ?? null;
  if (startRaw === null) return "Not started";
  const startMs = Date.parse(startRaw);
  if (Number.isNaN(startMs)) return "Unknown";
  const endMs = endedAt ? Date.parse(endedAt) : (nowMs ?? Date.now());
  if (Number.isNaN(endMs)) return "Unknown";
  const seconds = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

export function RunHeader({
  runId,
  repository,
  refName,
  sha,
  createdAt,
  startedAt,
  endedAt,
  status,
  model,
  executionMode,
  costUsd,
  connectionStatus,
  connectionLabel = "Control plane",
  runnerConnected,
  projection,
  nowMs,
}: RunHeaderProps): ReactElement {
  const startRaw = startedAt ?? createdAt ?? null;
  const hasValidStart = startRaw !== null && !Number.isNaN(Date.parse(startRaw));
  const shouldTick =
    hasValidStart && (endedAt === null || endedAt === undefined) && nowMs === undefined;

  const [tickNowMs, setTickNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!shouldTick) return;
    setTickNowMs(Date.now());
    const intervalId = window.setInterval(() => {
      setTickNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(intervalId);
  }, [shouldTick]);

  const effectiveNowMs = nowMs ?? (shouldTick ? tickNowMs : undefined);

  const phase = projection?.currentPhase ?? "unknown";
  const phaseSource = projection?.currentPhaseSource ?? "unknown";
  const mode = executionMode ?? projection?.execution.selectedMode ?? "inline";
  const costText =
    typeof costUsd === "number" && Number.isFinite(costUsd)
      ? `$${costUsd.toFixed(4)}`
      : "not reported";
  const runnerText =
    runnerConnected === false
      ? "runner not connected"
      : connectionStatus === "connected"
        ? "connected"
        : connectionStatus;
  const runnerDotClass =
    runnerConnected === false || connectionStatus === "disconnected"
      ? "status-dot status-dot-offline"
      : connectionStatus === "connecting"
        ? "status-dot status-dot-warning"
        : "status-dot status-dot-live";
  const statusTone = statusBadgeTone(status);
  const hasRunId = typeof runId === "string" && runId.length > 0;
  const hasSha = typeof sha === "string" && sha.length > 0;

  return (
    <section
      className="panel run-header run-header-ribbon"
      aria-label="Run overview"
      data-testid="run-header"
    >
      <div className="run-header-grid">
        <div className="run-header-cell">
          <span className="header-label">Repository</span>
          <div className="run-header-value">
            <strong className="run-header-repo" data-testid="run-header-repo">
              {repository ? `${repository.owner}/${repository.name}` : "Local bridge"}
            </strong>
          </div>
        </div>

        <div className="run-header-cell">
          <span className="header-label">Run</span>
          <div className="run-header-value">
            <code className="run-header-mono" data-testid="run-header-run-id">
              {runId ?? "not assigned"}
            </code>
            {hasRunId ? (
              <CopyButton value={runId} label="Copy run ID" testId="copy-run-id" />
            ) : null}
            {status ? (
              <span
                className={`badge run-header-pill${statusTone ? ` ${statusTone}` : ""}`}
                data-testid="run-header-status"
                data-status={status}
              >
                {status}
              </span>
            ) : null}
          </div>
        </div>

        <div className="run-header-cell">
          <span className="header-label">Ref / commit</span>
          <div className="run-header-value">
            <span className="run-header-mono" data-testid="run-header-ref">
              {refName ?? "—"} @ {shortSha(sha)}
            </span>
            {hasSha ? (
              <CopyButton value={sha} label="Copy commit SHA" testId="copy-commit-sha" />
            ) : null}
          </div>
        </div>

        <div className="run-header-cell">
          <span className="header-label">Workflow phase</span>
          <div className="run-header-value">
            <strong className="run-header-phase" data-testid="run-header-phase" data-phase={phase}>
              {phase}
            </strong>
            <span
              className={`evidence-badge evidence-${phaseSource}`}
              data-testid="run-header-evidence"
              data-source={phaseSource}
            >
              {phaseSource}
            </span>
          </div>
        </div>

        <div className="run-header-cell">
          <span className="header-label">Runner / connection</span>
          <div className="run-header-value">
            <span className={runnerDotClass} aria-hidden="true" />
            <span data-testid="run-header-runner" data-connected={connectionStatus}>
              {connectionLabel}: {runnerText}
            </span>
          </div>
        </div>

        <div className="run-header-cell">
          <span className="header-label">Model / mode</span>
          <div className="run-header-value">
            <span className="run-header-model-pill" data-testid="run-header-model">
              {model ?? "not reported"}
            </span>
            <span className="badge run-header-pill" data-testid="run-header-mode">
              {mode}
            </span>
          </div>
        </div>

        <div className="run-header-cell run-header-cell-metric">
          <span className="header-label">Elapsed</span>
          <div className="run-header-value">
            <span
              className="run-header-metric tabular-nums"
              data-testid="run-header-elapsed"
            >
              {formatElapsed(startedAt, createdAt, endedAt, effectiveNowMs)}
            </span>
          </div>
        </div>

        <div className="run-header-cell run-header-cell-metric">
          <span className="header-label">Cost</span>
          <div className="run-header-value">
            <span className="run-header-metric tabular-nums" data-testid="run-header-cost">
              {costText}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
