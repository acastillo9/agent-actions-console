import { useState, type FormEvent, type KeyboardEvent } from "react";
import type { DialogResponse, WorkflowProjectionSnapshot } from "@agent-actions-console/protocol";
import type { UiDialog } from "../state/run";
import { CopyButton } from "./CopyButton";
import { AlertTriangle, ShieldCheck } from "./Icons";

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
  const tone =
    approval.kind === "finish" || approval.kind === "security_sensitive" ? "amber" : "teal";

  const respond = (requestId: string, response: DialogResponse): void => {
    if (!connected || sentRequestId === requestId) return;
    setSentRequestId(requestId);
    onRespondDialog(requestId, response);
  };

  const handleFeedbackKeyDown = (
    requestId: string,
    event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ): void => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      respond(requestId, { value: feedback });
    }
  };

  return (
    <article
      className={`panel approval-card approval-card-${tone}`}
      data-testid="approval-card"
      data-approval-kind={approval.kind}
      data-approval-tone={tone}
      data-approval-id={approval.id}
      aria-label={`Pending ${approval.kind} approval`}
    >
      <header className="approval-header">
        <div className="approval-header-left">
          <span
            className={`badge approval-kind approval-kind-${tone}`}
            data-testid="approval-card-kind"
          >
            {tone === "amber" ? <AlertTriangle size={13} /> : <ShieldCheck size={13} />}
            {approval.kind} approval
          </span>
          <span className="evidence-badge evidence-reported" data-testid="approval-card-source">
            Pi requested
          </span>
        </div>
        {pendingDialog ? (
          <span className="badge dialog-method-pill">{pendingDialog.method}</span>
        ) : null}
      </header>
      <p className="approval-summary" data-testid="approval-card-summary">
        {approval.summary}
      </p>
      {approval.artifactPath ? (
        <div className="approval-artifact" data-testid="approval-artifact">
          <span className="approval-artifact-label">Artifact</span>
          <code className="approval-artifact-path" data-testid="approval-artifact-path">
            {approval.artifactPath}
          </code>
          <CopyButton
            value={approval.artifactPath}
            label="Copy artifact path"
            testId="copy-approval-artifact"
          />
        </div>
      ) : null}

      {pendingDialog === null ? (
        <p className="muted approval-waiting" data-testid="approval-waiting">
          Waiting for Pi to present a dialog for this request. No response can be sent yet.
        </p>
      ) : (
        <div className="approval-dialog" data-testid="approval-dialog">
          {pendingDialog.title || pendingDialog.message ? (
            <div className="approval-dialog-prompt">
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
            </div>
          ) : null}

          {pendingDialog.method === "select" ? (
            (pendingDialog.options ?? []).length > 0 ? (
              <div className="approval-choices">
                {(pendingDialog.options ?? []).map((option, index) => {
                  const choiceMeta = approval.choices.find((choice) => choice.label === option);
                  const isApproveChoice =
                    choiceMeta !== undefined
                      ? choiceMeta.approved
                      : !/\b(not|no|don't|never|reject|decline|cancel)\b/i.test(option) &&
                        /\b(approve|accept|yes|proceed)\b/i.test(option);
                  return (
                    <button
                      key={`${index}-${option}`}
                      type="button"
                      className={isApproveChoice ? "primary-button" : "btn-secondary"}
                      data-testid={`approval-choice-${index}`}
                      data-choice={option}
                      disabled={disabled}
                      onClick={() => respond(pendingDialog.requestId, { value: option })}
                    >
                      {option}
                    </button>
                  );
                })}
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
                className="btn-secondary"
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
              <label
                className="approval-feedback-label"
                htmlFor={`approval-feedback-${pendingDialog.requestId}`}
              >
                Response text (feedback, not an approval)
              </label>
              {pendingDialog.method === "editor" ? (
                <textarea
                  id={`approval-feedback-${pendingDialog.requestId}`}
                  className="dialog-textarea"
                  data-testid="approval-feedback"
                  rows={4}
                  value={feedback}
                  disabled={disabled}
                  onChange={(event) => setFeedback(event.target.value)}
                  onKeyDown={(event) => handleFeedbackKeyDown(pendingDialog.requestId, event)}
                />
              ) : (
                <input
                  id={`approval-feedback-${pendingDialog.requestId}`}
                  className="dialog-input"
                  data-testid="approval-feedback"
                  type="text"
                  value={feedback}
                  placeholder={pendingDialog.placeholder ?? ""}
                  disabled={disabled}
                  onChange={(event) => setFeedback(event.target.value)}
                  onKeyDown={(event) => handleFeedbackKeyDown(pendingDialog.requestId, event)}
                />
              )}
              <div className="approval-feedback-actions">
                <button
                  type="submit"
                  className="btn-secondary gate-submit-btn"
                  data-testid="approval-feedback-submit"
                  disabled={disabled}
                >
                  <span>Send response</span>
                  <kbd className="gate-kbd gate-kbd-secondary" aria-hidden="true">
                    ⌘/Ctrl+↵
                  </kbd>
                </button>
              </div>
            </form>
          ) : null}

          <div className="approval-dialog-footer">
            <button
              type="button"
              className="btn-ghost gate-cancel-btn"
              data-testid="approval-cancel"
              disabled={disabled}
              onClick={() => respond(pendingDialog.requestId, { cancelled: true })}
            >
              Cancel (not approval)
            </button>
          </div>
        </div>
      )}

      {sentRequestId !== null ? (
        <p className="muted approval-sent-note" data-testid="approval-sent-note">
          Response sent. Waiting for Pi to continue.
        </p>
      ) : null}
    </article>
  );
}
