import type { WorkflowProjectionSnapshot } from "@agent-actions-console/protocol";

export interface TaskBoardProps {
  projection: WorkflowProjectionSnapshot | null;
}

export function TaskBoard({ projection }: TaskBoardProps) {
  const tasks = projection?.tasks ?? [];
  return (
    <section className="panel task-board" aria-label="Plan tasks" data-testid="task-board">
      <h2>Tasks</h2>
      {tasks.length === 0 ? (
        <p className="empty" data-testid="task-board-empty">
          No tasks parsed from a plan or SDD ledger yet. Checkbox and ledger lines are evidence, not
          proof of correctness.
        </p>
      ) : (
        <ul className="task-list">
          {tasks.map((task) => {
            const mark =
              task.status === "completed"
                ? "[x]"
                : task.status === "in_progress"
                  ? "[~]"
                  : task.status === "parked"
                    ? "[parked]"
                    : task.status === "deferred"
                      ? "[deferred]"
                      : "[ ]";
            return (
              <li
                key={task.id}
                className={`task-item task-${task.status}`}
                data-testid="task-item"
                data-status={task.status}
                data-source={task.source}
              >
                <div className="task-header">
                  <span className="task-mark" aria-hidden="true">
                    {mark}
                  </span>
                  <span className="task-title" data-testid="task-title">
                    {task.taskNumber !== undefined ? `Task ${task.taskNumber}: ` : ""}
                    {task.title}
                  </span>
                  <span className="badge" data-testid="task-status">
                    {task.status}
                  </span>
                  <span
                    className={`evidence-badge evidence-${task.source}`}
                    data-testid="task-source"
                    data-source={task.source}
                  >
                    {task.source}
                  </span>
                </div>
                {task.artifactPath ? (
                  <p className="muted task-artifact">
                    <code>
                      {task.artifactPath}
                      {task.line !== undefined ? `:${task.line}` : ""}
                    </code>
                  </p>
                ) : null}
                {task.evidence ? (
                  <p className="muted task-evidence" data-testid="task-evidence">
                    {task.evidence}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {projection && projection.notes.length > 0 ? (
        <details className="projection-notes" data-testid="task-notes">
          <summary>Parser notes ({projection.notes.length})</summary>
          <ul>
            {projection.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
