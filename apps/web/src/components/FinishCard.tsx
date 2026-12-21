import { useState } from "react";
import type { DialogResponse, WorkflowProjectionSnapshot } from "@agent-actions-console/protocol";
import type { UiDialog } from "../state/run";

export interface FinishCardProps {
  projection: WorkflowProjectionSnapshot | null;
  dialogs: UiDialog[];
  connected: boolean;
  onRespondDialog: (requestId: string, response: DialogResponse) => void;
  onSendPrompt: (message: string) => boolean;
}

export function inferFinishOptionId(label: string): string | null {
  if (/merge/i.test(label)) return "merge_local";
  if (/keep|as[- ]is|no push|branch only/i.test(label)) return "keep_branch";
  if (/push|pull\s*request|\bpr\b|publish|create\s+pr/i.test(label)) return "push_pr";
  return null;
}

export function FinishCard({
  projection,
  dialogs,
  connected,
  onRespondDialog,
  onSendPrompt,
}: FinishCardProps) {
  const [sentRequestId, setSentRequestId] = useState<string | null>(null);
  const [sentPrompt, setSentPrompt] = useState(false);

  if (projection === null) return null;
  const finishApprovals = projection.approvals.filter((approval) => approval.kind === "finish");
  const pendingApproval =
    [...finishApprovals].reverse().find((approval) => approval.status === "pending") ?? null;
  const showCard =
    finishApprovals.length > 0 ||
    projection.currentPhase === "finishing" ||
    projection.currentPhase === "complete" ||
    projection.finish.selectedChoice !== null;
  if (!showCard) return null;

  const pendingDialog =
    pendingApproval?.dialogRequestId !== undefined
      ? dialogs.find(
          (dialog) =>
            dialog.requestId === pendingApproval.dialogRequestId && dialog.status === "pending",
        ) ?? null
      : null;

  const optionMeta = (id: string) => projection.finish.options.find((option) => option.id === id);

  const respondDialog = (requestId: string, response: DialogResponse): void => {
    if (!connected || sentRequestId === requestId) return;
    setSentRequestId(requestId);
    onRespondDialog(requestId, response);
  };

  const sendFallback = (optionId: string, label: string): void => {
    if (!connected || sentPrompt) return;
    const meta = optionMeta(optionId);
    if (meta && !meta.available) return;
    const sent = onSendPrompt(
      `Finish decision: ${label}. Do not merge. Only perform this explicit finish action if already approved through the finish controls.`,
    );
    if (sent) setSentPrompt(true);
  };

  const branch = projection.finish.branch;
  const commit = projection.finish.commit;
  const pr = projection.finish.pullRequest;
  const prSafe = pr !== null && pr.url.startsWith("https://");

  return (
    <section className="panel finish-card" aria-label="Finish decision" data-testid="finish-card">
      <h2>Finish decision</h2>
      <p className="muted" data-testid="finish-environment" data-environment={projection.finish.environment}>
        Environment: <strong>{projection.finish.environment === "detached_ci" ? "detached CI" : "local"}</strong>
        {projection.finish.environment === "detached_ci"
          ? " — no local merge; push/PR requires explicit selection and enabled publishing."
          : " — explicit selection required; nothing is merged or discarded automatically."}
      </p>

      <ul className="finish-options" data-testid="finish-options">
        {projection.finish.options.map((option) => (
          <li
            key={option.id}
            className={`finish-option${option.available ? "" : " finish-option-unavailable"}`}
            data-testid={`finish-option-${option.id}`}
            data-available={option.available ? "true" : "false"}
          >
            <span className="finish-option-label">{option.label}</span>{" "}
            <span className="badge">{option.available ? "available" : "unavailable"}</span>
            {!option.available && option.reason ? (
              <span className="muted" data-testid={`finish-option-reason-${option.id}`}>
                {" "}
                — {option.reason}
              </span>
            ) : null}
          </li>
        ))}
      </ul>

      {pendingApproval !== null && pendingDialog === null ? (
        <p className="muted" data-testid="finish-waiting">
          Pi requested a finish decision but has not presented a dialog yet. Nothing will be pushed
          or merged without an explicit selection.
        </p>
      ) : null}

      {pendingApproval !== null && pendingDialog !== null ? (
        <div className="finish-actions" data-testid="finish-dialog-actions">
          {pendingDialog.title ? (
            <p className="muted" data-testid="finish-dialog-title">
              {pendingDialog.title}
            </p>
          ) : null}
          {pendingDialog.method === "select" ? (
            (pendingDialog.options ?? []).map((option, index) => {
              const optionId = inferFinishOptionId(option);
              const meta = optionId !== null ? optionMeta(optionId) : undefined;
              const unavailable = meta !== undefined && !meta.available;
              return (
                <button
                  key={`${index}-${option}`}
                  type="button"
                  data-testid={`finish-choice-${index}`}
                  data-choice={option}
                  data-option-id={optionId ?? ""}
                  disabled={
                    !connected ||
                    sentRequestId === pendingDialog.requestId ||
                    unavailable
                  }
                  title={unavailable ? meta?.reason : undefined}
                  onClick={() =>
                    respondDialog(pendingDialog.requestId, { value: option })
                  }
                >
                  {option}
                  {unavailable ? " (unavailable)" : ""}
                </button>
              );
            })
          ) : pendingDialog.method === "confirm" ? (
            <>
              <button
                type="button"
                className="primary-button"
                data-testid="finish-confirm-approve"
                disabled={!connected || sentRequestId === pendingDialog.requestId}
                onClick={() =>
                  respondDialog(pendingDialog.requestId, { confirmed: true })
                }
              >
                Approve finish
              </button>
              <button
                type="button"
                data-testid="finish-confirm-decline"
                disabled={!connected || sentRequestId === pendingDialog.requestId}
                onClick={() =>
                  respondDialog(pendingDialog.requestId, { confirmed: false })
                }
              >
                Decline
              </button>
            </>
          ) : (
            <p className="muted" data-testid="finish-dialog-other">
              Pi presented a {pendingDialog.method} dialog. Respond in the dialog above; text is
              feedback, not a finish approval.
            </p>
          )}
          <button
            type="button"
            data-testid="finish-cancel"
            disabled={!connected || sentRequestId === pendingDialog.requestId}
            onClick={() => respondDialog(pendingDialog.requestId, { cancelled: true })}
          >
            Cancel (no push/merge)
          </button>
        </div>
      ) : null}

      {pendingApproval === null &&
      projection.finish.selectedChoice === null &&
      projection.currentPhase === "finishing" ? (
        <div className="finish-fallback" data-testid="finish-fallback">
          <p className="muted">
            No finish dialog is pending. Select an explicit finish instruction to send to Pi as a
            normal message (one send only):
          </p>
          {projection.finish.options.map((option) => (
            <button
              key={option.id}
              type="button"
              data-testid={`finish-select-${option.id}`}
              disabled={!connected || sentPrompt || !option.available}
              title={option.reason}
              onClick={() => sendFallback(option.id, option.label)}
            >
              {option.label}
              {!option.available ? " (unavailable)" : ""}
            </button>
          ))}
        </div>
      ) : null}

      {projection.finish.selectedChoice !== null || projection.finish.approved !== null ? (
        <div className="finish-summary" data-testid="finish-summary">
          <p data-testid="finish-selected">
            Selection: <strong>{projection.finish.selectedChoice ?? "none"}</strong>{" "}
            {projection.finish.selectedOption ? (
              <span className="badge" data-testid="finish-selected-option">
                {projection.finish.selectedOption}
              </span>
            ) : null}
          </p>
          <p data-testid="finish-approved">
            Approved:{" "}
            <strong>
              {projection.finish.approved === true
                ? "yes"
                : projection.finish.approved === false
                  ? "no"
                  : "not yet"}
            </strong>{" "}
            <span className={`evidence-badge evidence-${projection.finish.source}`}>
              {projection.finish.source}
            </span>
          </p>
          <p data-testid="finish-branch">
            Branch: {branch ? <code>{branch}</code> : <span className="muted">none</span>}
          </p>
          <p data-testid="finish-commit">
            Commit: {commit ? <code>{commit}</code> : <span className="muted">none</span>}
          </p>
          <p data-testid="finish-pr">
            Pull request:{" "}
            {pr === null ? (
              <span className="muted">none</span>
            ) : prSafe ? (
              <a
                href={pr.url}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="finish-pr-link"
              >
                {pr.url}
              </a>
            ) : (
              <span data-testid="finish-pr-unsafe">{pr.url}</span>
            )}
          </p>
          {projection.finish.parked.length > 0 ? (
            <div data-testid="finish-parked">
              <strong>Parked findings:</strong>
              <ul>
                {projection.finish.parked.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {projection.finish.deferred.length > 0 ? (
            <div data-testid="finish-deferred">
              <strong>Deferred minima:</strong>
              <ul>
                {projection.finish.deferred.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
