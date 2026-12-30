import type { WorkflowProjectionSnapshot, WorkflowTaskStatus } from "@agent-actions-console/protocol";

export interface TaskBoardProps {
  projection: WorkflowProjectionSnapshot | null;
}

function taskStatusBadgeClass(status: WorkflowTaskStatus): string {
  switch (status) {
    case "completed":
      return "badge badge-success task-status-badge task-status-completed";
    case "in_progress":
      return "badge badge-info task-status-badge task-status-in_progress";
    case "parked":
      return "badge badge-warning task-status-badge task-status-parked";
    case "deferred":
      return "badge task-status-badge task-status-deferred";
    case "pending":
      return "badge task-status-badge task-status-pending";
    case "unknown":
      return "badge task-status-badge task-status-unknown";
  }
}

export function TaskBoard({ projection }: TaskBoardProps) {
  const tasks = projection?.tasks ?? [];
  const total = tasks.length;
  const completed = tasks.filter((task) => task.status === "completed").length;
  const inProgress = tasks.filter((task) => task.status === "in_progress").length;
  const parked = tasks.filter((task) => task.status === "parked").length;
  const deferred = tasks.filter((task) => task.status === "deferred").length;
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;

  return (
    <section className="panel task-board" aria-label="Plan tasks" data-testid="task-board">
      <h2>Tasks</h2>
      {tasks.length === 0 ? (
        <p className="empty" data-testid="task-board-empty">
          No tasks parsed from a plan or SDD ledger yet. Checkbox and ledger lines are evidence, not
          proof of correctness.
        </p>
      ) : (
        <>
          <div className="task-progress-summary" data-testid="task-progress-summary">
            <div className="task-progress-row">
              <span className="task-progress-count tabular-nums" data-testid="task-progress-count">
                <strong>
                  {completed} / {total} completed
                </strong>{" "}
                <span className="muted">({pct}%)</span>
              </span>
              <div className="task-summary-pills">
                {inProgress > 0 ? (
                  <span
                    className="badge badge-info task-summary-pill tabular-nums"
                    data-testid="task-count-in-progress"
                  >
                    {inProgress} in progress
                  </span>
                ) : null}
                <span
                  className={`badge task-summary-pill tabular-nums${parked > 0 ? " badge-warning" : ""}`}
                  data-testid="task-count-parked"
                >
                  {parked} parked
                </span>
                <span
                  className={`badge task-summary-pill tabular-nums${deferred > 0 ? " task-summary-pill-deferred" : ""}`}
                  data-testid="task-count-deferred"
                >
                  {deferred} deferred
                </span>
              </div>
            </div>
            <div
              className="task-progress-bar"
              role="progressbar"
              aria-label="Task completion"
              aria-valuenow={completed}
              aria-valuemin={0}
              aria-valuemax={total}
              data-testid="task-progress-bar"
            >
              <div
                className="task-progress-fill"
                data-testid="task-progress-fill"
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>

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
                    <span className={taskStatusBadgeClass(task.status)} data-testid="task-status">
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
        </>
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
