import { useState } from "react";
import type {
  DialogResponse,
  PublicationSnapshot,
  WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";
import type { UiDialog } from "../state/run";

export interface DialogResponseBinding {
  publicationRequestId: string;
  candidateHash: string;
}

export interface FinishCardProps {
  projection: WorkflowProjectionSnapshot | null;
  dialogs: UiDialog[];
  connected: boolean;
  onRespondDialog: (
    requestId: string,
    response: DialogResponse,
    binding?: DialogResponseBinding,
  ) => void;
  onSendPrompt: (message: string) => boolean;
  publication?: PublicationSnapshot | null;
  publicationBindingRequired?: boolean;
}

export function inferFinishOptionId(label: string): string | null {
  if (/merge/i.test(label)) return "merge_local";
  if (/keep|as[- ]is|no push|branch only/i.test(label)) return "keep_branch";
  if (/push|pull\s*request|\bpr\b|publish|create\s+pr/i.test(label)) return "push_pr";
  return null;
}

function safeHttpsUrl(url: string): boolean {
  return url.startsWith("https://");
}

export function FinishCard({
  projection,
  dialogs,
  connected,
  onRespondDialog,
  onSendPrompt,
  publication: suppliedPublication,
  publicationBindingRequired,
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
  // Legacy/manual runs keep their opt-in finish behavior and never require a
  // hosted publication candidate binding. When rendered standalone, a supplied
  // publication prop opts into the hosted binding check.
  const publicationCheckApplies =
    publicationBindingRequired ?? suppliedPublication !== undefined;
  const publication = publicationCheckApplies ? suppliedPublication : undefined;
  const publicationReady =
    publication !== undefined &&
    publication !== null &&
    publication.state === "awaiting_approval" &&
    publication.publishable &&
    publication.candidateHash !== null &&
    publication.candidate !== null;
  const optionAvailable = (id: string): boolean => {
    const meta = optionMeta(id);
    if (meta && !meta.available) return false;
    if (id === "push_pr" && publication !== undefined) return publicationReady;
    return true;
  };
  const optionReason = (id: string): string | undefined => {
    const meta = optionMeta(id);
    if (meta && !meta.available) return meta.reason;
    if (id === "push_pr" && publication !== undefined && !publicationReady) {
      if (publication === null) {
        return "Host-observed publication candidate is not available yet.";
      }
      if (publication.state !== "awaiting_approval") {
        return `Publication candidate is ${publication.state}; fresh candidate-bound approval is required.`;
      }
      if (!publication.publishable) {
        return "Publication candidate is not publishable (see protected-path/warning details).";
      }
      return "Publication candidate is not ready for approval.";
    }
    return undefined;
  };

  const respondDialog = (
    requestId: string,
    response: DialogResponse,
    binding?: DialogResponseBinding,
  ): void => {
    if (!connected || sentRequestId === requestId) return;
    setSentRequestId(requestId);
    if (binding !== undefined) {
      onRespondDialog(requestId, response, binding);
    } else {
      onRespondDialog(requestId, response);
    }
  };

  const sendFallback = (optionId: string, label: string): void => {
    if (!connected || sentPrompt) return;
    if (!optionAvailable(optionId)) return;
    const sent = onSendPrompt(
      `Finish decision: ${label}. Do not merge. Only perform this explicit finish action if already approved through the finish controls.`,
    );
    if (sent) setSentPrompt(true);
  };

  const branch = projection.finish.branch;
  const commit = projection.finish.commit;
  const pr = projection.finish.pullRequest;
  const prSafe = pr !== null && pr.url.startsWith("https://");
  const receipt = publication?.receipt ?? null;
  const candidate = publication?.candidate ?? null;
  const showPublicationPreview =
    publication !== undefined && (publication !== null || pendingApproval !== null);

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
        {projection.finish.options.map((option) => {
          const available = optionAvailable(option.id);
          return (
            <li
              key={option.id}
              className={`finish-option${available ? "" : " finish-option-unavailable"}`}
              data-testid={`finish-option-${option.id}`}
              data-available={available ? "true" : "false"}
            >
              <span className="finish-option-label">{option.label}</span>{" "}
              <span className="badge">{available ? "available" : "unavailable"}</span>
              {!available && optionReason(option.id) ? (
                <span className="muted" data-testid={`finish-option-reason-${option.id}`}>
                  {" "}
                  — {optionReason(option.id)}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>

      {showPublicationPreview && publication !== undefined ? (
        <div
          className="publication-approval-preview"
          data-testid="publication-approval-preview"
          data-publication-state={publication?.state ?? "none"}
          data-publication-request-id={publication?.requestId ?? ""}
          data-candidate-hash={publication?.candidateHash ?? ""}
        >
          <h3>Publication candidate preview (host-observed)</h3>
          {publication === null ? (
            <p className="muted" data-testid="publication-preview-waiting">
              Waiting for the host to capture the committed feature-branch candidate from Git state.
              Nothing can be published before candidate-bound approval.
            </p>
          ) : (
            <>
              <p className="muted" data-testid="publication-preview-identity">
                Request <code>{publication.requestId}</code> · state{" "}
                <strong data-testid="publication-preview-state">{publication.state}</strong> ·
                candidate <code>{publication.candidateHash ?? "none"}</code>
              </p>
              {publication.failure ? (
                <p className="error" data-testid="publication-preview-failure">
                  {publication.failure.code}: {publication.failure.message}
                  {publication.failure.retryable ? " (retryable)" : ""}
                </p>
              ) : null}
              {publication.issues.length > 0 ? (
                <div className="warning-banner" data-testid="publication-preview-issues">
                  <strong>Warnings:</strong>
                  <ul>
                    {publication.issues.map((issue, index) => (
                      <li key={`${issue.code}-${index}`}>
                        {issue.code}: {issue.message}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {candidate ? (
                <div data-testid="publication-preview-candidate">
                  <p data-testid="publication-preview-base">
                    Base: <code>{candidate.baseRef}</code> @ <code>{candidate.baseSha}</code>
                  </p>
                  <p data-testid="publication-preview-branch">
                    Branch: <code>{candidate.branch}</code>
                  </p>
                  <p data-testid="publication-preview-head">
                    Head: <code>{candidate.headSha}</code>
                  </p>
                  <p data-testid="publication-preview-clean">
                    Clean worktree: <strong>{candidate.cleanTree ? "yes" : "no"}</strong>
                  </p>
                  {candidate.protectedPaths.length > 0 ? (
                    <div data-testid="publication-preview-protected">
                      <strong>Protected paths changed:</strong>{" "}
                      {candidate.protectedPaths.join(", ")}
                    </div>
                  ) : null}
                  <p data-testid="publication-preview-diff-summary">
                    Diff: {candidate.diff.fileCount} file(s), +{candidate.diff.additions} / -
                    {candidate.diff.deletions}
                    {candidate.diff.previewTruncated ? " (preview truncated)" : ""}
                  </p>
                  <ul data-testid="publication-preview-files">
                    {candidate.diff.files.slice(0, 100).map((file) => (
                      <li key={file.path}>
                        <code>
                          {file.status} {file.path}
                        </code>
                      </li>
                    ))}
                  </ul>
                  {candidate.diff.preview.length > 0 ? (
                    <pre className="publication-diff-preview" data-testid="publication-diff-preview">
                      {candidate.diff.preview}
                    </pre>
                  ) : null}
                </div>
              ) : null}
              {projection.verifications.length > 0 ? (
                <div data-testid="publication-preview-verification">
                  <strong>Verification evidence:</strong>
                  <ul>
                    {projection.verifications.slice(-10).map((record) => (
                      <li key={record.id}>
                        {record.command}: {record.outcome} ({record.source}
                        {record.independentlyVerified ? ", observed" : ", reported"})
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {publication.artifact ? (
                <p className="muted" data-testid="publication-preview-bundle">
                  Stored encrypted bundle metadata: {publication.artifact.bytes} bytes, sha256{" "}
                  <code>{publication.artifact.sha256.slice(0, 16)}</code>
                </p>
              ) : null}
              {receipt ? (
                <div data-testid="publication-preview-receipt">
                  <strong>Verified PR receipt:</strong> PR #{receipt.prNumber}{" "}
                  {safeHttpsUrl(receipt.prUrl) ? (
                    <a href={receipt.prUrl} target="_blank" rel="noreferrer noopener">
                      {receipt.prUrl}
                    </a>
                  ) : (
                    receipt.prUrl
                  )}{" "}
                  <span className="muted">({receipt.verificationSource}, {receipt.verifiedAt})</span>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {pendingApproval !== null && pendingDialog === null ? (
        <p className="muted" data-testid="finish-waiting">
          Pi requested a finish decision but has not presented a dialog yet. Nothing will be pushed
          or merged without an explicit selection.
        </p>
      ) : null}

      {pendingApproval !== null && pendingDialog !== null ? (
        <div
          className="finish-actions"
          data-testid="finish-dialog-actions"
          data-publication-request-id={publication?.requestId ?? ""}
          data-candidate-hash={publication?.candidateHash ?? ""}
        >
          {pendingDialog.title ? (
            <p className="muted" data-testid="finish-dialog-title">
              {pendingDialog.title}
            </p>
          ) : null}
          {pendingDialog.method === "select" ? (
            (pendingDialog.options ?? []).map((option, index) => {
              const optionId = inferFinishOptionId(option);
              const unavailable = optionId !== null ? !optionAvailable(optionId) : false;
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
                  title={optionId !== null ? optionReason(optionId) : undefined}
                  onClick={() => {
                    const binding: DialogResponseBinding | undefined =
                      optionId === "push_pr" &&
                      publication !== undefined &&
                      publication !== null &&
                      publication.candidateHash !== null
                        ? {
                            publicationRequestId: publication.requestId,
                            candidateHash: publication.candidateHash,
                          }
                        : undefined;
                    if (binding !== undefined) {
                      respondDialog(pendingDialog.requestId, { value: option }, binding);
                    } else {
                      respondDialog(pendingDialog.requestId, { value: option });
                    }
                  }}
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
              <p className="muted" data-testid="finish-confirm-note">
                A generic confirm grants no publication; hosted publication requires the explicit
                push/PR choice bound to the displayed candidate.
              </p>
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
              disabled={!connected || sentPrompt || !optionAvailable(option.id)}
              title={optionReason(option.id)}
              onClick={() => sendFallback(option.id, option.label)}
            >
              {option.label}
              {!optionAvailable(option.id) ? " (unavailable)" : ""}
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
            {pr !== null ? (
              <span className="badge" data-testid="finish-pr-source">
                {pr.verified === true ? "verified" : "reported"}
              </span>
            ) : null}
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
