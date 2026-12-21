import type { WorkflowProjectionSnapshot } from "@agent-actions-console/protocol";

export interface ExecutionModeCardProps {
  projection: WorkflowProjectionSnapshot | null;
}

export function ExecutionModeCard({ projection }: ExecutionModeCardProps) {
  if (projection === null) {
    return (
      <section className="panel execution-mode-card" aria-label="Execution mode" data-testid="execution-mode-card">
        <h2>Execution mode</h2>
        <p data-testid="execution-mode-selected">
          Baseline: <strong>inline</strong> executing-plans
        </p>
        <p className="muted" data-testid="execution-mode-unknown">
          Companion reports have not arrived; subagent/task capabilities are unknown.
        </p>
      </section>
    );
  }
  const execution = projection.execution;
  return (
    <section className="panel execution-mode-card" aria-label="Execution mode" data-testid="execution-mode-card">
      <h2>Execution mode</h2>
      <p data-testid="execution-mode-selected" data-mode={execution.selectedMode}>
        Selected: <strong>{execution.selectedMode}</strong>{" "}
        <span
          className={`evidence-badge evidence-${execution.source}`}
          data-testid="execution-mode-source"
        >
          {execution.source}
        </span>
      </p>
      <dl className="facts">
        <div>
          <dt>Subagent tool</dt>
          <dd data-testid="execution-mode-subagent">
            {execution.subagentAvailable ? "observed available" : "unavailable / not detected"}
          </dd>
        </div>
        <div>
          <dt>Task/todo tool</dt>
          <dd data-testid="execution-mode-task">
            {execution.taskToolAvailable ? "observed available" : "unavailable / not detected"}
          </dd>
        </div>
      </dl>
      {execution.notes.length > 0 ? (
        <ul className="notes" data-testid="execution-mode-notes">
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
