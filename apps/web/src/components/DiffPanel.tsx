import type {
  WorkflowArtifactSnapshot,
  WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";
import { CopyButton } from "./CopyButton";
import { classifyDiffLine } from "./FinishCard";

export interface DiffPanelProps {
  projection: WorkflowProjectionSnapshot | null;
  artifacts?: Record<string, WorkflowArtifactSnapshot>;
  maxChars?: number;
}

export function DiffPanel({ projection, artifacts = {}, maxChars = 14_000 }: DiffPanelProps) {
  const diffArtifacts = Object.values(artifacts).filter((artifact) => artifact.kind === "diff");
  const latest = [...diffArtifacts].sort((a, b) => a.observedAt.localeCompare(b.observedAt)).at(-1);
  const fallbackMeta = projection?.artifacts.find((artifact) => artifact.kind === "diff");
  if (!latest && !fallbackMeta) {
    return (
      <section className="panel diff-panel" aria-label="Working tree diff" data-testid="diff-panel">
        <h2>Diff</h2>
        <p className="empty" data-testid="diff-empty">
          No working tree diff captured. Diffs are derived with read-only Git commands; no
          checkout/reset/clean is ever run.
        </p>
      </section>
    );
  }
  const diffPath = latest?.path ?? fallbackMeta?.path ?? ".agent-actions-console/git-diff.patch";
  const content = latest?.content ?? null;
  const cap = Math.max(1, Math.min(maxChars, 24_000));
  const truncatedByUi = content !== null && content.length > cap;
  const shown = content !== null ? (truncatedByUi ? content.slice(0, cap) : content) : "";
  const branch = latest?.gitRef?.branch ?? projection?.finish.branch ?? null;
  const commit = latest?.gitRef?.commit ?? projection?.finish.commit ?? null;
  const binary = latest?.binary === true;
  const truncated = truncatedByUi || latest?.truncated === true;

  return (
    <section className="panel diff-panel" aria-label="Working tree diff" data-testid="diff-panel">
      <h2>Diff</h2>
      <div className="diff-meta">
        <div className="diff-path-row">
          <code className="diff-path" data-testid="diff-path">
            {diffPath}
          </code>
          <CopyButton
            value={diffPath}
            label={`Copy diff path ${diffPath}`}
            copiedLabel="Copied diff path"
            testId="diff-path-copy"
          />
        </div>
        {branch || commit || latest?.synthetic ? (
          <div className="diff-meta-chips muted">
            {branch ? <span className="diff-meta-chip">branch {branch}</span> : null}
            {commit ? (
              <span className="diff-meta-chip tabular-nums">commit {commit.slice(0, 12)}</span>
            ) : null}
            {latest?.synthetic ? (
              <span className="evidence-badge evidence-observed">observed (read-only Git)</span>
            ) : null}
          </div>
        ) : null}
      </div>
      {binary ? (
        <p className="warning-banner" data-testid="diff-binary">
          Binary changes detected; diff text is shown as plain text only.
        </p>
      ) : null}
      {content !== null && content.trim().length === 0 ? (
        <p className="empty" data-testid="diff-empty-content">
          No working tree changes.
        </p>
      ) : shown.length > 0 ? (
        <pre className="diff-content" data-testid="diff-content">
          <span className="diff-lines">
            {shown.split(/\r?\n/).map((line, index) => {
              const kind = classifyDiffLine(line);
              return (
                <span
                  key={index}
                  className={`diff-line diff-line-${kind}`}
                  data-diff-line={kind}
                >
                  {line}
                </span>
              );
            })}
          </span>
        </pre>
      ) : (
        <p className="empty" data-testid="diff-empty-content">
          Diff content unavailable.
        </p>
      )}
      {truncated ? (
        <p className="warning-banner" data-testid="diff-truncated">
          Diff capped for display ({shown.length} of {content?.length ?? latest?.bytes ?? 0}{" "}
          characters). Full diff is not executed or applied.
        </p>
      ) : null}
    </section>
  );
}
