import { useState, type ReactElement } from "react";
import type { CheckpointSummary, SupervisionPolicy } from "@agent-actions-console/protocol";
import { CopyButton } from "./CopyButton";
import { Lock, Pause, Play, ShieldCheck } from "./Icons";

export interface CheckpointCardProps {
  checkpoint: CheckpointSummary;
  status?: string | null;
  supervisionPolicy?: SupervisionPolicy;
  canResume?: boolean;
  onResume?: (pendingAnswer?: string) => Promise<void>;
}

function shortSha(sha: string): string {
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

export function CheckpointCard({
  checkpoint,
  status,
  supervisionPolicy,
  canResume = false,
  onResume,
}: CheckpointCardProps): ReactElement {
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const available = status === "available";

  const handleResume = async (): Promise<void> => {
    if (busy || !available || !canResume || onResume === undefined) return;
    setBusy(true);
    setError(null);
    try {
      const trimmed = answer.trim();
      await onResume(trimmed.length > 0 ? answer : undefined);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Unable to resume checkpoint");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="panel checkpoint-card"
      aria-label="Checkpoint"
      data-testid="checkpoint-card"
    >
      <header className="checkpoint-header">
        <div className="checkpoint-title-group">
          <span className="card-icon-chip card-icon-paused" aria-hidden="true">
            <Pause size={15} />
          </span>
          <div>
            <h2>Checkpoint</h2>
            <p className="muted checkpoint-subtitle">Safe-boundary snapshot (idle agent_settled)</p>
          </div>
        </div>
        <span className="badge badge-paused checkpoint-status-pill" data-testid="checkpoint-status">
          {status ?? "unknown"}
        </span>
      </header>

      <dl className="checkpoint-meta">
        <div className="checkpoint-meta-item checkpoint-meta-item-wide">
          <dt>Checkpoint</dt>
          <dd className="checkpoint-id-cell">
            <code className="checkpoint-mono" data-testid="checkpoint-id">
              {checkpoint.checkpointId}
            </code>
            <CopyButton
              value={checkpoint.checkpointId}
              label="Copy checkpoint ID"
              testId="copy-checkpoint-id"
            />
          </dd>
        </div>

        <div className="checkpoint-meta-item checkpoint-meta-item-wide">
          <dt>Source run</dt>
          <dd>
            <code className="checkpoint-mono">{checkpoint.sourceRunId}</code>
          </dd>
        </div>

        <div className="checkpoint-meta-item">
          <dt>Repository</dt>
          <dd>
            {checkpoint.repository
              ? `${checkpoint.repository.owner}/${checkpoint.repository.name} (#${checkpoint.repository.id})`
              : "unknown"}
          </dd>
        </div>

        <div className="checkpoint-meta-item">
          <dt>Branch</dt>
          <dd>
            <code className="checkpoint-mono">{checkpoint.branch}</code>
          </dd>
        </div>

        <div className="checkpoint-meta-item">
          <dt>Base / head</dt>
          <dd>
            <code className="checkpoint-mono">{shortSha(checkpoint.baseSha)}</code>
            {" → "}
            <code className="checkpoint-mono">{shortSha(checkpoint.headSha)}</code>
          </dd>
        </div>

        <div className="checkpoint-meta-item">
          <dt>Reason</dt>
          <dd>{checkpoint.reason}</dd>
        </div>

        <div className="checkpoint-meta-item checkpoint-meta-item-wide">
          <dt>Session</dt>
          <dd className="tabular-nums">
            <code className="checkpoint-mono">{checkpoint.sessionId ?? "unknown"}</code>
            {checkpoint.sessionLeafId ? (
              <>
                {" · leaf "}
                <code className="checkpoint-mono">{checkpoint.sessionLeafId}</code>
              </>
            ) : null}
            {` · ${checkpoint.messageCount} messages`}
          </dd>
        </div>

        <div className="checkpoint-meta-item checkpoint-meta-item-wide">
          <dt>Workspace</dt>
          <dd className="tabular-nums">
            committed changes: <strong>{checkpoint.committedChanges ? "yes" : "no"}</strong> ·
            tracked changes: <strong>{checkpoint.trackedChanges ? "yes" : "no"}</strong> ·
            untracked files: <strong>{checkpoint.untrackedFiles}</strong>
          </dd>
        </div>

        <div className="checkpoint-meta-item checkpoint-meta-item-wide">
          <dt>Versions</dt>
          <dd>
            bridge <code>{checkpoint.versions.bridge}</code> · pi{" "}
            <code>{checkpoint.versions.pi ?? "not reported"}</code> · superpowers{" "}
            <code>{checkpoint.versions.superpowers ?? "not reported"}</code> · companion{" "}
            <code>{checkpoint.versions.companion ?? "not reported"}</code>
          </dd>
        </div>

        <div className="checkpoint-meta-item checkpoint-meta-item-wide">
          <dt>Artifacts</dt>
          <dd className="checkpoint-artifacts-cell" data-testid="checkpoint-artifacts">
            <Lock size={12} className="checkpoint-inline-icon" />
            <span>
              {checkpoint.artifacts.length} encrypted artifact
              {checkpoint.artifacts.length === 1 ? "" : "s"} (private store; session JSONL is not
              shown in browser history)
            </span>
          </dd>
        </div>

        <div className="checkpoint-meta-item">
          <dt>Lineage</dt>
          <dd data-testid="checkpoint-lineage">
            {checkpoint.lineage.length === 0 ? "initial run" : checkpoint.lineage.join(" → ")}
          </dd>
        </div>

        <div className="checkpoint-meta-item">
          <dt>Created</dt>
          <dd className="tabular-nums">{checkpoint.createdAt}</dd>
        </div>
      </dl>

      {checkpoint.pendingQuestion !== null ? (
        <div className="checkpoint-question">
          <h3 className="card-section-label">Settled assistant message / question</h3>
          <pre data-testid="checkpoint-pending-question">{checkpoint.pendingQuestion}</pre>
        </div>
      ) : null}

      <div className="checkpoint-safety-note">
        <ShieldCheck size={15} className="checkpoint-safety-icon" />
        <p className="muted">
          Resume creates a new run. Select <strong>Start run</strong> when the runner connects to restore
          the saved work and conversation. The optional answer is sent once after verification.
          {supervisionPolicy === "factory_v1" ? (
            <> Factory supervision requires fresh approvals and verification in the new run.</>
          ) : null} Previous commands, pushes and PR creation are never replayed.
        </p>
      </div>

      <div className="checkpoint-answer-field">
        <label htmlFor="checkpoint-answer">
          Settled answer to deliver once on resume (optional)
        </label>
        <textarea
          id="checkpoint-answer"
          className="checkpoint-textarea"
          data-testid="checkpoint-answer"
          value={answer}
          onChange={(event) => setAnswer(event.target.value)}
          disabled={busy || !available || !canResume}
          placeholder="Optional plain-text answer to deliver once after restore verification…"
          rows={3}
          maxLength={32000}
        />
      </div>

      {error ? (
        <p className="error" role="alert" data-testid="checkpoint-resume-error">
          {error}
        </p>
      ) : null}

      <div className="checkpoint-actions">
        <button
          type="button"
          className="primary-button checkpoint-resume-btn"
          data-testid="checkpoint-resume-button"
          disabled={busy || !available || !canResume || onResume === undefined}
          onClick={() => void handleResume()}
          title={
            !available ? "This checkpoint is no longer available" : canResume
              ? "Dispatch a fixed resume workflow from this checkpoint"
              : "Resume requires an admin role on this repository"
          }
        >
          <Play size={14} />
          <span>{busy ? "Dispatching resume…" : "Resume from checkpoint"}</span>
        </button>
        {!canResume ? (
          <span className="muted checkpoint-role-note">Admin role required to resume</span>
        ) : null}
      </div>
    </section>
  );
}
