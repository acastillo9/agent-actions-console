import type { WorkflowProjectionSnapshot } from "@agent-actions-console/protocol";

export interface VerificationPanelProps {
  projection: WorkflowProjectionSnapshot | null;
}

const SOURCE_LABEL: Record<string, string> = {
  reported: "agent-reported",
  observed: "observed",
  inferred: "inferred (agent summary)",
  unknown: "unknown",
};

export function VerificationPanel({ projection }: VerificationPanelProps) {
  const records = projection?.verifications ?? [];
  return (
    <section className="panel verification-panel" aria-label="Verification evidence" data-testid="verification-panel">
      <h2>Verification</h2>
      {records.length === 0 ? (
        <p className="empty" data-testid="verification-empty">
          No verification evidence yet. Reported summaries are separated from observed tool results.
        </p>
      ) : (
        <ul className="verification-list">
          {records.map((record) => (
            <li
              key={`${record.id}-${record.timestamp}`}
              className={`verification-item verification-${record.outcome}`}
              data-testid="verification-item"
              data-outcome={record.outcome}
              data-source={record.source}
            >
              <div className="verification-header">
                <code data-testid="verification-command">{record.command}</code>
                <span className="badge" data-testid="verification-outcome">
                  {record.outcome}
                </span>
                <span
                  className={`evidence-badge evidence-${record.source}`}
                  data-testid="verification-source"
                  data-source={record.source}
                >
                  {SOURCE_LABEL[record.source] ?? record.source}
                </span>
              </div>
              {record.suite ? <p className="muted">Suite: {record.suite}</p> : null}
              {record.evidence ? (
                <p className="verification-evidence" data-testid="verification-evidence">
                  {record.evidence}
                </p>
              ) : null}
              <p className="muted">
                {record.independentlyVerified
                  ? "Observed directly by the host tool result."
                  : "Not independently verified; agent-reported/summary evidence only."}
                {record.artifactPath ? (
                  <>
                    {" "}
                    · Artifact: <code>{record.artifactPath}</code>
                  </>
                ) : null}
                {" "}
                · <time dateTime={record.timestamp}>{record.timestamp}</time>
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
