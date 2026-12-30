import type { ReactElement } from "react";
import type {
  ControlRunStatus,
  PublicationSnapshot,
  RunFinalizedPayload,
  VerifiedPublicationReceipt,
} from "@agent-actions-console/protocol";
import { CopyButton } from "./CopyButton";
import {
  AlertTriangle,
  CheckCircle,
  Clock,
  ExternalLink,
  GitBranch,
  GitCommit,
  GitPullRequest,
  Pause,
  ShieldCheck,
  Square,
  XCircle,
} from "./Icons";

export interface RunResultProps {
  result: (RunFinalizedPayload & { timestamp?: string }) | null;
  status: ControlRunStatus;
  errorSummary: string | null;
  publication?: PublicationSnapshot | null;
}

type OutcomeTone = "completed" | "failed" | "checkpointed" | "cancelled" | "neutral";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function safeHttpsUrl(url: string): boolean {
  if (!url.startsWith("https://")) return false;
  for (const char of url) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

function resolveOutcomeTone(status: string): OutcomeTone {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
    case "disconnected":
      return "failed";
    case "checkpointed":
      return "checkpointed";
    case "cancelled":
      return "cancelled";
    default:
      return "neutral";
  }
}

function outcomeBadgeClass(tone: OutcomeTone): string {
  switch (tone) {
    case "completed":
      return "badge badge-success";
    case "failed":
      return "badge badge-danger";
    case "checkpointed":
      return "badge badge-paused";
    case "cancelled":
      return "badge result-badge-cancelled";
    default:
      return "badge badge-info";
  }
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

function OutcomeIcon({ tone }: { tone: OutcomeTone }): ReactElement {
  switch (tone) {
    case "completed":
      return <CheckCircle size={17} />;
    case "failed":
      return <XCircle size={17} />;
    case "checkpointed":
      return <Pause size={17} />;
    case "cancelled":
      return <Square size={15} />;
    default:
      return <Clock size={17} />;
  }
}

function SafeResultLink({
  url,
  testId,
  className,
}: {
  url: string;
  testId: string;
  className?: string;
}): ReactElement {
  if (!safeHttpsUrl(url)) {
    return (
      <span className={className} data-testid={testId}>
        {url}
      </span>
    );
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer noopener"
      className={className ? `result-safe-link ${className}` : "result-safe-link"}
      data-testid={testId}
    >
      <span>{url}</span>
      <ExternalLink size={12} />
    </a>
  );
}

function VerifiedReceiptCard({ receipt }: { receipt: VerifiedPublicationReceipt }): ReactElement {
  return (
    <div
      className="result-verified-receipt"
      data-testid="verified-publication-receipt"
      data-receipt-id={receipt.receiptId}
    >
      <ShieldCheck size={18} className="result-verified-receipt-icon" />
      <div className="result-verified-receipt-body">
        <div className="result-verified-receipt-header">
          <strong>Verified PR receipt</strong>
          <span className="badge badge-success tabular-nums">PR #{receipt.prNumber}</span>
        </div>
        <p className="result-verified-receipt-pr">
          <SafeResultLink
            url={receipt.prUrl}
            testId="verified-publication-pr"
            className="result-verified-receipt-link"
          />
        </p>
        <p className="result-verified-receipt-id">
          Receipt <code>{receipt.receiptId}</code> ({receipt.verificationSource},{" "}
          {receipt.verifiedAt})
        </p>
        <div className="result-verified-receipt-meta">
          <span className="result-verified-chip">
            Candidate <code>{receipt.candidateHash.slice(0, 12)}</code>
          </span>
          <span className="result-verified-chip">
            base{" "}
            <code>
              {receipt.baseRef}@{receipt.baseSha.slice(0, 12)}
            </code>
          </span>
          <span className="result-verified-chip">
            head{" "}
            <code>
              {receipt.branch}@{receipt.headSha.slice(0, 12)}
            </code>
          </span>
        </div>
      </div>
    </div>
  );
}

export function RunResult({
  result,
  status,
  errorSummary,
  publication,
}: RunResultProps): ReactElement | null {
  const error = result?.error ?? errorSummary;
  if (!result && !error && !publication) return null;

  const resolvedStatus = result?.status ?? status;
  const outcomeTone = resolveOutcomeTone(resolvedStatus);
  const verified = result?.pullRequest?.verified === true || result?.publicationReceipt != null;
  const receipt = publication?.receipt ?? result?.publicationReceipt ?? null;

  return (
    <section
      className={`panel run-result run-result-${outcomeTone}`}
      aria-label="Run result"
      data-testid="run-result"
      data-status={resolvedStatus}
    >
      <header
        className={`result-outcome-banner result-outcome-banner-${outcomeTone}`}
        data-testid="result-outcome-banner"
        data-outcome={outcomeTone}
      >
        <div className="result-outcome-top">
          <div className="result-outcome-title">
            <span className="result-outcome-icon" aria-hidden="true">
              <OutcomeIcon tone={outcomeTone} />
            </span>
            <h2>Run result</h2>
          </div>
          <span className={outcomeBadgeClass(outcomeTone)}>
            <strong data-testid="result-status">{resolvedStatus}</strong>
          </span>
        </div>
        {result ? (
          <p className="result-reason" data-testid="result-reason">
            Reason: <code>{result.reason}</code>
          </p>
        ) : null}
      </header>

      {result ? (
        <div className="result-body">
          {result.summary ? (
            <div className="result-summary" data-testid="result-summary">
              {result.summary}
            </div>
          ) : null}

          <div className="result-git-chips">
            {result.branch ? (
              <div className="result-git-chip" data-testid="result-branch">
                <GitBranch size={13} className="result-chip-icon" />
                <span className="result-chip-label">Branch</span>
                <code className="result-chip-code">{result.branch}</code>
                <CopyButton
                  value={result.branch}
                  label="Copy result branch"
                  testId="copy-result-branch"
                />
              </div>
            ) : (
              <p className="muted result-empty-line" data-testid="result-branch-none">
                No branch was published.
              </p>
            )}

            {result.commit ? (
              <div className="result-git-chip" data-testid="result-commit">
                <GitCommit size={13} className="result-chip-icon" />
                <span className="result-chip-label">Commit</span>
                <code className="result-chip-code">{result.commit}</code>
                <CopyButton
                  value={result.commit}
                  label="Copy result commit"
                  testId="copy-result-commit"
                />
              </div>
            ) : null}
          </div>

          {result.pullRequest ? (
            <div
              className={`result-pr-row ${verified ? "result-pr-row-verified" : "result-pr-row-reported"}`}
              data-testid="result-pr"
              data-pr-source={verified ? "verified" : "reported"}
            >
              <div className="result-pr-head">
                <span className="result-pr-label">
                  <GitPullRequest size={13} />
                  <span>Pull request</span>
                </span>
                <span
                  className={
                    verified
                      ? "badge badge-success result-pr-badge"
                      : "badge badge-warning result-pr-badge result-pr-badge-reported"
                  }
                  data-testid="result-pr-verified"
                >
                  {verified ? <ShieldCheck size={12} /> : <AlertTriangle size={12} />}
                  <span>{verified ? "host/GitHub verified" : "reported (unverified)"}</span>
                </span>
              </div>
              <div className="result-pr-url-wrap">
                <SafeResultLink url={result.pullRequest.url} testId="result-pr-url" />
              </div>
            </div>
          ) : (
            <p className="muted result-empty-line" data-testid="result-pr-none">
              No pull request was created.
            </p>
          )}

          {result.artifacts.length > 0 ? (
            <div className="result-artifacts-section" data-testid="result-artifacts">
              <div className="result-section-heading">
                <h3 className="card-section-label">Artifacts</h3>
                <span className="count-pill tabular-nums">{result.artifacts.length}</span>
              </div>
              <ul className="result-artifact-list">
                {result.artifacts.map((artifact) => (
                  <li
                    key={`${artifact.path}-${artifact.sha256}`}
                    className="result-artifact-row"
                    data-testid="result-artifact"
                  >
                    <div className="result-artifact-info">
                      <span className="result-artifact-name">{artifact.name}</span>
                      <code className="result-artifact-path">{artifact.path}</code>
                    </div>
                    <span className="badge result-artifact-bytes tabular-nums">
                      {formatBytes(artifact.bytes)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {publication ? (
        <div
          className="result-publication-section"
          data-testid="publication-summary"
          data-publication-state={publication.state}
        >
          <div className="result-publication-header">
            <h3 className="card-section-label">Publication</h3>
            <p className="result-publication-state" data-testid="publication-state">
              <span className="sr-only">State: </span>
              <strong className={publicationStateBadgeClass(publication.state)}>
                {publication.state}
              </strong>
            </p>
          </div>
          {publication.candidate ? (
            <p className="muted result-publication-candidate" data-testid="publication-candidate-summary">
              <code>{publication.candidate.baseRef}</code> @{" "}
              <code>{publication.candidate.baseSha.slice(0, 12)}</code> →{" "}
              <code>{publication.candidate.branch}</code> @{" "}
              <code>{publication.candidate.headSha.slice(0, 12)}</code>
            </p>
          ) : null}
          {publication.failure ? (
            <div className="result-error-callout" data-testid="publication-failure">
              <XCircle size={15} className="result-callout-icon" />
              <span>
                <strong>{publication.failure.code}</strong>: {publication.failure.message}
              </span>
            </div>
          ) : null}
          {receipt ? <VerifiedReceiptCard receipt={receipt} /> : null}
        </div>
      ) : receipt ? (
        <VerifiedReceiptCard receipt={receipt} />
      ) : null}

      {error ? (
        <div className="result-error-callout" role="alert" data-testid="result-error">
          <XCircle size={15} className="result-callout-icon" />
          <span>{error}</span>
        </div>
      ) : null}
    </section>
  );
}
