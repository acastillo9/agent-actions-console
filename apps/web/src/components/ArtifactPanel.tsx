import { useMemo, useState } from "react";
import type {
  WorkflowArtifactMetadata,
  WorkflowArtifactSnapshot,
  WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";
import { MarkdownArtifact } from "./MarkdownArtifact";

export interface ArtifactPanelProps {
  projection: WorkflowProjectionSnapshot | null;
  artifacts: Record<string, WorkflowArtifactSnapshot>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function ArtifactPanel({ projection, artifacts }: ArtifactPanelProps) {
  const entries = useMemo(() => {
    const metadata = new Map<string, WorkflowArtifactMetadata>();
    for (const artifact of projection?.artifacts ?? []) metadata.set(artifact.path, artifact);
    for (const snapshot of Object.values(artifacts)) {
      if (!metadata.has(snapshot.path)) {
        metadata.set(snapshot.path, {
          path: snapshot.path,
          kind: snapshot.kind,
          revision: snapshot.revision,
          sha256: snapshot.sha256,
          bytes: snapshot.bytes,
          truncated: snapshot.truncated,
          binary: snapshot.binary,
          ...(snapshot.limitReason !== undefined ? { limitReason: snapshot.limitReason } : {}),
        });
      }
    }
    return [...metadata.values()].sort((a, b) => a.path.localeCompare(b.path));
  }, [projection, artifacts]);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const effectivePath =
    selectedPath !== null && entries.some((entry) => entry.path === selectedPath)
      ? selectedPath
      : (entries[0]?.path ?? null);
  const selectedSnapshot = effectivePath !== null ? artifacts[effectivePath] ?? null : null;
  const omitted = projection?.artifactLimit?.omitted ?? 0;

  return (
    <section className="panel artifact-panel" aria-label="Artifacts" data-testid="artifact-panel">
      <h2>Design, plans, reviews &amp; diffs</h2>
      {omitted > 0 ? (
        <p className="warning-banner" data-testid="artifact-limit-notice">
          {omitted} additional artifact{omitted === 1 ? "" : "s"} omitted by the{" "}
          {projection?.artifactLimit?.limit ?? 0}-artifact limit.
        </p>
      ) : null}
      {entries.length === 0 ? (
        <p className="empty" data-testid="artifact-empty">
          No Superpowers artifacts observed yet. Only known spec/plan/SDD locations and generated
          read-only diff views are exposed.
        </p>
      ) : (
        <div className="artifact-layout">
          <ul className="artifact-list" data-testid="artifact-list">
            {entries.map((entry) => {
              const active = entry.path === effectivePath;
              return (
                <li key={entry.path}>
                  <button
                    type="button"
                    className={`artifact-item${active ? " artifact-item-active" : ""}`}
                    data-testid="artifact-item"
                    data-path={entry.path}
                    data-kind={entry.kind}
                    aria-pressed={active}
                    onClick={() => setSelectedPath(entry.path)}
                  >
                    <span className="artifact-item-main">
                      <span
                        className={`badge artifact-kind-badge artifact-kind-${entry.kind}`}
                        data-testid="artifact-kind"
                      >
                        {entry.kind}
                      </span>
                      <code className="artifact-item-path" data-testid="artifact-path">
                        {entry.path}
                      </code>
                    </span>
                    <span className="muted artifact-meta tabular-nums">
                      <span>{formatBytes(entry.bytes)}</span>
                      <span aria-hidden="true">·</span>
                      <span>rev {entry.revision.slice(0, 10)}</span>
                      {entry.truncated ? (
                        <span className="artifact-flag artifact-flag-warning">truncated</span>
                      ) : null}
                      {entry.binary ? (
                        <span className="artifact-flag artifact-flag-danger">binary</span>
                      ) : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          <MarkdownArtifact artifact={selectedSnapshot} />
        </div>
      )}
    </section>
  );
}
