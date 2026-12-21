import type { WorkflowProjectionSnapshot } from "@agent-actions-console/protocol";
import type { ConnectionStatus } from "../state/run";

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
}: RunHeaderProps) {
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

  return (
    <section className="panel run-header" aria-label="Run overview" data-testid="run-header">
      <div className="run-header-grid">
        <div>
          <span className="header-label">Repository</span>
          <strong data-testid="run-header-repo">
            {repository ? `${repository.owner}/${repository.name}` : "Local bridge"}
          </strong>
        </div>
        <div>
          <span className="header-label">Run</span>
          <code data-testid="run-header-run-id">{runId ?? "not assigned"}</code>
          {status ? (
            <span className="badge" data-testid="run-header-status" data-status={status}>
              {status}
            </span>
          ) : null}
        </div>
        <div>
          <span className="header-label">Ref / commit</span>
          <span data-testid="run-header-ref">
            {refName ?? "—"} @ {shortSha(sha)}
          </span>
        </div>
        <div>
          <span className="header-label">Workflow phase</span>
          <strong data-testid="run-header-phase" data-phase={phase}>
            {phase}
          </strong>{" "}
          <span
            className={`evidence-badge evidence-${phaseSource}`}
            data-testid="run-header-evidence"
            data-source={phaseSource}
          >
            {phaseSource}
          </span>
        </div>
        <div>
          <span className="header-label">Runner / connection</span>
          <span data-testid="run-header-runner" data-connected={connectionStatus}>
            {connectionLabel}: {runnerText}
          </span>
        </div>
        <div>
          <span className="header-label">Model / mode</span>
          <span data-testid="run-header-model">{model ?? "not reported"}</span>{" "}
          <span className="badge" data-testid="run-header-mode">
            {mode}
          </span>
        </div>
        <div>
          <span className="header-label">Elapsed</span>
          <span data-testid="run-header-elapsed">
            {formatElapsed(startedAt, createdAt, endedAt, nowMs)}
          </span>
        </div>
        <div>
          <span className="header-label">Cost</span>
          <span data-testid="run-header-cost">{costText}</span>
        </div>
      </div>
    </section>
  );
}
