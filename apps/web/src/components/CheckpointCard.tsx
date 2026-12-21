import { useState } from "react";
import type { CheckpointSummary } from "@agent-actions-console/protocol";

export interface CheckpointCardProps {
  checkpoint: CheckpointSummary;
  status?: string | null;
  canResume?: boolean;
  onResume?: (pendingAnswer?: string) => Promise<void>;
}

function shortSha(sha: string): string {
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

export function CheckpointCard({
  checkpoint,
  status,
  canResume = false,
  onResume,
}: CheckpointCardProps) {
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleResume = async (): Promise<void> => {
    if (busy || !canResume || onResume === undefined) return;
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
    <section className="panel checkpoint-card" aria-label="Checkpoint" data-testid="checkpoint-card">
      <div className="checkpoint-header">
        <h2>Checkpoint</h2>
        <span className="badge" data-testid="checkpoint-status">
          {status ?? "available"}
        </span>
      </div>
      <dl className="checkpoint-meta">
        <dt>Checkpoint</dt>
        <dd data-testid="checkpoint-id">{checkpoint.checkpointId}</dd>
        <dt>Source run</dt>
        <dd>{checkpoint.sourceRunId}</dd>
        <dt>Repository</dt>
        <dd>
          {checkpoint.repository
            ? `${checkpoint.repository.owner}/${checkpoint.repository.name} (#${checkpoint.repository.id})`
            : "unknown"}
        </dd>
        <dt>Branch</dt>
        <dd>{checkpoint.branch}</dd>
        <dt>Base / head</dt>
        <dd>
          {shortSha(checkpoint.baseSha)} → {shortSha(checkpoint.headSha)}
        </dd>
        <dt>Session</dt>
        <dd>
          {checkpoint.sessionId ?? "unknown"}
          {checkpoint.sessionLeafId ? ` · leaf ${checkpoint.sessionLeafId}` : ""}
          {` · ${checkpoint.messageCount} messages`}
        </dd>
        <dt>Workspace</dt>
        <dd>
          committed changes: {checkpoint.committedChanges ? "yes" : "no"} · tracked changes:{" "}
          {checkpoint.trackedChanges ? "yes" : "no"} · untracked files: {checkpoint.untrackedFiles}
        </dd>
        <dt>Versions</dt>
        <dd>
          bridge {checkpoint.versions.bridge} · pi {checkpoint.versions.pi ?? "not reported"} ·
          superpowers {checkpoint.versions.superpowers ?? "not reported"} · companion{" "}
          {checkpoint.versions.companion ?? "not reported"}
        </dd>
        <dt>Artifacts</dt>
        <dd data-testid="checkpoint-artifacts">
          {checkpoint.artifacts.length} encrypted artifact
          {checkpoint.artifacts.length === 1 ? "" : "s"} (private store; session JSONL is not shown
          in browser history)
        </dd>
        <dt>Lineage</dt>
        <dd data-testid="checkpoint-lineage">
          {checkpoint.lineage.length === 0 ? "initial run" : checkpoint.lineage.join(" → ")}
        </dd>
        <dt>Reason</dt>
        <dd>{checkpoint.reason}</dd>
        <dt>Created</dt>
        <dd>{checkpoint.createdAt}</dd>
      </dl>
      {checkpoint.pendingQuestion !== null ? (
        <div className="checkpoint-question">
          <h3>Settled assistant message / question</h3>
          <pre data-testid="checkpoint-pending-question">{checkpoint.pendingQuestion}</pre>
        </div>
      ) : null}
      <p className="muted">
        Resuming creates a new run from an encrypted checkpoint at an idle agent_settled boundary.
        In-flight tools, subagents, commands, and blocking dialogs are never restored; nothing is
        auto-approved, auto-merged, or auto-pushed, and prior push/PR side effects are not repeated.
        An optional plain-text answer is delivered once after restore verification.
      </p>
      <label htmlFor="checkpoint-answer">Settled answer to deliver once on resume (optional)</label>
      <textarea
        id="checkpoint-answer"
        data-testid="checkpoint-answer"
        value={answer}
        onChange={(event) => setAnswer(event.target.value)}
        disabled={busy || !canResume}
        rows={2}
        maxLength={32000}
      />
      {error ? (
        <p className="error" role="alert" data-testid="checkpoint-resume-error">
          {error}
        </p>
      ) : null}
      <button
        type="button"
        data-testid="checkpoint-resume-button"
        disabled={busy || !canResume || onResume === undefined}
        onClick={() => void handleResume()}
        title={
          canResume
            ? "Dispatch a fixed resume workflow from this checkpoint"
            : "Resume requires an admin role on this repository"
        }
      >
        {busy ? "Dispatching resume…" : "Resume from checkpoint"}
      </button>
    </section>
  );
}
