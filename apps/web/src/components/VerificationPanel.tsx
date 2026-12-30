import type {
  VerificationOutcome,
  WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";
import { CopyButton } from "./CopyButton";
import { ShieldCheck } from "./Icons";

export interface VerificationPanelProps {
  projection: WorkflowProjectionSnapshot | null;
}

const SOURCE_LABEL: Record<string, string> = {
  reported: "agent-reported",
  observed: "observed",
  inferred: "inferred (agent summary)",
  unknown: "unknown",
};

function outcomeBadgeClass(outcome: VerificationOutcome): string {
  if (outcome === "passed") return "badge badge-success verification-outcome-badge";
  if (outcome === "failed") return "badge badge-danger verification-outcome-badge";
  return "badge verification-outcome-badge";
}

export function VerificationPanel({ projection }: VerificationPanelProps) {
  const records = projection?.verifications ?? [];
  const observedCount = records.filter((record) => record.source === "observed").length;
  const reportedCount = records.filter((record) => record.source === "reported").length;
  const inferredCount = records.filter((record) => record.source === "inferred").length;
  const unknownSourceCount = records.filter((record) => record.source === "unknown").length;
  const passedCount = records.filter((record) => record.outcome === "passed").length;
  const failedCount = records.filter((record) => record.outcome === "failed").length;
  const unknownOutcomeCount = records.filter((record) => record.outcome === "unknown").length;

  return (
    <section
      className="panel verification-panel"
      aria-label="Verification evidence"
      data-testid="verification-panel"
    >
      <h2>Verification</h2>
      {records.length === 0 ? (
        <p className="empty" data-testid="verification-empty">
          No verification evidence yet. Reported summaries are separated from observed tool results.
        </p>
      ) : (
        <>
          <div className="verification-summary" data-testid="verification-summary">
            <div className="verification-summary-group" aria-label="Evidence source counts">
              <span className="verification-summary-label">Evidence</span>
              <span
                className={`evidence-badge tabular-nums${observedCount > 0 ? " evidence-observed" : ""}`}
                data-testid="verification-count-observed"
              >
                Observed: {observedCount}
              </span>
              <span
                className={`evidence-badge tabular-nums${reportedCount > 0 ? " evidence-reported" : ""}`}
                data-testid="verification-count-reported"
              >
                Reported: {reportedCount}
              </span>
              {inferredCount > 0 ? (
                <span
                  className="evidence-badge evidence-inferred tabular-nums"
                  data-testid="verification-count-inferred"
                >
                  Inferred: {inferredCount}
                </span>
              ) : null}
              {unknownSourceCount > 0 ? (
                <span className="evidence-badge evidence-unknown tabular-nums">
                  Unknown: {unknownSourceCount}
                </span>
              ) : null}
            </div>
            <div className="verification-summary-group" aria-label="Outcome counts">
              <span className="verification-summary-label">Outcomes</span>
              <span
                className={`badge verification-summary-pill tabular-nums${passedCount > 0 ? " badge-success" : ""}`}
                data-testid="verification-count-passed"
              >
                Passed: {passedCount}
              </span>
              <span
                className={`badge verification-summary-pill tabular-nums${failedCount > 0 ? " badge-danger" : ""}`}
                data-testid="verification-count-failed"
              >
                Failed: {failedCount}
              </span>
              {unknownOutcomeCount > 0 ? (
                <span className="badge verification-summary-pill tabular-nums">
                  Unknown: {unknownOutcomeCount}
                </span>
              ) : null}
            </div>
          </div>

          <ul className="verification-list">
            {records.map((record) => (
              <li
                key={`${record.id}-${record.timestamp}`}
                className={`verification-item verification-${record.outcome} verification-source-${record.source} ${
                  record.independentlyVerified ? "verification-verified" : "verification-unverified"
                }`}
                data-testid="verification-item"
                data-outcome={record.outcome}
                data-source={record.source}
              >
                <div className="verification-header">
                  <div className="verification-command-row">
                    <code className="verification-command" data-testid="verification-command">
                      {record.command}
                    </code>
                    <CopyButton
                      value={record.command}
                      label={`Copy command ${record.command}`}
                      copiedLabel="Copied command"
                      testId="verification-command-copy"
                    />
                  </div>
                  <div className="verification-badges">
                    <span
                      className={outcomeBadgeClass(record.outcome)}
                      data-testid="verification-outcome"
                    >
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
                </div>
                {record.suite ? (
                  <p className="muted verification-suite">Suite: {record.suite}</p>
                ) : null}
                {record.evidence ? (
                  <p className="verification-evidence" data-testid="verification-evidence">
                    {record.evidence}
                  </p>
                ) : null}
                <p className="muted verification-meta">
                  {record.independentlyVerified ? (
                    <span className="verification-trust-label verification-trust-observed">
                      <ShieldCheck size={13} className="verification-verified-icon" />
                      Observed directly by the host tool result.
                    </span>
                  ) : (
                    <span className="verification-trust-label verification-trust-reported">
                      Not independently verified; agent-reported/summary evidence only.
                    </span>
                  )}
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
        </>
      )}
    </section>
  );
}
