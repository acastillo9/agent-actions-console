import type {
  WorkflowArtifactSnapshot,
  WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";

export interface ReviewTimelineProps {
  projection: WorkflowProjectionSnapshot | null;
  artifacts?: Record<string, WorkflowArtifactSnapshot>;
}

export function ReviewTimeline({ projection, artifacts = {} }: ReviewTimelineProps) {
  const findings = projection?.findings ?? [];
  const reviewArtifacts = Object.values(artifacts).filter(
    (artifact) => artifact.kind === "review" || artifact.kind === "test",
  );
  return (
    <section className="panel review-timeline" aria-label="Review timeline" data-testid="review-timeline">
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
                <span className="badge" data-testid="review-finding-status">
                  {finding.status}
                </span>
                {finding.severity ? (
                  <span className="badge" data-testid="review-finding-severity">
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
              <p data-testid="review-finding-summary">{finding.summary}</p>
              {finding.artifactPath ? (
                <p className="muted">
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
          <h3>Review/test artifacts</h3>
          <ul>
            {reviewArtifacts.map((artifact) => (
              <li
                key={artifact.path}
                data-testid="review-artifact"
                data-kind={artifact.kind}
                data-truncated={artifact.truncated ? "true" : "false"}
              >
                <span className="badge">{artifact.kind}</span> <code>{artifact.path}</code>{" "}
                <span className="muted">
                  ({artifact.bytes} B{artifact.truncated ? ", truncated" : ""}
                  {artifact.binary ? ", binary" : ""})
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {projection && projection.finish.parked.length > 0 ? (
        <div data-testid="review-parked">
          <h3>Parked findings</h3>
          <ul>
            {projection.finish.parked.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {projection && projection.finish.deferred.length > 0 ? (
        <div data-testid="review-deferred">
          <h3>Deferred minors</h3>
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
