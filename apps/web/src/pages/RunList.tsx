import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import {
  isTerminalRunStatus,
  type ControlRunStatus,
  type FactoryState,
  type JiraSyncRunSnapshot,
} from "@agent-actions-console/protocol";
import {
  ApiError,
  listRuns,
  type OperatorSessionInfo,
  type RunListQuery,
  type RunSummary,
} from "../api/runs";
import { AppHeader } from "../components/AppHeader";
import { factoryStatusLabel } from "../components/factoryStatus";
import {
  AlertTriangle,
  CheckCircle,
  Clock,
  Cpu,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  Play,
  Plus,
  Search,
  Ticket,
  XCircle,
} from "../components/Icons";
import { PrFeedback } from "../components/PrFeedback";
import { NewRun } from "../components/NewRun";
import { safeHttpsUrl } from "../components/publicationEvidence";

export interface RunListProps {
  onOpen: (runId: string) => void;
  onLogout: () => void | Promise<void>;
  onUnauthorized?: () => void;
  session?: OperatorSessionInfo | null;
}

type StatusFilter = "all" | "active" | "needs_attention" | "completed" | "paused" | "failed";
type RunAccent = "active" | "attention" | "success" | "danger" | "paused" | "neutral";

function shortSha(sha: string): string {
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

function formatTimestamp(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(parsed);
  } catch {
    return iso;
  }
}

function hasDeadLetterSync(sync: JiraSyncRunSnapshot | undefined): boolean {
  if (!sync) return false;
  return sync.deadLetterCount > 0 || sync.operation?.state === "dead_letter";
}

function isNeedsAttention(run: RunSummary): boolean {
  if (isTerminalRunStatus(run.status)) return false;
  return (
    run.status === "waiting_for_input" ||
    run.factoryState === "waiting_for_approval" ||
    run.factoryState === "waiting_for_human_input" ||
    run.jiraSync?.desiredState === "waiting_for_human"
  );
}

function isActiveRun(run: RunSummary): boolean {
  return (
    run.status === "queued" ||
    run.status === "runner_connecting" ||
    run.status === "ready" ||
    run.status === "running"
  );
}

function isCompletedRun(run: RunSummary): boolean {
  return run.status === "completed";
}

function isPausedRun(run: RunSummary): boolean {
  return run.status === "checkpointed" || run.factoryState === "checkpointed";
}

function isFailedOrSyncAlert(run: RunSummary): boolean {
  return run.status === "failed" || hasDeadLetterSync(run.jiraSync);
}

function matchesStatusFilter(run: RunSummary, filter: StatusFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "active":
      return isActiveRun(run);
    case "needs_attention":
      return isNeedsAttention(run);
    case "completed":
      return isCompletedRun(run);
    case "paused":
      return isPausedRun(run);
    case "failed":
      return isFailedOrSyncAlert(run);
  }
}

function matchesQuickSearch(run: RunSummary, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (needle.length === 0) return true;
  const fields: Array<string | null | undefined> = [
    `${run.repository.owner}/${run.repository.name}`,
    run.ref,
    run.branch,
    run.sha,
    run.model,
    run.id,
    run.githubRunId !== null ? String(run.githubRunId) : null,
    run.source?.issueKey,
    run.source?.projectKey,
  ];
  return fields.some((field) => field !== null && field !== undefined && field.toLowerCase().includes(needle));
}

function getRunAccent(run: RunSummary): RunAccent {
  if (isFailedOrSyncAlert(run)) return "danger";
  if (isNeedsAttention(run)) return "attention";
  if (isPausedRun(run)) return "paused";
  if (isCompletedRun(run)) return "success";
  if (isActiveRun(run)) return "active";
  return "neutral";
}

function statusBadgeTone(status: ControlRunStatus): string {
  switch (status) {
    case "completed":
      return "badge-success";
    case "failed":
    case "disconnected":
      return "badge-danger";
    case "waiting_for_input":
      return "badge-warning";
    case "checkpointed":
      return "badge-paused";
    case "queued":
    case "runner_connecting":
    case "ready":
    case "running":
      return "badge-info";
    case "cancelled":
      return "";
  }
}

function factoryBadgeTone(state: FactoryState): string {
  switch (state) {
    case "waiting_for_approval":
    case "waiting_for_human_input":
      return "badge-warning";
    case "completed":
    case "ready_for_finish":
      return "badge-success";
    case "failed":
      return "badge-danger";
    case "checkpointed":
      return "badge-paused";
    case "active":
    case "bootstrapping":
      return "badge-info";
    case "not_applicable":
    case "cancelled":
      return "";
  }
}

function jiraSyncBadgeTone(sync: JiraSyncRunSnapshot): string {
  if (hasDeadLetterSync(sync) || sync.desiredState === "failed") {
    return "badge-danger";
  }
  switch (sync.desiredState) {
    case "waiting_for_human":
      return "badge-warning";
    case "in_review":
    case "completed":
      return "badge-success";
    case "checkpointed":
      return "badge-paused";
    case "queued":
    case "in_progress":
      return "badge-info";
    case "cancelled":
      return "";
  }
}

export function RunList({
  onOpen,
  onLogout,
  onUnauthorized,
  session,
}: RunListProps): ReactElement {
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [jiraQuery, setJiraQuery] = useState("");
  const [appliedJiraQuery, setAppliedJiraQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [repoFilter, setRepoFilter] = useState("all");
  const [quickSearch, setQuickSearch] = useState("");
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const dispatchInitializedRef = useRef(false);
  const requestSeqRef = useRef(0);
  const authStoppedRef = useRef(false);

  const canShowDispatch =
    session?.canDispatch === true &&
    session.repositories !== undefined &&
    session.repositories.some((repo) => repo.role === "admin");

  const refresh = useCallback(async (): Promise<void> => {
    const seq = ++requestSeqRef.current;
    try {
      const trimmed = appliedJiraQuery.trim();
      const filter: RunListQuery = trimmed
        ? /^\d+$/.test(trimmed)
          ? { jiraIssueId: trimmed }
          : { jiraIssueKey: trimmed }
        : {};
      const next = await listRuns(100, filter);
      if (seq !== requestSeqRef.current) return;
      setRuns(next);
      setError(null);
      if (!dispatchInitializedRef.current) {
        dispatchInitializedRef.current = true;
        if (next.length === 0 && trimmed.length === 0) {
          setDispatchOpen(true);
        }
      }
    } catch (caught) {
      if (seq !== requestSeqRef.current) return;
      if (caught instanceof ApiError && caught.status === 401) {
        authStoppedRef.current = true;
        onUnauthorized?.();
        return;
      }
      setError(caught instanceof Error ? caught.message : "Failed to load runs");
    }
  }, [onUnauthorized, appliedJiraQuery]);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;

    const stopPolling = (): void => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const startPolling = (): void => {
      if (timer !== null || authStoppedRef.current || document.visibilityState === "hidden") {
        return;
      }
      timer = setInterval(() => {
        if (authStoppedRef.current || document.visibilityState === "hidden") {
          stopPolling();
          return;
        }
        void refresh();
      }, 1_500);
    };

    const handleVisibilityChange = (): void => {
      if (document.visibilityState === "hidden") {
        stopPolling();
      } else if (!authStoppedRef.current) {
        void refresh();
        startPolling();
      }
    };

    if (document.visibilityState !== "hidden" && !authStoppedRef.current) {
      void refresh();
      startPolling();
    }
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      stopPolling();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [refresh]);

  const loadedRuns = useMemo(() => runs ?? [], [runs]);

  const isDispatchOpen = canShowDispatch && dispatchOpen;

  const handleToggleDispatch = (): void => {
    dispatchInitializedRef.current = true;
    setDispatchOpen((open) => !open);
  };

  const handleCloseDispatch = (): void => {
    dispatchInitializedRef.current = true;
    setDispatchOpen(false);
  };

  const distinctRepos = useMemo(() => {
    const unique = new Set<string>();
    for (const run of loadedRuns) {
      unique.add(`${run.repository.owner}/${run.repository.name}`);
    }
    return [...unique].sort((a, b) => a.localeCompare(b));
  }, [loadedRuns]);

  const effectiveRepoFilter =
    distinctRepos.length > 1 && distinctRepos.includes(repoFilter) ? repoFilter : "all";

  useEffect(() => {
    if (runs === null || repoFilter === "all") return;
    if (distinctRepos.length <= 1 || !distinctRepos.includes(repoFilter)) {
      setRepoFilter("all");
    }
  }, [runs, distinctRepos, repoFilter]);

  const metrics = useMemo(() => {
    let active = 0;
    let needsAttention = 0;
    let completed = 0;
    let verifiedPr = 0;
    let paused = 0;
    let failed = 0;
    let deadLetter = 0;

    for (const run of loadedRuns) {
      if (isActiveRun(run)) active += 1;
      if (isNeedsAttention(run)) needsAttention += 1;
      if (isCompletedRun(run)) completed += 1;
      if (run.jiraSync?.verifiedPublication) verifiedPr += 1;
      if (isPausedRun(run)) paused += 1;
      if (isFailedOrSyncAlert(run)) failed += 1;
      if (hasDeadLetterSync(run.jiraSync)) deadLetter += 1;
    }

    return {
      all: loadedRuns.length,
      active,
      needs_attention: needsAttention,
      completed,
      verifiedPr,
      paused,
      failed,
      deadLetter,
    };
  }, [loadedRuns]);

  const filteredRuns = useMemo(() => {
    return loadedRuns.filter((run) => {
      if (!matchesStatusFilter(run, statusFilter)) return false;
      if (effectiveRepoFilter !== "all") {
        const repoName = `${run.repository.owner}/${run.repository.name}`;
        if (repoName !== effectiveRepoFilter) return false;
      }
      if (!matchesQuickSearch(run, quickSearch)) return false;
      return true;
    });
  }, [loadedRuns, statusFilter, effectiveRepoFilter, quickSearch]);

  const hasClientFilter =
    statusFilter !== "all" || effectiveRepoFilter !== "all" || quickSearch.trim().length > 0;

  const toggleKpiFilter = (facet: Exclude<StatusFilter, "all">): void => {
    setStatusFilter((current) => (current === facet ? "all" : facet));
  };

  const resetClientFilters = (): void => {
    setStatusFilter("all");
    setRepoFilter("all");
    setQuickSearch("");
  };

  const statusPills: ReadonlyArray<{
    id: StatusFilter;
    testId: string;
    label: string;
    count: number;
    attention?: boolean;
  }> = [
    { id: "all", testId: "status-filter-all", label: "All", count: metrics.all },
    { id: "active", testId: "status-filter-active", label: "Active", count: metrics.active },
    {
      id: "needs_attention",
      testId: "status-filter-needs-attention",
      label: "Needs attention",
      count: metrics.needs_attention,
      attention: true,
    },
    {
      id: "completed",
      testId: "status-filter-completed",
      label: "Completed",
      count: metrics.completed,
    },
    { id: "paused", testId: "status-filter-paused", label: "Paused", count: metrics.paused },
    { id: "failed", testId: "status-filter-failed", label: "Failed", count: metrics.failed },
  ];

  return (
    <div className="run-list-page" data-testid="run-list-page">
      <AppHeader
        subtitle="Control plane"
        rollout={session?.rollout}
        user={session?.user ?? null}
        onLogout={onLogout}
        actions={
          canShowDispatch ? (
            <button
              type="button"
              className="btn-primary run-list-dispatch-toggle"
              data-testid="dispatch-toggle-button"
              aria-label={isDispatchOpen ? "Close Dispatch run panel" : "Open Dispatch run panel"}
              aria-expanded={isDispatchOpen}
              aria-controls={isDispatchOpen ? "dispatch-drawer" : undefined}
              onClick={handleToggleDispatch}
            >
              <Plus size={14} />
              <span>Dispatch run</span>
            </button>
          ) : undefined
        }
      />

      <main className="run-list-main">
        {canShowDispatch && isDispatchOpen && session?.repositories !== undefined ? (
          <div id="dispatch-drawer" className="dispatch-drawer" data-testid="dispatch-drawer">
            <NewRun
              repositories={session.repositories}
              allowedModels={session.allowedModels}
              onCreated={onOpen}
              onClose={handleCloseDispatch}
            />
          </div>
        ) : null}

        <section
          className="kpi-strip"
          aria-label="Run health overview"
          data-testid="run-kpi-strip"
        >
          <button
            type="button"
            className="kpi-card kpi-card-active"
            data-testid="kpi-active"
            aria-pressed={statusFilter === "active"}
            onClick={() => toggleKpiFilter("active")}
          >
            <span className="kpi-card-top">
              <span className="kpi-label">Active</span>
              <span className="kpi-icon">
                <Play size={15} />
              </span>
            </span>
            <span className="kpi-value tabular-nums">{metrics.active}</span>
            <span className="kpi-sub">Queued, ready, or running</span>
          </button>

          <button
            type="button"
            className="kpi-card kpi-card-attention"
            data-testid="kpi-needs-attention"
            data-alert={metrics.needs_attention > 0 ? "true" : "false"}
            aria-pressed={statusFilter === "needs_attention"}
            onClick={() => toggleKpiFilter("needs_attention")}
          >
            <span className="kpi-card-top">
              <span className="kpi-label">Needs Attention</span>
              <span className="kpi-icon">
                <AlertTriangle size={15} />
              </span>
            </span>
            <span className="kpi-value tabular-nums">{metrics.needs_attention}</span>
            <span className="kpi-sub">
              {metrics.needs_attention > 0
                ? "Blocked runs, approvals and input requests"
                : "No runs awaiting human action"}
            </span>
          </button>

          <button
            type="button"
            className="kpi-card kpi-card-completed"
            data-testid="kpi-completed"
            aria-pressed={statusFilter === "completed"}
            onClick={() => toggleKpiFilter("completed")}
          >
            <span className="kpi-card-top">
              <span className="kpi-label">Completed runs</span>
              <span className="kpi-icon">
                <CheckCircle size={15} />
              </span>
            </span>
            <span className="kpi-value tabular-nums">{metrics.completed}</span>
            <span className="kpi-sub">
              {metrics.verifiedPr > 0
                ? `${metrics.verifiedPr} verified ${metrics.verifiedPr === 1 ? "PR" : "PRs"} across Jira runs`
                : "No verified Jira-linked PRs"}
            </span>
          </button>

          <button
            type="button"
            className="kpi-card kpi-card-danger"
            data-testid="kpi-failed"
            data-alert={metrics.failed > 0 ? "true" : "false"}
            aria-pressed={statusFilter === "failed"}
            onClick={() => toggleKpiFilter("failed")}
          >
            <span className="kpi-card-top">
              <span className="kpi-label">Failed / Sync Alerts</span>
              <span className="kpi-icon">
                <XCircle size={15} />
              </span>
            </span>
            <span className="kpi-value tabular-nums">{metrics.failed}</span>
            <span className="kpi-sub">
              {metrics.deadLetter > 0
                ? `${metrics.deadLetter} dead-letter Jira ${metrics.deadLetter === 1 ? "sync" : "syncs"}`
                : "Failed runs & sync alerts"}
            </span>
          </button>
        </section>

        <section className="panel runs-panel" aria-label="Runs" data-testid="run-list">
          <div className="runs-panel-header">
            <h2>Runs</h2>
            {runs !== null ? (
              <span className="runs-count-meta tabular-nums" data-testid="runs-count-meta">
                {hasClientFilter
                  ? `Showing ${filteredRuns.length} of ${runs.length}`
                  : `${runs.length} ${runs.length === 1 ? "run" : "runs"}`}
              </span>
            ) : null}
          </div>

          <div className="run-filter-toolbar" data-testid="run-filter-toolbar">
            <div className="run-status-pills" role="group" aria-label="Filter runs by status">
              {statusPills.map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  className={
                    pill.attention ? "status-pill status-pill-attention" : "status-pill"
                  }
                  data-testid={pill.testId}
                  data-alert={pill.attention && pill.count > 0 ? "true" : undefined}
                  aria-pressed={statusFilter === pill.id}
                  onClick={() => setStatusFilter(pill.id)}
                >
                  <span>{pill.label}</span>
                  <span className="status-pill-count tabular-nums">{pill.count}</span>
                </button>
              ))}
            </div>

            <div className="run-filter-controls">
              <div className="run-filter-local">
                <div className="quick-search-wrap">
                  <label htmlFor="quick-search-input" className="sr-only">
                    Quick filter runs
                  </label>
                  <Search size={14} className="quick-search-icon" />
                  <input
                    id="quick-search-input"
                    type="search"
                    className="quick-search-input"
                    data-testid="quick-search-input"
                    value={quickSearch}
                    onChange={(event) => setQuickSearch(event.target.value)}
                    placeholder="Filter repo, ref, SHA, model, or run id…"
                  />
                </div>

                {distinctRepos.length > 1 ? (
                  <>
                    <label htmlFor="repo-filter-select" className="sr-only">
                      Filter by repository
                    </label>
                    <select
                      id="repo-filter-select"
                      className="repo-filter-select"
                      data-testid="repo-filter-select"
                      value={effectiveRepoFilter}
                      onChange={(event) => setRepoFilter(event.target.value)}
                    >
                      <option value="all">All repositories ({distinctRepos.length})</option>
                      {distinctRepos.map((repo) => (
                        <option key={repo} value={repo}>
                          {repo}
                        </option>
                      ))}
                    </select>
                  </>
                ) : null}
              </div>

              <form
                className="run-filter"
                onSubmit={(event) => {
                  event.preventDefault();
                  setAppliedJiraQuery(jiraQuery);
                }}
              >
                <label className="run-filter-label" htmlFor="jira-filter-input">
                  <Ticket size={14} />
                  <span>Jira issue</span>
                </label>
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
            </div>
          </div>

          {error ? (
            <div className="error-banner" role="alert" data-testid="run-list-error">
              {error}
            </div>
          ) : null}

          {runs === null && error === null ? <p className="muted">Loading runs…</p> : null}

          {runs !== null && runs.length === 0 ? (
            <div className="run-list-empty-state">
              <p className="empty" data-testid="run-list-empty">
                {appliedJiraQuery
                  ? `No runs matched Jira query "${appliedJiraQuery.trim()}".`
                  : "No runs have registered yet. Dispatch the trusted workflow or start one from the dashboard to begin."}
              </p>
            </div>
          ) : null}

          {runs !== null && runs.length > 0 && filteredRuns.length === 0 ? (
            <div className="run-list-empty-state" data-testid="run-list-filtered-empty">
              <p className="empty">No loaded runs match the active filters.</p>
              <button
                type="button"
                className="btn-secondary"
                data-testid="reset-filters-button"
                onClick={resetClientFilters}
              >
                Reset filters
              </button>
            </div>
          ) : null}

          {runs !== null && filteredRuns.length > 0 ? (
            <ul className="run-items">
              {filteredRuns.map((run) => {
                const accent = getRunAccent(run);
                const statusTone = statusBadgeTone(run.status);
                const factoryTone = run.factoryState ? factoryBadgeTone(run.factoryState) : "";
                const syncTone = run.jiraSync ? jiraSyncBadgeTone(run.jiraSync) : "";
                const isDeadLetter = hasDeadLetterSync(run.jiraSync);
                const timestamp = run.endedAt ?? run.updatedAt;
                const timestampLabel = run.endedAt ? "Ended" : "Updated";
                const hasFooter = Boolean(
                  run.prFeedback ||
                    run.source ||
                    run.jiraSync?.verifiedPublication ||
                    run.bootstrapError ||
                    run.dispatchError,
                );

                return (
                  <li
                    key={run.id}
                    className="run-item"
                    data-testid="run-item"
                    data-run-id={run.id}
                    data-accent={accent}
                  >
                    <a
                      href={`/runs/${run.id}`}
                      className="run-item-main"
                      onClick={(event) => {
                        event.preventDefault();
                        onOpen(run.id);
                      }}
                    >
                      <div className="run-item-top">
                        <div className="run-item-identity">
                          <span className="run-repo" data-testid="run-item-repo">
                            {run.repository.owner}/{run.repository.name}
                          </span>
                          <span
                            className={`badge run-status-pill${statusTone ? ` ${statusTone}` : ""}`}
                            data-testid="run-item-status"
                            data-status={run.status}
                          >
                            {run.status}
                          </span>
                          {run.factoryState ? (
                            <span
                              className={`badge run-factory-badge${factoryTone ? ` ${factoryTone}` : ""}`}
                              data-testid="run-item-factory"
                              data-factory-state={run.factoryState}
                            >
                              factory: {factoryStatusLabel(run.factoryState, run.factoryStateReason, run.verificationState)}
                            </span>
                          ) : null}
                          {run.jiraSync ? (
                            <span
                              className={`badge run-jira-sync-badge${syncTone ? ` ${syncTone}` : ""}`}
                              data-testid="run-item-jira-sync"
                              data-desired-state={run.jiraSync.desiredState}
                              data-applied-state={run.jiraSync.appliedState ?? "none"}
                              data-operation-state={run.jiraSync.operation?.state ?? "none"}
                              data-dead-letter={isDeadLetter ? "true" : "false"}
                            >
                              Jira sync: {run.jiraSync.desiredState} ·{" "}
                              {run.jiraSync.operation?.state ?? "none"}
                              {isDeadLetter ? " · dead-letter" : ""}
                            </span>
                          ) : null}
                        </div>

                        <time
                          className="run-timestamp tabular-nums"
                          dateTime={timestamp}
                          title={`${timestampLabel}: ${timestamp}`}
                        >
                          <Clock size={12} />
                          <span>
                            {timestampLabel} {formatTimestamp(timestamp)}
                          </span>
                        </time>
                      </div>

                      <div className="run-item-meta">
                        <span className="run-git-chip" title={`${run.ref} @ ${run.sha}`}>
                          <GitBranch size={13} />
                          <span>
                            {run.ref}@{shortSha(run.sha)}
                          </span>
                        </span>

                        <span className="run-meta-chip run-meta-chip-mono">
                          {run.githubRunId !== null
                            ? `run ${run.githubRunId}.${run.githubRunAttempt ?? 1}`
                            : "pending dispatch"}
                        </span>

                        <span className="run-runner-chip">
                          <span
                            className={`runner-dot ${
                              run.runnerConnected ? "runner-dot-live" : "runner-dot-offline"
                            }`}
                            aria-hidden="true"
                          />
                          <span>{run.runnerConnected ? "Runner live" : "Runner offline"}</span>
                        </span>

                        {run.dispatchState ? (
                          <span className="run-meta-chip">dispatch: {run.dispatchState}</span>
                        ) : null}

                        {run.model ? (
                          <span className="run-meta-chip">
                            <Cpu size={12} />
                            <span>
                              {run.model}
                              {run.thinkingLevel ? ` (${run.thinkingLevel})` : ""}
                            </span>
                          </span>
                        ) : null}

                        {run.executionMode ? (
                          <span className="run-meta-chip">mode: {run.executionMode}</span>
                        ) : null}

                        {run.startMode ? (
                          <span className="run-meta-chip">start: {run.startMode}</span>
                        ) : null}

                        {run.supervisionPolicy ? (
                          <span className="run-meta-chip">policy: {run.supervisionPolicy}</span>
                        ) : null}

                        {run.bootstrapState && run.bootstrapState !== "not_required" ? (
                          <span className="run-meta-chip">bootstrap: {run.bootstrapState}</span>
                        ) : null}
                      </div>
                    </a>

                    {hasFooter ? (
                      <div className="run-item-footer">
                        {run.prFeedback ? <PrFeedback run={run} session={session} onOpen={onOpen} /> : null}
                        {run.source || run.jiraSync?.verifiedPublication ? (
                          <div className="run-footer-links">
                            {run.source ? (
                              <span className="run-footer-item" data-testid="run-item-source">
                                <Ticket size={13} />
                                <span>Jira:</span>
                                {safeHttpsUrl(run.source.issueUrl) ? (
                                  <a
                                    href={run.source.issueUrl}
                                    target="_blank"
                                    rel="noreferrer noopener"
                                    data-testid="run-item-source-link"
                                  >
                                    <span>{run.source.issueKey}</span>
                                    <ExternalLink size={12} />
                                  </a>
                                ) : (
                                  <span>{run.source.issueKey}</span>
                                )}
                                <span className="muted">
                                  · {run.source.projectKey} · source state: {run.source.state}
                                  {run.jiraSync
                                    ? ` · applied: ${run.jiraSync.appliedState ?? "none"}`
                                    : ""}
                                </span>
                              </span>
                            ) : null}

                            {run.jiraSync?.verifiedPublication ? (
                              <span
                                className="run-footer-item run-footer-pr"
                                data-testid="run-item-verified-pr"
                              >
                                <GitPullRequest size={13} />
                                <span>
                                  Verified PR #{run.jiraSync.verifiedPublication.prNumber}:
                                </span>
                                {safeHttpsUrl(run.jiraSync.verifiedPublication.prUrl) ? (
                                  <a
                                    href={run.jiraSync.verifiedPublication.prUrl}
                                    target="_blank"
                                    rel="noreferrer noopener"
                                  >
                                    <span>{run.jiraSync.verifiedPublication.prUrl}</span>
                                    <ExternalLink size={12} />
                                  </a>
                                ) : (
                                  <span>{run.jiraSync.verifiedPublication.prUrl}</span>
                                )}
                              </span>
                            ) : null}
                          </div>
                        ) : null}

                        {run.bootstrapError || run.dispatchError ? (
                          <div className="run-item-errors">
                            {run.bootstrapError ? (
                              <div className="run-item-error" data-testid="run-bootstrap-error">
                                <AlertTriangle size={13} />
                                <span>{run.bootstrapError}</span>
                              </div>
                            ) : null}
                            {run.dispatchError ? (
                              <div className="run-item-error" data-testid="run-dispatch-error">
                                <AlertTriangle size={13} />
                                <span>{run.dispatchError}</span>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>
      </main>
    </div>
  );
}
