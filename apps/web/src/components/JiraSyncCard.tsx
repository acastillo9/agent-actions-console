import type { ReactElement } from "react";
import type {
  JiraOutboxState,
  JiraSyncCategory,
  JiraSyncRunSnapshot,
} from "@agent-actions-console/protocol";
import {
  AlertTriangle,
  CheckCircle,
  Clock,
  ExternalLink,
  GitBranch,
  GitCommit,
  RefreshCw,
  ShieldCheck,
  Ticket,
  XCircle,
} from "./Icons";

const CATEGORY_LABELS: Record<JiraSyncCategory, string> = {
  queued: "Agent Queued",
  in_progress: "In Progress",
  waiting_for_human: "Waiting for Human",
  checkpointed: "Agent Paused",
  cancelled: "Cancelled",
  failed: "Agent Failed",
  completed: "Completed",
  in_review: "In Review",
};

function categoryLabel(category: JiraSyncCategory): string {
  return `${CATEGORY_LABELS[category]} (${category})`;
}

type SyncVisualStatus = "synced" | "pending" | "dead_letter" | "dry_run";

function computeSyncStatus(
  sync: JiraSyncRunSnapshot,
  deadLettered: boolean,
): SyncVisualStatus {
  if (deadLettered) return "dead_letter";
  if (sync.mode === "dry_run" || sync.operation?.state === "simulated") {
    return "dry_run";
  }
  const opSettled = sync.operation === null || sync.operation.state === "completed";
  if (
    sync.appliedState !== null &&
    sync.appliedState === sync.desiredState &&
    sync.appliedVersion === sync.desiredVersion &&
    opSettled
  ) {
    return "synced";
  }
  return "pending";
}

function categoryBadgeClass(category: JiraSyncCategory | null): string {
  if (category === null) return "badge jira-state-badge-none";
  switch (category) {
    case "completed":
    case "in_review":
      return "badge badge-success";
    case "waiting_for_human":
      return "badge badge-warning";
    case "failed":
      return "badge badge-danger";
    case "checkpointed":
      return "badge badge-paused";
    case "queued":
    case "in_progress":
      return "badge badge-info";
    default:
      return "badge";
  }
}

function operationBadgeClass(state: JiraOutboxState | undefined): string {
  switch (state) {
    case "completed":
      return "badge badge-success";
    case "dead_letter":
      return "badge badge-danger";
    case "pending":
    case "processing":
    case "simulated":
      return "badge badge-warning";
    default:
      return "badge";
  }
}

function modeBadgeClass(mode: JiraSyncRunSnapshot["mode"]): string {
  switch (mode) {
    case "enabled":
      return "badge badge-success";
    case "dry_run":
      return "badge badge-warning";
    default:
      return "badge";
  }
}

export interface JiraSyncCardProps {
  sync: JiraSyncRunSnapshot | null | undefined;
  canAdmin: boolean;
  onRetry?: () => void | Promise<void>;
  busy?: boolean;
  error?: string | null;
}

function safeHttpsUrl(url: string): boolean {
  if (!url.startsWith("https://")) return false;
  for (const char of url) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

function SyncLink({
  url,
  testId,
  className,
  children,
}: {
  url: string;
  testId: string;
  className?: string;
  children: string;
}): ReactElement {
  if (!safeHttpsUrl(url)) {
    return (
      <span className={className} data-testid={testId}>
        {children}
      </span>
    );
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer noopener"
      className={className ? `jira-safe-link ${className}` : "jira-safe-link"}
      data-testid={testId}
    >
      <span>{children}</span>
      <ExternalLink size={12} />
    </a>
  );
}

function SyncStatusIndicator({ status }: { status: SyncVisualStatus }): ReactElement {
  switch (status) {
    case "synced":
      return (
        <span className="jira-sync-indicator jira-sync-indicator-synced" title="Jira state synced">
          <CheckCircle size={16} />
          <span>Synced</span>
        </span>
      );
    case "dead_letter":
      return (
        <span className="jira-sync-indicator jira-sync-indicator-dead-letter" title="Dead-letter sync error">
          <XCircle size={16} />
          <span>Dead-letter</span>
        </span>
      );
    case "dry_run":
      return (
        <span className="jira-sync-indicator jira-sync-indicator-dry-run" title="Dry-run mode">
          <AlertTriangle size={16} />
          <span>Dry-run</span>
        </span>
      );
    default:
      return (
        <span className="jira-sync-indicator jira-sync-indicator-pending" title="Sync in flight or pending">
          <Clock size={16} />
          <span>In flight</span>
        </span>
      );
  }
}

export function JiraSyncCard({
  sync,
  canAdmin,
  onRetry,
  busy,
  error,
}: JiraSyncCardProps): ReactElement | null {
  if (!sync) return null;
  const operation = sync.operation;
  const deadLettered = operation?.state === "dead_letter" || sync.deadLetterCount > 0;
  const lastErrorCategory = sync.lastErrorCategory ?? operation?.lastErrorCategory ?? null;
  const lastErrorCode = sync.lastErrorCode ?? operation?.lastErrorCode ?? null;
  const syncStatus = computeSyncStatus(sync, deadLettered);
  const mode = sync.mode ?? "disabled";

  return (
    <section
      className="panel jira-sync-card"
      aria-label="Jira synchronization"
      data-testid="jira-sync-card"
      data-desired-state={sync.desiredState}
      data-applied-state={sync.appliedState ?? "none"}
      data-operation-state={operation?.state ?? "none"}
      data-dead-letter={deadLettered ? "true" : "false"}
      data-mode={mode}
    >
      <header className="jira-sync-header">
        <div className="jira-sync-title-row">
          <div className="jira-sync-title-group">
            <span className="card-icon-chip card-icon-info" aria-hidden="true">
              <Ticket size={15} />
            </span>
            <h2>Jira synchronization</h2>
          </div>
          <p className="jira-sync-mode-pill" data-testid="jira-sync-mode">
            <span className="sr-only">Mode: </span>
            <strong className={modeBadgeClass(mode)}>{mode}</strong>
          </p>
        </div>

        {sync.mode === "dry_run" ? (
          <div className="warning-banner jira-dry-run-banner" role="status">
            <AlertTriangle size={15} className="jira-callout-icon" />
            <div className="jira-dry-run-copy">
              <span className="badge badge-warning jira-dry-run-pill" data-testid="jira-sync-dry-run-badge">
                dry-run · no Jira writes
              </span>
              <span className="jira-dry-run-note">
                Outbox transitions are simulated locally; Jira Cloud is not mutated.
              </span>
            </div>
          </div>
        ) : null}

        <div className="jira-issue-header">
          <p className="jira-issue-row" data-testid="jira-sync-issue">
            <SyncLink url={sync.issueUrl} testId="jira-issue-link" className="jira-issue-key-link">
              {sync.issueKey}
            </SyncLink>
            <span className="muted jira-issue-meta">
              {sync.siteKey} · {sync.projectKey} · {sync.siteUrl}
            </span>
          </p>
          <p className="muted jira-work-item-row" data-testid="jira-sync-work-item">
            <span>
              Work item <code>{sync.workItemId.slice(0, 8)}</code>
            </span>
            <span className="badge jira-work-item-state">{sync.workItemState}</span>
            <span>
              revision <code>{sync.issueRevision || "unknown"}</code>
            </span>
          </p>
        </div>
      </header>

      <div
        className={`jira-sync-compare jira-sync-compare-${syncStatus}`}
        data-testid="jira-sync-compare"
        data-sync-status={syncStatus}
      >
        <div className="jira-sync-compare-header">
          <span className="card-section-label">Desired vs Applied</span>
          <SyncStatusIndicator status={syncStatus} />
        </div>

        <div className="jira-sync-compare-grid">
          <div
            className="jira-sync-slot"
            data-testid="jira-sync-desired"
            data-state={sync.desiredState}
          >
            <span className="jira-sync-slot-label">Desired Jira state</span>
            <strong className={`${categoryBadgeClass(sync.desiredState)} jira-sync-category-pill`}>
              {categoryLabel(sync.desiredState)}
            </strong>
            <span className="muted jira-sync-version tabular-nums">v{sync.desiredVersion}</span>
          </div>

          <div
            className="jira-sync-slot"
            data-testid="jira-sync-applied"
            data-state={sync.appliedState ?? "none"}
          >
            <span className="jira-sync-slot-label">Applied Jira state</span>
            <strong className={`${categoryBadgeClass(sync.appliedState)} jira-sync-category-pill`}>
              {sync.appliedState === null ? "not applied" : categoryLabel(sync.appliedState)}
            </strong>
            {sync.appliedVersion !== null ? (
              <span className="muted jira-sync-version tabular-nums">v{sync.appliedVersion}</span>
            ) : (
              <span className="muted jira-sync-version">—</span>
            )}
          </div>
        </div>

        <p
          className="jira-sync-operation-row"
          data-testid="jira-sync-operation"
          data-state={operation?.state ?? "none"}
        >
          <span className="jira-sync-op-label">Outbox operation</span>
          <strong className={operationBadgeClass(operation?.state)}>
            {operation?.state ?? "none"}
          </strong>
          {operation ? (
            <span className="muted tabular-nums">attempts {operation.attempts}</span>
          ) : null}
          {operation && operation.state === "pending" ? (
            <span className="muted jira-sync-retry-time">
              next retry <code>{operation.nextAttemptAt}</code>
            </span>
          ) : null}
        </p>
      </div>

      <div className="jira-timeline">
        {sync.lastTransition ? (
          <div className="jira-timeline-row" data-testid="jira-sync-last-transition">
            <CheckCircle size={14} className="jira-timeline-icon jira-timeline-icon-success" />
            <p className="jira-timeline-text">
              Last successful transition:{" "}
              <strong>{sync.lastTransition.statusName ?? "unknown"}</strong>
              {sync.lastTransition.id ? (
                <span className="muted">
                  {" "}
                  (id <code>{sync.lastTransition.id}</code>)
                </span>
              ) : null}
              <span className="muted jira-timeline-time"> · {sync.lastTransition.at}</span>
            </p>
          </div>
        ) : (
          <div className="jira-timeline-row jira-timeline-row-empty" data-testid="jira-sync-last-transition-none">
            <Clock size={14} className="jira-timeline-icon" />
            <p className="muted jira-timeline-text">No Jira transition has been applied yet.</p>
          </div>
        )}

        {sync.lastComment ? (
          <div className="jira-timeline-row" data-testid="jira-sync-last-comment">
            <Clock size={14} className="jira-timeline-icon" />
            <p className="muted jira-timeline-text">
              Last sync comment: <code>{sync.lastComment.id ?? "unknown"}</code> ·{" "}
              {sync.lastComment.at}
            </p>
          </div>
        ) : null}
      </div>

      {lastErrorCategory || lastErrorCode || deadLettered ? (
        <div
          className={
            deadLettered || operation?.state === "dead_letter"
              ? "jira-error-callout jira-error-callout-dead-letter"
              : "jira-error-callout jira-error-callout-retryable"
          }
          role="status"
          data-testid="jira-sync-error"
          data-retryable={deadLettered || operation?.state === "dead_letter" ? "false" : "true"}
        >
          {deadLettered || operation?.state === "dead_letter" ? (
            <XCircle size={16} className="jira-callout-icon" />
          ) : (
            <AlertTriangle size={16} className="jira-callout-icon" />
          )}
          <div className="jira-error-body">
            <p className="jira-error-headline">
              {deadLettered || operation?.state === "dead_letter"
                ? "Dead-letter sync error"
                : "Retryable sync error"}
              : <strong>{lastErrorCategory ?? "unknown"}</strong>
              {lastErrorCode ? (
                <>
                  {" "}
                  (<code>{lastErrorCode}</code>)
                </>
              ) : null}
            </p>
            {sync.deadLetterCount > 0 ? (
              <p className="jira-error-count tabular-nums">
                {sync.deadLetterCount} dead-letter operation(s)
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {canAdmin && operation?.state === "dead_letter" ? (
        <button
          type="button"
          className="btn-danger jira-retry-btn"
          data-testid="jira-sync-retry"
          disabled={busy === true}
          onClick={() => void onRetry?.()}
        >
          <RefreshCw size={14} />
          <span>{busy ? "Retrying…" : "Retry dead-letter Jira sync"}</span>
        </button>
      ) : null}

      {error ? (
        <p className="error jira-action-error" role="alert" data-testid="jira-sync-action-error">
          {error}
        </p>
      ) : null}

      {sync.verifiedPublication ? (
        <div
          className="jira-verified-pr-card"
          data-testid="jira-verified-pr"
          data-receipt-id={sync.verifiedPublication.receiptId}
        >
          <ShieldCheck size={18} className="jira-verified-pr-icon" />
          <div className="jira-verified-pr-content">
            <div className="jira-verified-pr-headline">
              <h3>Verified GitHub PR evidence</h3>
              <span className="badge badge-success tabular-nums">
                PR #{sync.verifiedPublication.prNumber}
              </span>
            </div>
            <p className="jira-verified-pr-link-row">
              <SyncLink
                url={sync.verifiedPublication.prUrl}
                testId="jira-verified-pr-link"
                className="jira-verified-pr-link"
              >
                {sync.verifiedPublication.prUrl}
              </SyncLink>
            </p>
            <div className="jira-verified-pr-meta">
              <span className="jira-verified-pr-chip">
                Receipt <code>{sync.verifiedPublication.receiptId}</code>
              </span>
              <span className="jira-verified-pr-chip">
                <GitBranch size={11} />
                <code>{sync.verifiedPublication.branch}</code>
              </span>
              <span className="jira-verified-pr-chip">
                <GitCommit size={11} />
                <code>{sync.verifiedPublication.headSha.slice(0, 12)}</code>
              </span>
              <span className="jira-verified-pr-time">
                verified {sync.verifiedPublication.verifiedAt}
              </span>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
