import { useState, type FormEvent } from "react";
import type { DialogResponse, WorkflowProjectionSnapshot } from "@agent-actions-console/protocol";
import type { UiDialog } from "../state/run";

export interface ApprovalCardProps {
  projection: WorkflowProjectionSnapshot | null;
  dialogs: UiDialog[];
  connected: boolean;
  onRespondDialog: (requestId: string, response: DialogResponse) => void;
}

export function ApprovalCard({
  projection,
  dialogs,
  connected,
  onRespondDialog,
}: ApprovalCardProps) {
  const pending = (projection?.approvals ?? []).filter((approval) => approval.status === "pending");
  if (pending.length === 0) return null;
  return (
    <section className="approval-area" aria-label="Pending approvals" data-testid="approval-card-area">
      {pending.map((approval) => {
        const dialog = approval.dialogRequestId
          ? dialogs.find((candidate) => candidate.requestId === approval.dialogRequestId)
          : undefined;
        return (
          <ApprovalItem
            key={approval.id}
            approval={approval}
            dialog={dialog}
            connected={connected}
            onRespondDialog={onRespondDialog}
          />
        );
      })}
    </section>
  );
}

function ApprovalItem({
  approval,
  dialog,
  connected,
  onRespondDialog,
}: {
  approval: NonNullable<WorkflowProjectionSnapshot["approvals"]>[number];
  dialog: UiDialog | undefined;
  connected: boolean;
  onRespondDialog: (requestId: string, response: DialogResponse) => void;
}) {
  const [sentRequestId, setSentRequestId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");

  const pendingDialog = dialog && dialog.status === "pending" ? dialog : null;
  const sent = pendingDialog !== null && sentRequestId === pendingDialog.requestId;
  const disabled = !connected || sent;

  const respond = (requestId: string, response: DialogResponse): void => {
    if (!connected || sentRequestId === requestId) return;
    setSentRequestId(requestId);
    onRespondDialog(requestId, response);
  };

  return (
    <article
      className="panel approval-card"
      data-testid="approval-card"
      data-approval-kind={approval.kind}
      data-approval-id={approval.id}
      aria-label={`Pending ${approval.kind} approval`}
    >
      <header className="approval-header">
        <span className="badge approval-kind" data-testid="approval-card-kind">
          {approval.kind} approval
        </span>
        <span className="evidence-badge evidence-reported" data-testid="approval-card-source">
          Pi requested
        </span>
      </header>
      <p className="approval-summary" data-testid="approval-card-summary">
        {approval.summary}
      </p>
      {approval.artifactPath ? (
        <p className="muted">
          Artifact: <code>{approval.artifactPath}</code>
        </p>
      ) : null}

      {pendingDialog === null ? (
        <p className="muted" data-testid="approval-waiting">
          Waiting for Pi to present a dialog for this request. No response can be sent yet.
        </p>
      ) : (
        <div className="approval-dialog" data-testid="approval-dialog">
          {pendingDialog.title ? (
            <p className="approval-dialog-title" data-testid="approval-card-dialog-title">
              {pendingDialog.title}
            </p>
          ) : null}
          {pendingDialog.message ? (
            <p className="approval-dialog-message" data-testid="approval-card-dialog-message">
              {pendingDialog.message}
            </p>
          ) : null}

          {pendingDialog.method === "select" ? (
            (pendingDialog.options ?? []).length > 0 ? (
              <div className="approval-choices">
                {(pendingDialog.options ?? []).map((option, index) => (
                  <button
                    key={`${index}-${option}`}
                    type="button"
                    className={/approve|accept|yes|proceed/i.test(option) ? "primary-button" : ""}
                    data-testid={`approval-choice-${index}`}
                    data-choice={option}
                    disabled={disabled}
                    onClick={() => respond(pendingDialog.requestId, { value: option })}
                  >
                    {option}
                  </button>
                ))}
              </div>
            ) : (
              <p className="muted" data-testid="approval-no-choices">
                Pi offered no selectable choices.
              </p>
            )
          ) : null}

          {pendingDialog.method === "confirm" ? (
            <div className="approval-choices">
              <button
                type="button"
                className="primary-button"
                data-testid="approval-approve"
                disabled={disabled}
                onClick={() => respond(pendingDialog.requestId, { confirmed: true })}
              >
                Approve
              </button>
              <button
                type="button"
                data-testid="approval-decline"
                disabled={disabled}
                onClick={() => respond(pendingDialog.requestId, { confirmed: false })}
              >
                Decline
              </button>
            </div>
          ) : null}

          {pendingDialog.method === "input" || pendingDialog.method === "editor" ? (
            <form
              className="approval-feedback-form"
              data-testid="approval-feedback-form"
              onSubmit={(event: FormEvent) => {
                event.preventDefault();
                respond(pendingDialog.requestId, { value: feedback });
              }}
            >
              <label htmlFor={`approval-feedback-${pendingDialog.requestId}`}>
                Response text (feedback, not an approval)
              </label>
              {pendingDialog.method === "editor" ? (
                <textarea
                  id={`approval-feedback-${pendingDialog.requestId}`}
                  data-testid="approval-feedback"
                  rows={4}
                  value={feedback}
                  disabled={disabled}
                  onChange={(event) => setFeedback(event.target.value)}
                />
              ) : (
                <input
                  id={`approval-feedback-${pendingDialog.requestId}`}
                  data-testid="approval-feedback"
                  type="text"
                  value={feedback}
                  placeholder={pendingDialog.placeholder ?? ""}
                  disabled={disabled}
                  onChange={(event) => setFeedback(event.target.value)}
                />
              )}
              <button type="submit" data-testid="approval-feedback-submit" disabled={disabled}>
                Send response
              </button>
            </form>
          ) : null}

          <button
            type="button"
            data-testid="approval-cancel"
            disabled={disabled}
            onClick={() => respond(pendingDialog.requestId, { cancelled: true })}
          >
            Cancel (not approval)
          </button>
        </div>
      )}

      {sentRequestId !== null ? (
        <p className="muted" data-testid="approval-sent-note">
          Response sent. Waiting for Pi to continue.
        </p>
      ) : null}
    </article>
  );
}
