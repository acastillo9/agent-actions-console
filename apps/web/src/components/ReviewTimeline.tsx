import type {
  FindingSeverity,
  WorkflowArtifactSnapshot,
  WorkflowFindingStatus,
  WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";

export interface ReviewTimelineProps {
  projection: WorkflowProjectionSnapshot | null;
  artifacts?: Record<string, WorkflowArtifactSnapshot>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function findingStatusBadgeClass(status: WorkflowFindingStatus): string {
  switch (status) {
    case "ruled":
      return "badge finding-status-badge finding-status-ruled";
    case "parked":
      return "badge badge-warning finding-status-badge finding-status-parked";
    case "deferred":
      return "badge finding-status-badge finding-status-deferred";
    case "open":
      return "badge badge-danger finding-status-badge finding-status-open";
    case "resolved":
      return "badge badge-success finding-status-badge finding-status-resolved";
    case "unknown":
      return "badge finding-status-badge finding-status-unknown";
  }
}

function findingSeverityBadgeClass(severity: FindingSeverity): string {
  switch (severity) {
    case "critical":
      return "badge badge-danger finding-severity-badge finding-severity-critical";
    case "important":
      return "badge badge-warning finding-severity-badge finding-severity-important";
    case "minor":
      return "badge badge-info finding-severity-badge finding-severity-minor";
    case "unknown":
      return "badge finding-severity-badge finding-severity-unknown";
  }
}

export function ReviewTimeline({ projection, artifacts = {} }: ReviewTimelineProps) {
  const findings = projection?.findings ?? [];
  const reviewArtifacts = Object.values(artifacts).filter(
    (artifact) => artifact.kind === "review" || artifact.kind === "test",
  );
  return (
    <section
      className="panel review-timeline"
      aria-label="Review timeline"
      data-testid="review-timeline"
    >
      <h2>Review timeline</h2>
      {findings.length === 0 && reviewArtifacts.length === 0 ? (
        <p className="empty" data-testid="review-empty">
          No review findings or review artifacts yet.
        </p>
      ) : null}
      {findings.length > 0 ? (
        <ul className="finding-list">
          {findings.map((finding) => (
            <li
              key={finding.id}
              className={`finding-item finding-${finding.status}`}
              data-testid="review-finding"
              data-status={finding.status}
              data-source={finding.source}
            >
              <div className="finding-header">
                <span
                  className={findingStatusBadgeClass(finding.status)}
                  data-testid="review-finding-status"
                >
                  {finding.status}
                </span>
                {finding.severity ? (
                  <span
                    className={findingSeverityBadgeClass(finding.severity)}
                    data-testid="review-finding-severity"
                  >
                    {finding.severity}
                  </span>
                ) : null}
                <span
                  className={`evidence-badge evidence-${finding.source}`}
                  data-testid="review-finding-source"
                >
                  {finding.source}
                </span>
              </div>
              <p className="finding-summary" data-testid="review-finding-summary">
                {finding.summary}
              </p>
              {finding.artifactPath ? (
                <p className="muted finding-artifact">
                  <code>
                    {finding.artifactPath}
                    {finding.line !== undefined ? `:${finding.line}` : ""}
                  </code>
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {reviewArtifacts.length > 0 ? (
        <div className="review-artifacts" data-testid="review-artifacts">
          <div className="review-section-heading">
            <h3>Review/test artifacts</h3>
            <span className="badge tabular-nums">{reviewArtifacts.length}</span>
          </div>
          <ul className="review-artifact-list">
            {reviewArtifacts.map((artifact) => (
              <li
                key={artifact.path}
                className="review-artifact-item"
                data-testid="review-artifact"
                data-kind={artifact.kind}
                data-truncated={artifact.truncated ? "true" : "false"}
              >
                <span className={`badge artifact-kind-badge artifact-kind-${artifact.kind}`}>
                  {artifact.kind}
                </span>
                <code className="review-artifact-path">{artifact.path}</code>
                <span className="muted review-artifact-meta tabular-nums">
                  {formatBytes(artifact.bytes)}
                  {artifact.truncated ? " · truncated" : ""}
                  {artifact.binary ? " · binary" : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {projection && projection.finish.parked.length > 0 ? (
        <div className="review-summary-box review-summary-parked" data-testid="review-parked">
          <div className="review-section-heading">
            <h3>Parked findings</h3>
            <span className="badge badge-warning tabular-nums">
              {projection.finish.parked.length}
            </span>
          </div>
          <ul>
            {projection.finish.parked.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {projection && projection.finish.deferred.length > 0 ? (
        <div className="review-summary-box review-summary-deferred" data-testid="review-deferred">
          <div className="review-section-heading">
            <h3>Deferred minors</h3>
            <span className="badge tabular-nums">{projection.finish.deferred.length}</span>
          </div>
          <ul>
            {projection.finish.deferred.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
