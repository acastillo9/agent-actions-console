import type { RunOrchestrationSnapshot } from "@agent-actions-console/protocol";

export interface OrchestrationCardProps {
  orchestration: RunOrchestrationSnapshot | null | undefined;
}

const GATE_LABELS: Array<[keyof Omit<RunOrchestrationSnapshot["gates"], "finishOption" | "publication">, string]> = [
  ["bootstrap", "Bootstrap"],
  ["designApproval", "Design approval"],
  ["planApproval", "Plan approval"],
  ["execution", "Execution"],
  ["review", "Review"],
  ["verification", "Verification"],
  ["finish", "Finish decision"],
];

export function OrchestrationCard({ orchestration }: OrchestrationCardProps) {
  if (!orchestration) return null;
  const { gates, verificationException } = orchestration;
  return (
    <section
      className="panel orchestration-card"
      aria-label="Host orchestration"
      data-testid="orchestration-card"
      data-start-mode={orchestration.startMode}
      data-supervision-policy={orchestration.supervisionPolicy}
      data-bootstrap-state={orchestration.bootstrapState}
      data-factory-state={orchestration.factoryState}
    >
      <h2>Host orchestration</h2>
      <p className="muted" data-testid="orchestration-policy">
        Start: <strong data-testid="orchestration-start-mode">{orchestration.startMode}</strong>{" "}
        · Policy:{" "}
        <strong data-testid="orchestration-supervision-policy">
          {orchestration.supervisionPolicy}
        </strong>{" "}
        (v{orchestration.policyVersion})
      </p>
      <p>
        Factory state:{" "}
        <span
          className="badge"
          data-testid="orchestration-factory-state"
          data-state={orchestration.factoryState}
        >
          {orchestration.factoryState}
        </span>
        {orchestration.factoryStateReason ? (
          <span className="muted" data-testid="orchestration-factory-reason">
            {" "}
            — {orchestration.factoryStateReason}
          </span>
        ) : null}
      </p>
      <p data-testid="orchestration-bootstrap-state">
        Bootstrap: <strong>{orchestration.bootstrapState}</strong>
        {orchestration.bootstrapStartCommandId ? (
          <span className="muted">
            {" "}
            · start command <code>{orchestration.bootstrapStartCommandId}</code>
          </span>
        ) : null}
        {orchestration.bootstrapPromptCommandId ? (
          <span className="muted">
            {" "}
            · prompt command <code>{orchestration.bootstrapPromptCommandId}</code>
          </span>
        ) : null}
      </p>
      {orchestration.bootstrapError ? (
        <p className="error" role="alert" data-testid="orchestration-bootstrap-error">
          Bootstrap failed: {orchestration.bootstrapError}
        </p>
      ) : null}
      {orchestration.objectiveHash ? (
        <p className="muted" data-testid="orchestration-objective-hash">
          Objective hash: <code>{orchestration.objectiveHash}</code>
        </p>
      ) : null}

      <ul className="gate-list" data-testid="orchestration-gates">
        {GATE_LABELS.map(([key, label]) => (
          <li key={key} data-testid={`orchestration-gate-${key}`} data-state={gates[key]}>
            {label}: <strong>{gates[key]}</strong>
          </li>
        ))}
      </ul>

      <p data-testid="orchestration-finish-option">
        Finish outcome:{" "}
        <strong>{orchestration.gates.finishOption ?? "not selected"}</strong>
      </p>
      <p data-testid="orchestration-publication-state" data-state={gates.publication}>
        Publication gate: <strong>{gates.publication}</strong>
      </p>

      {verificationException ? (
        <div className="warning-banner" data-testid="orchestration-verification-exception">
          <strong>Authorized verification exception</strong> (not observed/reported green
          tests): {verificationException.reason}
          {verificationException.actorLogin ? (
            <span className="muted">
              {" "}
              — recorded by {verificationException.actorLogin}
              {verificationException.actorRole ? ` (${verificationException.actorRole})` : ""}
            </span>
          ) : null}
          {verificationException.candidateRevision ? (
            <span className="muted">
              {" "}
              · revision <code>{verificationException.candidateRevision}</code>
            </span>
          ) : null}
        </div>
      ) : null}

      {orchestration.verificationFailures.length > 0 ? (
        <div data-testid="orchestration-verification-failures">
          <strong>Unresolved failed verification:</strong>
          <ul>
            {orchestration.verificationFailures.map((failure) => (
              <li key={failure}>{failure}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {orchestration.approvals.length > 0 ? (
        <div data-testid="orchestration-approvals">
          <h3>Durable decisions</h3>
          <ul>
            {orchestration.approvals.map((record) => (
              <li
                key={record.id}
                data-testid="orchestration-approval-record"
                data-kind={record.kind}
                data-outcome={record.outcome}
                data-approved={record.approved ? "true" : "false"}
              >
                <strong>{record.kind}</strong>: {record.outcome}
                {record.approved ? " (approved)" : " (not approval)"}
                {record.selectedChoice ? ` — ${record.selectedChoice}` : ""}
                {record.actorLogin
                  ? ` · ${record.actorLogin}${record.actorRole ? ` (${record.actorRole})` : ""}`
                  : ""}
                {record.candidateRevision ? ` · ${record.candidateRevision}` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
