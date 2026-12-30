import type { ReactElement } from "react";
import {
  WORKFLOW_PIPELINE_PHASES,
  type WorkflowPhase,
  type WorkflowPhaseProjection,
  type WorkflowPhaseStatus,
  type WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";
import { AlertTriangle, Check, XCircle } from "./Icons";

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

function phaseStatusTone(status: WorkflowPhaseStatus): string {
  switch (status) {
    case "completed":
      return "badge-success";
    case "active":
      return "badge-info";
    case "waiting_for_approval":
      return "badge-warning";
    case "blocked":
      return "badge-danger";
    case "pending":
    case "unknown":
      return "";
  }
}

function PhaseNodeIcon({ status }: { status: WorkflowPhaseStatus }): ReactElement {
  switch (status) {
    case "completed":
      return <Check size={11} />;
    case "blocked":
      return <XCircle size={13} />;
    case "active":
    case "waiting_for_approval":
    case "pending":
      return <span className="phase-node-dot" />;
    case "unknown":
      return <span className="phase-node-ring" />;
  }
}

export function PhaseStepper({ projection }: PhaseStepperProps): ReactElement {
  const byPhase = new Map<WorkflowPhase, WorkflowPhaseProjection>();
  for (const entry of projection?.phases ?? []) byPhase.set(entry.phase, entry);
  const currentPhase = projection?.currentPhase ?? "unknown";
  const currentSource = projection?.currentPhaseSource ?? "unknown";
  const currentEntry = byPhase.get(currentPhase);
  const blockedEntry = byPhase.get("blocked");
  const isBlocked =
    projection !== null &&
    projection.phases.some((entry) => entry.phase === "blocked" && entry.status === "blocked");

  return (
    <section
      className="panel phase-stepper"
      aria-label="Superpowers workflow phases"
      data-testid="phase-stepper"
    >
      <div className="phase-stepper-header">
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
      </div>

      <ol className="phase-list phase-timeline">
        {WORKFLOW_PIPELINE_PHASES.map((phase, index) => {
          const entry = byPhase.get(phase) ?? unknownPhase(phase);
          const active = currentPhase === phase;
          const isLast = index === WORKFLOW_PIPELINE_PHASES.length - 1;
          const statusTone = phaseStatusTone(entry.status);
          return (
            <li
              key={phase}
              className={`phase-step phase-status-${entry.status}${active ? " phase-active" : ""}`}
              data-testid={`phase-step-${phase}`}
              data-status={entry.status}
              data-source={entry.source}
              aria-current={active ? "step" : undefined}
            >
              <div className="phase-rail" aria-hidden="true">
                <span
                  className={`phase-node phase-node-${entry.status}${active ? " phase-node-current" : ""}`}
                  data-node-status={entry.status}
                >
                  <PhaseNodeIcon status={entry.status} />
                </span>
                {!isLast ? (
                  <span
                    className={`phase-connector${entry.status === "completed" ? " phase-connector-completed" : ""}`}
                  />
                ) : null}
              </div>

              <div className="phase-content">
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
                  <span
                    className={`badge phase-status-badge${statusTone ? ` ${statusTone}` : ""}`}
                    data-testid={`phase-step-status-${phase}`}
                  >
                    {entry.status}
                  </span>
                  {entry.updatedAt && entry.source !== "unknown" ? (
                    <span className="muted phase-timestamp tabular-nums">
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
                    <span className="phase-artifact-label">Artifact:</span>{" "}
                    <code className="phase-artifact-chip" title={entry.artifactPath}>
                      {entry.artifactPath}
                    </code>
                  </p>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>

      {isBlocked ? (
        <div className="phase-callout phase-callout-blocked" data-testid="phase-blocked-note">
          <XCircle size={14} className="phase-callout-icon" />
          <p className="phase-callout-body">
            <strong>Workflow is blocked:</strong>{" "}
            {blockedEntry?.summary ?? "no summary provided"} (
            {SOURCE_LABEL[blockedEntry?.source ?? "unknown"]})
          </p>
        </div>
      ) : null}

      {projection && projection.conflicts.length > 0 ? (
        <div className="phase-callout phase-callout-conflict" data-testid="phase-conflicts">
          <AlertTriangle size={14} className="phase-callout-icon" />
          <div className="phase-callout-body">
            <strong>Conflicting evidence:</strong>
            <ul>
              {projection.conflicts.map((conflict) => (
                <li key={conflict.id} data-testid="phase-conflict">
                  {conflict.summary}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
    </section>
  );
}
