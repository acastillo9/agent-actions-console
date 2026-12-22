import type { JiraSyncCategory, JiraSyncRunSnapshot } from "@agent-actions-console/protocol";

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
  children,
}: {
  url: string;
  testId: string;
  children: string;
}) {
  if (!safeHttpsUrl(url)) {
    return <span data-testid={testId}>{children}</span>;
  }
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer noopener"
      data-testid={testId}
    >
      {children}
    </a>
  );
}

export function JiraSyncCard({ sync, canAdmin, onRetry, busy, error }: JiraSyncCardProps) {
  if (!sync) return null;
  const operation = sync.operation;
  const deadLettered = operation?.state === "dead_letter" || sync.deadLetterCount > 0;
  const lastErrorCategory = sync.lastErrorCategory ?? operation?.lastErrorCategory ?? null;
  const lastErrorCode = sync.lastErrorCode ?? operation?.lastErrorCode ?? null;
  return (
    <section
      className="panel jira-sync-card"
      aria-label="Jira synchronization"
      data-testid="jira-sync-card"
      data-desired-state={sync.desiredState}
      data-applied-state={sync.appliedState ?? "none"}
      data-operation-state={operation?.state ?? "none"}
      data-dead-letter={deadLettered ? "true" : "false"}
      data-mode={sync.mode ?? "disabled"}
    >
      <h2>Jira synchronization</h2>
      <p data-testid="jira-sync-mode">
        Mode: <strong>{sync.mode ?? "disabled"}</strong>
        {sync.mode === "dry_run" ? (
          <span className="badge" data-testid="jira-sync-dry-run-badge">
            dry-run · no Jira writes
          </span>
        ) : null}
      </p>
      <p data-testid="jira-sync-issue">
        Jira:{" "}
        <SyncLink url={sync.issueUrl} testId="jira-issue-link">
          {sync.issueKey}
        </SyncLink>{" "}
        <span className="muted">
          · {sync.siteKey} · {sync.projectKey} · site {sync.siteUrl}
        </span>
      </p>
      <p className="muted" data-testid="jira-sync-work-item">
        Work item <code>{sync.workItemId.slice(0, 8)}</code> · state{" "}
        <strong>{sync.workItemState}</strong> · revision{" "}
        <code>{sync.issueRevision || "unknown"}</code>
      </p>
      <p data-testid="jira-sync-desired" data-state={sync.desiredState}>
        Desired Jira state: <strong>{categoryLabel(sync.desiredState)}</strong> (v
        {sync.desiredVersion})
      </p>
      <p data-testid="jira-sync-applied" data-state={sync.appliedState ?? "none"}>
        Applied Jira state:{" "}
        <strong>
          {sync.appliedState === null ? "not applied" : categoryLabel(sync.appliedState)}
        </strong>
        {sync.appliedVersion !== null ? ` (v${sync.appliedVersion})` : ""}
      </p>
      <p data-testid="jira-sync-operation" data-state={operation?.state ?? "none"}>
        Outbox operation: <strong>{operation?.state ?? "none"}</strong>
        {operation ? ` · attempts ${operation.attempts}` : ""}
        {operation && operation.state === "pending" ? ` · next retry ${operation.nextAttemptAt}` : ""}
      </p>
      {sync.lastTransition ? (
        <p data-testid="jira-sync-last-transition">
          Last successful transition:{" "}
          <strong>{sync.lastTransition.statusName ?? "unknown"}</strong>
          {sync.lastTransition.id ? ` (id ${sync.lastTransition.id})` : ""} ·{" "}
          {sync.lastTransition.at}
        </p>
      ) : (
        <p className="muted" data-testid="jira-sync-last-transition-none">
          No Jira transition has been applied yet.
        </p>
      )}
      {sync.lastComment ? (
        <p className="muted" data-testid="jira-sync-last-comment">
          Last sync comment: {sync.lastComment.id ?? "unknown"} · {sync.lastComment.at}
        </p>
      ) : null}
      {lastErrorCategory || lastErrorCode || deadLettered ? (
        <p
          className="error"
          role="status"
          data-testid="jira-sync-error"
          data-retryable={
            deadLettered || operation?.state === "dead_letter" ? "false" : "true"
          }
        >
          {deadLettered || operation?.state === "dead_letter"
            ? "Dead-letter sync error"
            : "Retryable sync error"}
          : <strong>{lastErrorCategory ?? "unknown"}</strong>
          {lastErrorCode ? ` (${lastErrorCode})` : ""}
          {sync.deadLetterCount > 0 ? ` · ${sync.deadLetterCount} dead-letter operation(s)` : ""}
        </p>
      ) : null}
      {sync.verifiedPublication ? (
        <div data-testid="jira-verified-pr" data-receipt-id={sync.verifiedPublication.receiptId}>
          <h3>Verified GitHub PR evidence</h3>
          <p>
            PR #{sync.verifiedPublication.prNumber}:{" "}
            <SyncLink url={sync.verifiedPublication.prUrl} testId="jira-verified-pr-link">
              {sync.verifiedPublication.prUrl}
            </SyncLink>
          </p>
          <p className="muted">
            Receipt <code>{sync.verifiedPublication.receiptId}</code> ·{" "}
            <code>{sync.verifiedPublication.branch}</code> @{" "}
            <code>{sync.verifiedPublication.headSha.slice(0, 12)}</code> · verified{" "}
            {sync.verifiedPublication.verifiedAt}
          </p>
        </div>
      ) : null}
      {canAdmin && operation?.state === "dead_letter" ? (
        <button
          type="button"
          data-testid="jira-sync-retry"
          disabled={busy === true}
          onClick={() => void onRetry?.()}
        >
          {busy ? "Retrying…" : "Retry dead-letter Jira sync"}
        </button>
      ) : null}
      {error ? (
        <p className="error" role="alert" data-testid="jira-sync-action-error">
          {error}
        </p>
      ) : null}
    </section>
  );
}
