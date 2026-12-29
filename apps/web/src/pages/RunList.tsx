import { useCallback, useEffect, useState } from "react";
import {
  ApiError,
  listRuns,
  type OperatorSessionInfo,
  type RunListQuery,
  type RunSummary,
} from "../api/runs";
import { NewRun } from "../components/NewRun";
import { RolloutBadge } from "../components/RolloutBadge";

export interface RunListProps {
  onOpen: (runId: string) => void;
  onLogout: () => void | Promise<void>;
  onUnauthorized?: () => void;
  session?: OperatorSessionInfo | null;
}

function shortSha(sha: string): string {
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

export function RunList({ onOpen, onLogout, onUnauthorized, session }: RunListProps) {
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [jiraQuery, setJiraQuery] = useState("");
  const [appliedJiraQuery, setAppliedJiraQuery] = useState("");

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const trimmed = appliedJiraQuery.trim();
      const filter: RunListQuery = trimmed
        ? /^\d+$/.test(trimmed)
          ? { jiraIssueId: trimmed }
          : { jiraIssueKey: trimmed }
        : {};
      const next = await listRuns(100, filter);
      setRuns(next);
      setError(null);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        onUnauthorized?.();
        return;
      }
      setError(caught instanceof Error ? caught.message : "Failed to load runs");
    }
  }, [onUnauthorized, appliedJiraQuery]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, 1_500);
    return () => clearInterval(timer);
  }, [refresh]);

  return (
    <div className="app run-list-page" data-testid="run-list-page">
      <header className="topbar">
        <div className="brand">
          <h1>Agent Actions Console</h1>
          <p className="subtitle">GitHub Actions control plane · authorized operator console</p>
        </div>
        <div className="run-list-actions">
          {session?.user ? (
            <span className="muted" data-testid="signed-in-user">
              {session.user.login}
            </span>
          ) : null}
          <RolloutBadge rollout={session?.rollout} />
          <button type="button" data-testid="logout-button" onClick={() => void onLogout()}>
            Sign out
          </button>
        </div>
      </header>
      <main className="run-list-main">
        {session?.repositories !== undefined && session.canDispatch === true ? (
          <NewRun
            repositories={session.repositories}
            allowedModels={session.allowedModels}
            onCreated={onOpen}
          />
        ) : null}
        <section className="panel" aria-label="Runs" data-testid="run-list">
          <h2>Runs</h2>
          <form
            className="run-filter"
            onSubmit={(event) => {
              event.preventDefault();
              setAppliedJiraQuery(jiraQuery);
            }}
          >
            <label htmlFor="jira-filter-input">Jira issue key or immutable id</label>
            <input
              id="jira-filter-input"
              data-testid="jira-filter-input"
              value={jiraQuery}
              onChange={(event) => setJiraQuery(event.target.value)}
              placeholder="PROJ-123 or 10001"
            />
            <button type="submit" data-testid="jira-filter-submit">
              Filter
            </button>
            {appliedJiraQuery ? (
              <button
                type="button"
                data-testid="jira-filter-clear"
                onClick={() => {
                  setJiraQuery("");
                  setAppliedJiraQuery("");
                }}
              >
                Clear
              </button>
            ) : null}
          </form>
          {error ? (
            <div className="error-banner" role="alert" data-testid="run-list-error">
              {error}
            </div>
          ) : null}
          {runs === null && error === null ? <p className="muted">Loading runs…</p> : null}
          {runs !== null && runs.length === 0 ? (
            <p className="empty" data-testid="run-list-empty">
              No runs have registered yet. Dispatch the trusted workflow or start one from the
              dashboard to begin.
            </p>
          ) : null}
          {runs !== null && runs.length > 0 ? (
            <ul className="run-items">
              {runs.map((run) => (
                <li key={run.id} className="run-item" data-testid="run-item" data-run-id={run.id}>
                  <a
                    href={`/runs/${run.id}`}
                    onClick={(event) => {
                      event.preventDefault();
                      onOpen(run.id);
                    }}
                  >
                    <span className="run-repo" data-testid="run-item-repo">
                      {run.repository.owner}/{run.repository.name}
                    </span>
                    <span className="badge" data-testid="run-item-status" data-status={run.status}>
                      {run.status}
                    </span>
                    {run.factoryState ? (
                      <span
                        className="badge"
                        data-testid="run-item-factory"
                        data-factory-state={run.factoryState}
                      >
                        factory: {run.factoryState}
                      </span>
                    ) : null}
                    {run.jiraSync ? (
                      <span
                        className="badge"
                        data-testid="run-item-jira-sync"
                        data-desired-state={run.jiraSync.desiredState}
                        data-applied-state={run.jiraSync.appliedState ?? "none"}
                        data-operation-state={run.jiraSync.operation?.state ?? "none"}
                        data-dead-letter={run.jiraSync.deadLetterCount > 0 ? "true" : "false"}
                      >
                        Jira sync: {run.jiraSync.desiredState} ·{" "}
                        {run.jiraSync.operation?.state ?? "none"}
                        {run.jiraSync.deadLetterCount > 0 ? " · dead-letter" : ""}
                      </span>
                    ) : null}
                    <span className="run-meta-line">
                      {run.githubRunId !== null
                        ? `run ${run.githubRunId}.${run.githubRunAttempt ?? 1}`
                        : "pending dispatch"}
                      {" · "}
                      {run.ref} @ {shortSha(run.sha)}
                      {run.dispatchState ? ` · dispatch: ${run.dispatchState}` : ""}
                    </span>
                    <span className="run-meta-line muted">
                      Runner: {run.runnerConnected ? "connected" : "not connected"}
                      {run.model ? ` · Model: ${run.model}` : ""}
                      {run.thinkingLevel ? ` (${run.thinkingLevel})` : ""}
                      {run.startMode ? ` · Start: ${run.startMode}` : ""}
                      {run.supervisionPolicy ? ` · Policy: ${run.supervisionPolicy}` : ""}
                      {run.factoryState ? ` · Factory: ${run.factoryState}` : ""}
                      {run.bootstrapState && run.bootstrapState !== "not_required"
                        ? ` · Bootstrap: ${run.bootstrapState}`
                        : ""}
                      {run.source
                        ? ` · Source: Jira ${run.source.siteKey} ${run.source.issueKey} (${run.source.state})`
                        : ""}
                      {run.endedAt ? ` · Ended: ${run.endedAt}` : ` · Updated: ${run.updatedAt}`}
                    </span>
                    {run.source ? (
                      <span className="run-meta-line muted" data-testid="run-item-source">
                        Jira:{" "}
                        {run.source.issueUrl.startsWith("https://") ? (
                          <a
                            href={run.source.issueUrl}
                            target="_blank"
                            rel="noreferrer noopener"
                            data-testid="run-item-source-link"
                          >
                            {run.source.issueKey}
                          </a>
                        ) : (
                          run.source.issueKey
                        )}{" "}
                        · {run.source.projectKey} · source state: {run.source.state}
                        {run.jiraSync
                          ? ` · applied: ${run.jiraSync.appliedState ?? "none"}`
                          : ""}
                      </span>
                    ) : null}
                    {run.jiraSync?.verifiedPublication ? (
                      <span className="run-meta-line muted" data-testid="run-item-verified-pr">
                        Verified PR #{run.jiraSync.verifiedPublication.prNumber}:{" "}
                        {run.jiraSync.verifiedPublication.prUrl.startsWith("https://") ? (
                          <a
                            href={run.jiraSync.verifiedPublication.prUrl}
                            target="_blank"
                            rel="noreferrer noopener"
                          >
                            {run.jiraSync.verifiedPublication.prUrl}
                          </a>
                        ) : (
                          run.jiraSync.verifiedPublication.prUrl
                        )}
                      </span>
                    ) : null}
                    {run.bootstrapError ? (
                      <span className="run-meta-line error" data-testid="run-bootstrap-error">
                        {run.bootstrapError}
                      </span>
                    ) : null}
                    {run.dispatchError ? (
                      <span className="run-meta-line error" data-testid="run-dispatch-error">
                        {run.dispatchError}
                      </span>
                    ) : null}
                  </a>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      </main>
    </div>
  );
}
