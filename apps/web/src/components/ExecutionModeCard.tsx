import type { ReactElement } from "react";
import type { WorkflowProjectionSnapshot } from "@agent-actions-console/protocol";
import { Check } from "./Icons";

export interface ExecutionModeCardProps {
  projection: WorkflowProjectionSnapshot | null;
}

function CapabilityIcon({ available }: { available: boolean }): ReactElement {
  if (available) {
    return <Check size={13} className="capability-icon capability-icon-available" />;
  }
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className="capability-icon capability-icon-unavailable"
    >
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

export function ExecutionModeCard({ projection }: ExecutionModeCardProps): ReactElement {
  if (projection === null) {
    return (
      <section
        className="panel execution-mode-card"
        aria-label="Execution mode"
        data-testid="execution-mode-card"
      >
        <h2>Execution mode</h2>
        <p className="execution-mode-summary" data-testid="execution-mode-selected">
          Baseline: <strong>inline</strong> executing-plans
        </p>
        <p className="muted execution-mode-hint" data-testid="execution-mode-unknown">
          Companion reports have not arrived; subagent/task capabilities are unknown.
        </p>
      </section>
    );
  }
  const execution = projection.execution;
  return (
    <section
      className="panel execution-mode-card"
      aria-label="Execution mode"
      data-testid="execution-mode-card"
    >
      <h2>Execution mode</h2>
      <p
        className="execution-mode-summary"
        data-testid="execution-mode-selected"
        data-mode={execution.selectedMode}
      >
        Selected: <strong>{execution.selectedMode}</strong>{" "}
        <span
          className={`evidence-badge evidence-${execution.source}`}
          data-testid="execution-mode-source"
        >
          {execution.source}
        </span>
      </p>
      <dl className="facts capability-facts">
        <div
          className={`capability-row${execution.subagentAvailable ? " capability-row-available" : ""}`}
        >
          <dt>
            <CapabilityIcon available={execution.subagentAvailable} />
            <span>Subagent tool</span>
          </dt>
          <dd data-testid="execution-mode-subagent">
            {execution.subagentAvailable ? "observed available" : "unavailable / not detected"}
          </dd>
        </div>
        <div
          className={`capability-row${execution.taskToolAvailable ? " capability-row-available" : ""}`}
        >
          <dt>
            <CapabilityIcon available={execution.taskToolAvailable} />
            <span>Task/todo tool</span>
          </dt>
          <dd data-testid="execution-mode-task">
            {execution.taskToolAvailable ? "observed available" : "unavailable / not detected"}
          </dd>
        </div>
      </dl>
      {execution.notes.length > 0 ? (
        <ul className="notes execution-mode-notes" data-testid="execution-mode-notes">
          {execution.notes.map((note) => (
            <li key={note} data-testid="execution-mode-note">
              {note}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
