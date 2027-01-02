import { useState } from "react";
import {
  inferFinishOptionIdFromChoice,
  type DialogResponse,
  type PublicationSnapshot,
  type WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";
import type { UiDialog } from "../state/run";
import { CopyButton } from "./CopyButton";
import {
  AlertTriangle,
  CheckCircle,
  Clock,
  ExternalLink,
  GitBranch,
  GitCommit,
  GitPullRequest,
  Lock,
  ShieldCheck,
  XCircle,
} from "./Icons";
import { publicationEvidence, safeHttpsUrl } from "./publicationEvidence";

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
  followup?: boolean;
  canApproveUpdate?: boolean;
  finishBlockedReason?: string;
}

export type DiffLineKind = "header" | "hunk" | "add" | "del" | "context";

export function classifyDiffLine(line: string): DiffLineKind {
  if (
    line.startsWith("diff --git ") ||
    line.startsWith("--- a/") ||
    line.startsWith('--- "a/') ||
    line === "--- /dev/null" ||
    line.startsWith("+++ b/") ||
    line.startsWith('+++ "b/') ||
    line === "+++ /dev/null" ||
    line.startsWith("index ") ||
    line.startsWith("new file mode ") ||
    line.startsWith("deleted file mode ") ||
    line.startsWith("old mode ") ||
    line.startsWith("new mode ") ||
    line.startsWith("Binary files ")
  ) {
    return "header";
  }
  if (line.startsWith("@@")) {
    return "hunk";
  }
  if (line.startsWith("+")) {
    return "add";
  }
  if (line.startsWith("-")) {
    return "del";
  }
  return "context";
}

export const inferFinishOptionId = inferFinishOptionIdFromChoice;

export function pendingFinishApproval(projection: WorkflowProjectionSnapshot | null) {
  return projection?.approvals.findLast((approval) => approval.kind === "finish" && approval.status === "pending") ?? null;
}

function publicationStateBadgeClass(state: PublicationSnapshot["state"]): string {
  switch (state) {
    case "verified":
      return "badge badge-success";
    case "failed":
    case "cancelled":
      return "badge badge-danger";
    case "awaiting_approval":
    case "candidate_pending":
      return "badge badge-warning";
    case "requested":
    case "approved":
    case "uploading":
    case "publishing":
    case "pushed":
    case "pr_created":
      return "badge badge-info";
    default:
      return "badge";
  }
}

function verificationOutcomeBadgeClass(outcome: string): string {
  if (outcome === "passed") return "badge badge-success";
  if (outcome === "failed") return "badge badge-danger";
  return "badge";
}

export function FinishCard({
  projection,
  dialogs,
  connected,
  onRespondDialog,
  onSendPrompt,
  publication: suppliedPublication,
  publicationBindingRequired,
  followup = false,
  canApproveUpdate = false,
  finishBlockedReason,
}: FinishCardProps) {
  const [sentRequestId, setSentRequestId] = useState<string | null>(null);
  const [sentPrompt, setSentPrompt] = useState(false);

  if (projection === null) return null;
  const pendingApproval = pendingFinishApproval(projection);
  const showCard =
    projection.approvals.some((approval) => approval.kind === "finish") ||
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
    followup || (publicationBindingRequired ?? suppliedPublication !== undefined);
  const publication = publicationCheckApplies ? suppliedPublication ?? null : undefined;
  const target = publication?.candidate?.followup;
  const update = followup || !!target;
  const optionLabel = (id: string | null, label: string) => update && id === "push_pr"
    ? `Update existing pull request${target ? ` · PR #${target.prNumber}` : ""}`
    : label;
  const publicationReady =
    (!update || (canApproveUpdate && !!target)) &&
    publication !== undefined &&
    publication !== null &&
    publication.state === "awaiting_approval" &&
    publication.publishable &&
    publication.candidateHash !== null &&
    publication.candidate !== null;
  const optionAvailable = (id: string): boolean => {
    if (finishBlockedReason || (update && id === "merge_local")) return false;
    const meta = optionMeta(id);
    if (meta && !meta.available) return false;
    if (id === "push_pr" && publication !== undefined) return publicationReady;
    return true;
  };
  const optionReason = (id: string): string | undefined => {
    if (finishBlockedReason) return finishBlockedReason;
    if (update && id === "merge_local") return "PR iterations cannot merge.";
    if (update && id === "push_pr" && !target) return "Waiting for a host-observed PR update candidate.";
    if (update && id === "push_pr" && !canApproveUpdate) return "Requires repository approver or admin access.";
    const meta = optionMeta(id);
    if (meta && !meta.available) return meta.reason;
    if (id === "push_pr" && publication !== undefined && !publicationReady) {
      if (publication === null) {
        return "Host-observed publication candidate is not available yet.";
      }
      if (publication.receipt) return `The host already verified PR #${publication.receipt.prNumber}.`;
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

  const receipt = publication?.receipt ?? null;
  const { branch, commit, prUrl, verified } = publicationEvidence(projection.finish, receipt);
  const question = pendingDialog?.message || pendingApproval?.summary;
  const candidate = publication?.candidate ?? null;
  const showPublicationPreview =
    publication !== undefined && (publication !== null || pendingApproval !== null);

  return (
    <section className="panel finish-card" aria-label="Finish decision" data-testid="finish-card">
      <header className="finish-header">
        <div className="finish-title-group">
          <span className="finish-title-icon" aria-hidden="true">
            <GitPullRequest size={16} />
          </span>
          <h2>Finish decision</h2>
        </div>
        <div
          className="finish-environment-strip"
          data-testid="finish-environment"
          data-environment={projection.finish.environment}
        >
          <span className="badge finish-env-pill">
            {projection.finish.environment === "detached_ci" ? "detached CI" : "local"}
          </span>
          <span className="finish-env-note">
            {projection.finish.environment === "detached_ci"
              ? "No local merge; push/PR requires explicit selection and enabled publishing."
              : "Explicit selection required; nothing is merged or discarded automatically."}
          </span>
        </div>
      </header>

      {finishBlockedReason ? (
        <p className="warning-banner" data-testid="finish-blocked">Finish decision unavailable. {finishBlockedReason}</p>
      ) : null}
      <ul className="finish-options" data-testid="finish-options">
        {projection.finish.options.map((option) => {
          const available = optionAvailable(option.id);
          const reason = !available && !finishBlockedReason ? optionReason(option.id) : undefined;
          return (
            <li
              key={option.id}
              className={`finish-option${available ? " finish-option-available" : " finish-option-unavailable"}`}
              data-testid={`finish-option-${option.id}`}
              data-available={available ? "true" : "false"}
            >
              <div className="finish-option-row">
                <span className="finish-option-label">{optionLabel(option.id, option.label)}</span>
                <span
                  className={
                    available
                      ? "badge badge-success finish-option-pill"
                      : "badge finish-option-pill finish-option-pill-unavailable"
                  }
                >
                  {available ? <CheckCircle size={12} /> : null}
                  {available ? "available" : "unavailable"}
                </span>
              </div>
              {reason ? (
                <p className="muted finish-option-reason" data-testid={`finish-option-reason-${option.id}`}>
                  {reason}
                </p>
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
          <header className="publication-preview-header">
            <div className="publication-preview-title-row">
              <h3>Publication candidate preview (host-observed)</h3>
              <span className="evidence-badge evidence-observed">host observed</span>
              {publication ? (
                <span
                  className={publicationStateBadgeClass(publication.state)}
                  data-testid="publication-preview-state"
                >
                  {publication.state}
                </span>
              ) : null}
            </div>
            {publication ? (
              <p className="muted publication-preview-identity" data-testid="publication-preview-identity">
                Request <code>{publication.requestId}</code> · candidate{" "}
                <code>{publication.candidateHash ?? "none"}</code>
              </p>
            ) : null}
          </header>

          {publication === null ? (
            <div className="publication-waiting-box" data-testid="publication-preview-waiting">
              <Clock size={15} className="publication-callout-icon" />
              <p className="muted">
                Waiting for the host to capture the committed feature-branch candidate from Git
                state. Nothing can be published before candidate-bound approval.
              </p>
            </div>
          ) : (
            <div className="publication-preview-body">
              {publication.failure ? (
                <div className="error-banner publication-callout" data-testid="publication-preview-failure">
                  <XCircle size={15} className="publication-callout-icon" />
                  <span>
                    <strong>{publication.failure.code}</strong>: {publication.failure.message}
                    {publication.failure.retryable ? " (retryable)" : ""}
                  </span>
                </div>
              ) : null}

              {publication.issues.length > 0 ? (
                <div className="warning-banner publication-callout" data-testid="publication-preview-issues">
                  <AlertTriangle size={15} className="publication-callout-icon" />
                  <div>
                    <strong>Warnings:</strong>
                    <ul>
                      {publication.issues.map((issue, index) => (
                        <li key={`${issue.code}-${index}`}>
                          <code>{issue.code}</code>: {issue.message}
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              ) : null}

              {candidate ? (
                <div className="publication-candidate" data-testid="publication-preview-candidate">
                  {target ? (
                    <p className="publication-meta-value">
                      Incremental changes to PR #{target.prNumber} from prior head{" "}
                      <code className="publication-mono">{target.priorHeadSha}</code>.
                      An independent approver or admin must approve this exact candidate.
                      The person who requested the iteration cannot approve it.
                    </p>
                  ) : null}
                  <dl className="publication-meta-grid">
                    <div className="publication-meta-cell" data-testid="publication-preview-base">
                      <dt className="publication-meta-label">
                        <GitBranch size={12} /> Base
                      </dt>
                      <dd className="publication-meta-value">
                        <code className="publication-mono">{candidate.baseRef}</code>
                        <span className="publication-meta-at">@</span>
                        <code className="publication-mono">{candidate.baseSha}</code>
                      </dd>
                    </div>

                    <div className="publication-meta-cell" data-testid="publication-preview-branch">
                      <dt className="publication-meta-label">
                        <GitBranch size={12} /> Branch
                      </dt>
                      <dd className="publication-meta-value">
                        <code className="publication-mono">{candidate.branch}</code>
                        <CopyButton
                          value={candidate.branch}
                          label="Copy candidate branch"
                          testId="copy-publication-branch"
                        />
                      </dd>
                    </div>

                    <div className="publication-meta-cell" data-testid="publication-preview-head">
                      <dt className="publication-meta-label">
                        <GitCommit size={12} /> Head SHA
                      </dt>
                      <dd className="publication-meta-value">
                        <code className="publication-mono">{candidate.headSha}</code>
                        <CopyButton
                          value={candidate.headSha}
                          label="Copy candidate head SHA"
                          testId="copy-publication-head"
                        />
                      </dd>
                    </div>

                    <div className="publication-meta-cell" data-testid="publication-preview-clean">
                      <dt className="publication-meta-label">Clean worktree</dt>
                      <dd className="publication-meta-value">
                        <span
                          className={
                            candidate.cleanTree ? "badge badge-success" : "badge badge-danger"
                          }
                          data-testid="publication-preview-clean-pill"
                        >
                          {candidate.cleanTree ? (
                            <CheckCircle size={12} />
                          ) : (
                            <AlertTriangle size={12} />
                          )}
                          {candidate.cleanTree ? "yes" : "no"}
                        </span>
                      </dd>
                    </div>
                  </dl>

                  {candidate.protectedPaths.length > 0 ? (
                    <div
                      className="publication-protected-alert"
                      role="alert"
                      data-testid="publication-preview-protected"
                    >
                      <AlertTriangle size={16} className="publication-callout-icon" />
                      <div className="publication-protected-body">
                        <strong>Protected paths changed:</strong>
                        <div className="publication-protected-paths">
                          {candidate.protectedPaths.map((path) => (
                            <code key={path} className="publication-protected-path">
                              {path}
                            </code>
                          ))}
                        </div>
                      </div>
                    </div>
                  ) : null}

                  <div className="publication-diff-stats" data-testid="publication-preview-diff-summary">
                    <span className="badge publication-diff-stat-files tabular-nums">
                      {candidate.diff.fileCount} file(s)
                    </span>{" "}
                    <span className="badge badge-success publication-diff-stat-add tabular-nums">
                      +{candidate.diff.additions}
                    </span>
                    <span className="publication-diff-stat-sep"> / </span>
                    <span className="badge badge-danger publication-diff-stat-del tabular-nums">
                      -{candidate.diff.deletions}
                    </span>
                    {candidate.diff.previewTruncated ? (
                      <span className="badge badge-warning"> (preview truncated)</span>
                    ) : null}
                  </div>

                  {candidate.diff.files.length > 0 ? (
                    <ul className="publication-file-list" data-testid="publication-preview-files">
                      {candidate.diff.files.slice(0, 100).map((file) => (
                        <li key={file.path} className="publication-file-item">
                          <span
                            className={`publication-file-badge publication-file-badge-${file.status}`}
                            data-file-status={file.status}
                          >
                            {file.status}
                          </span>
                          <code className="publication-file-path">{file.path}</code>
                          {file.additions !== null || file.deletions !== null ? (
                            <span className="publication-file-stats tabular-nums">
                              {file.additions !== null ? (
                                <span className="publication-file-add">+{file.additions}</span>
                              ) : null}
                              {file.deletions !== null ? (
                                <span className="publication-file-del">-{file.deletions}</span>
                              ) : null}
                            </span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <ul className="publication-file-list" data-testid="publication-preview-files" />
                  )}

                  {candidate.diff.preview.length > 0 ? (
                    <pre className="publication-diff-preview" data-testid="publication-diff-preview">
                      {candidate.diff.preview.split(/\r?\n/).map((line, index) => {
                        const kind = classifyDiffLine(line);
                        return (
                          <span
                            key={index}
                            className={`pub-diff-line pub-diff-line-${kind}`}
                            data-diff-line={kind}
                          >
                            {line}
                          </span>
                        );
                      })}
                    </pre>
                  ) : null}
                </div>
              ) : null}

              {projection.verifications.length > 0 ? (
                <div className="publication-verification" data-testid="publication-preview-verification">
                  <strong className="publication-section-label">Verification evidence</strong>
                  <ul className="publication-verification-list">
                    {projection.verifications.slice(-10).map((record) => (
                      <li key={record.id} className="publication-verification-item">
                        <code className="publication-verification-cmd">{record.command}</code>
                        <div className="publication-verification-badges">
                          <span
                            className={verificationOutcomeBadgeClass(record.outcome)}
                            data-verification-outcome={record.outcome}
                          >
                            {record.outcome}
                          </span>
                          <span
                            className={`evidence-badge ${
                              record.independentlyVerified
                                ? "evidence-observed"
                                : "evidence-reported"
                            }`}
                          >
                            {record.source}
                            {record.independentlyVerified ? ", observed" : ", reported"}
                          </span>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {publication.artifact ? (
                <div className="publication-bundle-badge" data-testid="publication-preview-bundle">
                  <Lock size={13} className="publication-bundle-icon" />
                  <span>
                    Stored encrypted bundle metadata:{" "}
                    <strong className="tabular-nums">{publication.artifact.bytes} bytes</strong> ·
                    sha256 <code>{publication.artifact.sha256.slice(0, 16)}</code>
                  </span>
                </div>
              ) : null}

              {receipt ? (
                <div className="publication-receipt-banner" data-testid="publication-preview-receipt">
                  <ShieldCheck size={18} className="publication-receipt-icon" />
                  <div className="publication-receipt-content">
                    <div className="publication-receipt-headline">
                      <strong>Verified PR receipt</strong>
                      <span className="badge badge-success tabular-nums">PR #{receipt.prNumber}</span>
                    </div>
                    <div className="publication-receipt-link-row">
                      {safeHttpsUrl(receipt.prUrl) ? (
                        <a
                          href={receipt.prUrl}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="publication-receipt-link"
                        >
                          <span>{receipt.prUrl}</span>
                          <ExternalLink size={12} />
                        </a>
                      ) : (
                        <span>{receipt.prUrl}</span>
                      )}
                    </div>
                    <span className="publication-receipt-meta">
                      Verified via {receipt.verificationSource} · {receipt.verifiedAt}
                    </span>
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      {pendingApproval !== null && pendingDialog === null ? (
        <p className="muted approval-waiting" data-testid="finish-waiting">
          Pi requested a finish decision but has not presented a dialog yet. Nothing will be pushed
          or merged without an explicit selection.
        </p>
      ) : null}

      {pendingApproval !== null && pendingDialog !== null ? (
        <div
          className="finish-actions-panel"
          data-testid="finish-dialog-actions"
          data-publication-request-id={publication?.requestId ?? ""}
          data-candidate-hash={publication?.candidateHash ?? ""}
        >
          {pendingDialog.title ? (
            <p className="finish-dialog-title" data-testid="finish-dialog-title">
              {pendingDialog.title}
            </p>
          ) : null}
          {question && !pendingDialog.title?.includes(question) ? (
            <p className="approval-summary">{question}</p>
          ) : null}
          {pendingApproval.artifactPath ? (
            <div className="approval-artifact">
              <span className="approval-artifact-label">Artifact</span>
              <code className="approval-artifact-path">{pendingApproval.artifactPath}</code>
              <CopyButton value={pendingApproval.artifactPath} label="Copy finish artifact path" />
            </div>
          ) : null}
          <div className="finish-actions">
            {pendingDialog.method === "select" ? (
              (pendingDialog.options ?? []).map((option, index) => {
                const matches = pendingApproval.choices.filter((choice) => choice.label === option);
                const approved = matches.length === 1 ? matches[0]?.approved : undefined;
                const inferred = inferFinishOptionId(option);
                // A decline may mention the PR. Only a unique affirmative choice
                // can use the update label and carry the candidate binding.
                const optionId = update && inferred === "push_pr" && approved !== true ? null : inferred;
                const invalidChoice = update && (approved === undefined || (approved && optionId === null));
                const unavailable = invalidChoice || (optionId !== null
                  ? !optionAvailable(optionId)
                  : !!finishBlockedReason && matches.some((choice) => choice.approved));
                const buttonClass =
                  optionId === "push_pr" && !unavailable ? "primary-button" : "btn-secondary";
                return (
                  <button
                    key={`${index}-${option}`}
                    type="button"
                    className={buttonClass}
                    data-testid={`finish-choice-${index}`}
                    data-choice={option}
                    data-option-id={optionId ?? ""}
                    disabled={
                      !connected ||
                      sentRequestId === pendingDialog.requestId ||
                      unavailable
                    }
                    title={optionId !== null ? optionReason(optionId) : unavailable ? finishBlockedReason : undefined}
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
                    {optionLabel(optionId, option)}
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
                  disabled={update || !connected || !!finishBlockedReason || sentRequestId === pendingDialog.requestId}
                  title={finishBlockedReason}
                  onClick={() =>
                    respondDialog(pendingDialog.requestId, { confirmed: true })
                  }
                >
                  Approve finish
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  data-testid="finish-confirm-decline"
                  disabled={!connected || sentRequestId === pendingDialog.requestId}
                  onClick={() =>
                    respondDialog(pendingDialog.requestId, { confirmed: false })
                  }
                >
                  Decline
                </button>
                <p className="muted finish-confirm-note" data-testid="finish-confirm-note">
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
          </div>
          <div className="finish-actions-footer">
            <button
              type="button"
              className="btn-ghost gate-cancel-btn"
              data-testid="finish-cancel"
              disabled={!connected || sentRequestId === pendingDialog.requestId}
              onClick={() => respondDialog(pendingDialog.requestId, { cancelled: true })}
            >
              Cancel (no push/merge)
            </button>
          </div>
        </div>
      ) : null}

      {!update && pendingApproval === null &&
      projection.finish.selectedChoice === null &&
      projection.currentPhase === "finishing" ? (
        <div className="finish-fallback-panel" data-testid="finish-fallback">
          <p className="muted finish-fallback-note">
            No finish dialog is pending. Select an explicit finish instruction to send to Pi as a
            normal message (one send only):
          </p>
          <div className="finish-fallback">
            {projection.finish.options.map((option) => {
              const available = optionAvailable(option.id);
              const buttonClass =
                option.id === "push_pr" && available ? "primary-button" : "btn-secondary";
              return (
                <button
                  key={option.id}
                  type="button"
                  className={buttonClass}
                  data-testid={`finish-select-${option.id}`}
                  disabled={!connected || sentPrompt || !available}
                  title={optionReason(option.id)}
                  onClick={() => sendFallback(option.id, option.label)}
                >
                  {option.label}
                  {!available ? " (unavailable)" : ""}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {projection.finish.selectedChoice !== null || projection.finish.approved !== null ? (
        <div className="finish-summary" data-testid="finish-summary">
          <p data-testid="finish-selected">
            <span className="finish-summary-label">Selection:</span>{" "}
            <strong>{projection.finish.selectedChoice ?? "none"}</strong>{" "}
            {projection.finish.selectedOption ? (
              <span className="badge" data-testid="finish-selected-option">
                {projection.finish.selectedOption}
              </span>
            ) : null}
          </p>
          <p data-testid="finish-approved">
            <span className="finish-summary-label">Approved:</span>{" "}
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
          <p className="finish-summary-copy-row" data-testid="finish-branch">
            <span className="finish-summary-label">Branch:</span>{" "}
            {branch ? (
              <>
                <code className="publication-mono">{branch}</code>
                <CopyButton value={branch} label="Copy finish branch" testId="copy-finish-branch" />
              </>
            ) : (
              <span className="muted">none</span>
            )}
          </p>
          <p className="finish-summary-copy-row" data-testid="finish-commit">
            <span className="finish-summary-label">Commit:</span>{" "}
            {commit ? (
              <>
                <code className="publication-mono">{commit}</code>
                <CopyButton value={commit} label="Copy finish commit" testId="copy-finish-commit" />
              </>
            ) : (
              <span className="muted">none</span>
            )}
          </p>
          <p className="finish-summary-pr-row" data-testid="finish-pr">
            <span className="finish-summary-label">Pull request:</span>{" "}
            {!prUrl ? (
              <span className="muted">none</span>
            ) : safeHttpsUrl(prUrl) ? (
              <a
                href={prUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="finish-pr-link"
              >
                {prUrl}
              </a>
            ) : (
              <span data-testid="finish-pr-unsafe">{prUrl}</span>
            )}
            {prUrl ? (
              <span
                className={verified ? "badge badge-success" : "badge badge-info"}
                data-testid="finish-pr-source"
              >
                {verified ? <ShieldCheck size={12} /> : null}
                {verified ? "verified" : "reported"}
              </span>
            ) : null}
          </p>
          {projection.finish.parked.length > 0 ? (
            <div className="finish-findings" data-testid="finish-parked">
              <strong>Parked findings:</strong>
              <ul>
                {projection.finish.parked.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {projection.finish.deferred.length > 0 ? (
            <div className="finish-findings" data-testid="finish-deferred">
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
