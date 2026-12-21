import {
  WORKFLOW_PIPELINE_PHASES,
  type WorkflowPhase,
  type WorkflowPhaseProjection,
  type WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";

export interface PhaseStepperProps {
  projection: WorkflowProjectionSnapshot | null;
}

const SOURCE_LABEL: Record<string, string> = {
  reported: "agent-reported",
  observed: "observed",
  inferred: "inferred",
  unknown: "unknown",
};

function unknownPhase(phase: WorkflowPhase): WorkflowPhaseProjection {
  return {
    phase,
    status: "unknown",
    summary: null,
    source: "unknown",
    updatedAt: "",
  };
}

export function PhaseStepper({ projection }: PhaseStepperProps) {
  const byPhase = new Map<WorkflowPhase, WorkflowPhaseProjection>();
  for (const entry of projection?.phases ?? []) byPhase.set(entry.phase, entry);
  const currentPhase = projection?.currentPhase ?? "unknown";
  const currentSource = projection?.currentPhaseSource ?? "unknown";
  const currentEntry = byPhase.get(currentPhase);

  return (
    <section className="panel phase-stepper" aria-label="Superpowers workflow phases" data-testid="phase-stepper">
      <h2>Workflow phase</h2>
      <p className="phase-current" data-testid="phase-current">
        Current: <strong>{currentPhase}</strong>{" "}
        <span
          className={`evidence-badge evidence-${currentSource}`}
          data-testid="phase-current-source"
          data-source={currentSource}
        >
          {SOURCE_LABEL[currentSource] ?? currentSource}
        </span>
        {currentEntry?.summary ? (
          <span className="phase-current-summary" data-testid="phase-current-summary">
            {" "}
            — {currentEntry.summary}
          </span>
        ) : null}
      </p>
      <p className="muted phase-note">
        Phases are separate from run/transport status. Every status shows its evidence source.
      </p>
      <ol className="phase-list">
        {WORKFLOW_PIPELINE_PHASES.map((phase) => {
          const entry = byPhase.get(phase) ?? unknownPhase(phase);
          const active = currentPhase === phase;
          return (
            <li
              key={phase}
              className={`phase-step phase-status-${entry.status}${active ? " phase-active" : ""}`}
              data-testid={`phase-step-${phase}`}
              data-status={entry.status}
              data-source={entry.source}
              aria-current={active ? "step" : undefined}
            >
              <div className="phase-step-header">
                <span className="phase-name" data-testid={`phase-name-${phase}`}>
                  {phase}
                </span>
                <span
                  className={`evidence-badge evidence-${entry.source}`}
                  data-testid={`phase-step-source-${phase}`}
                  data-source={entry.source}
                  title={`Evidence source: ${SOURCE_LABEL[entry.source] ?? entry.source}`}
                >
                  {SOURCE_LABEL[entry.source] ?? entry.source}
                </span>
              </div>
              <div className="phase-step-meta">
                <span className="badge" data-testid={`phase-step-status-${phase}`}>
                  {entry.status}
                </span>
                {entry.updatedAt && entry.source !== "unknown" ? (
                  <span className="muted">
                    <time dateTime={entry.updatedAt}>{entry.updatedAt}</time>
                  </span>
                ) : null}
              </div>
              {entry.summary ? (
                <p className="phase-summary" data-testid={`phase-summary-${phase}`}>
                  {entry.summary}
                </p>
              ) : null}
              {entry.artifactPath ? (
                <p className="muted phase-artifact">
                  Artifact: <code>{entry.artifactPath}</code>
                </p>
              ) : null}
            </li>
          );
        })}
      </ol>
      {projection && projection.phases.some((entry) => entry.phase === "blocked" && entry.status === "blocked") ? (
        <p className="warning-banner" data-testid="phase-blocked-note">
          Workflow is blocked:{" "}
          {byPhase.get("blocked")?.summary ?? "no summary provided"} (
          {SOURCE_LABEL[byPhase.get("blocked")?.source ?? "unknown"]})
        </p>
      ) : null}
      {projection && projection.conflicts.length > 0 ? (
        <div className="warning-banner" data-testid="phase-conflicts">
          <strong>Conflicting evidence:</strong>
          <ul>
            {projection.conflicts.map((conflict) => (
              <li key={conflict.id} data-testid="phase-conflict">
                {conflict.summary}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
