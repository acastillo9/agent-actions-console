import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import {
  RUN_FINAL_STATUSES,
  evaluateFactoryGates,
  missingFactoryPrerequisites,
  type DialogResponse,
  type FactoryGateName,
  type PublicationSnapshot,
  type RunOrchestrationSnapshot,
  type SupervisionPolicy,
} from "@agent-actions-console/protocol";
import type { BrowserCommandInput } from "../api/socket";
import type { ComposerMode } from "./Composer";
import { ApprovalCard } from "./ApprovalCard";
import { ArtifactPanel } from "./ArtifactPanel";
import { Composer } from "./Composer";
import { Conversation } from "./Conversation";
import { DialogHost } from "./DialogHost";
import { DiffPanel } from "./DiffPanel";
import { ExecutionModeCard } from "./ExecutionModeCard";
import { isWorkflowBlocked } from "./factoryStatus";
import { FinishCard, pendingFinishApproval } from "./FinishCard";
import {
  AlertTriangle,
  BrandMark,
  ChevronRight,
  Cpu,
  RefreshCw,
  Terminal,
  XCircle,
} from "./Icons";
import { OrchestrationCard } from "./OrchestrationCard";
import { PhaseStepper } from "./PhaseStepper";
import { ReviewTimeline } from "./ReviewTimeline";
import { RunControls } from "./RunControls";
import { RunHeader, type RunHeaderInfo } from "./RunHeader";
import { TaskBoard } from "./TaskBoard";
import { ThemeToggle } from "./ThemeToggle";
import { ToolActivity } from "./ToolActivity";
import { VerificationExceptionForm } from "./VerificationExceptionForm";
import { VerificationPanel } from "./VerificationPanel";
import type { RunStore, RunUiState } from "../state/run";

export interface RunWorkspaceProps {
  store: RunStore;
  state: RunUiState;
  sendCommand: (input: BrowserCommandInput) => boolean;
  socketReady: boolean;
  topbarExtra?: ReactNode;
  commandBarLeft?: ReactNode;
  commandBarAdminActions?: ReactNode;
  commandBarAlert?: ReactNode;
  resultPanel?: ReactNode;
  jiraSyncPanel?: ReactNode;
  headerInfo?: RunHeaderInfo & { runnerConnected?: boolean | null };
  orchestration?: RunOrchestrationSnapshot | null;
  supervisionPolicy?: SupervisionPolicy;
  canApproveUpdate?: boolean;
  onRecordException?: (reason: string) => Promise<void>;
  publication?: PublicationSnapshot | null;
  connectionLabel?: string;
  shutdownLabel?: string;
}

type WorkflowTab = "artifacts" | "tasks" | "reviews" | "verification" | "diff";

const ACTION_NEEDED_PREFIX = "Action needed · ";

const REQUIREMENTS: Record<FactoryGateName, string> = {
  bootstrap: "automatic start",
  design_approval: "design approval",
  plan_approval: "plan approval",
  execution: "execution completion report",
  review: "review completion report",
  verification: "passing verification or an authorized exception",
  finish: "finish decision",
  publication: "verified PR receipt",
};

function missingRequirements(missing: FactoryGateName[], followup: boolean): string | undefined {
  const labels = missing.map((name) => followup && name === "verification" ? "passing verification" : REQUIREMENTS[name]);
  return labels.length ? `Missing: ${labels.join(", ")}.` : undefined;
}

const TABS: Array<{ id: WorkflowTab; label: string }> = [
  { id: "artifacts", label: "Artifacts" },
  { id: "tasks", label: "Tasks" },
  { id: "reviews", label: "Reviews" },
  { id: "verification", label: "Verification" },
  { id: "diff", label: "Diff" },
];

export function RunWorkspace({
  store,
  state,
  sendCommand,
  socketReady,
  topbarExtra,
  commandBarLeft,
  commandBarAdminActions,
  commandBarAlert,
  resultPanel,
  jiraSyncPanel,
  headerInfo,
  orchestration,
  supervisionPolicy,
  canApproveUpdate = false,
  onRecordException,
  publication,
  connectionLabel = "Bridge",
  shutdownLabel = "Shutdown bridge",
}: RunWorkspaceProps): ReactElement {
  const connected = state.connection.status === "connected";
  const [activeTab, setActiveTab] = useState<WorkflowTab>("artifacts");
  const [confirmShutdown, setConfirmShutdown] = useState(false);
  const [exceptionOpen, setExceptionOpen] = useState(false);
  const exceptionButton = useRef<HTMLButtonElement | null>(null);
  const appRef = useRef<HTMLDivElement | null>(null);
  const commandBarRef = useRef<HTMLElement | null>(null);
  const verificationTabRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const appEl = appRef.current;
    const barEl = commandBarRef.current;
    if (!appEl || !barEl) return;

    const syncBarHeight = (): void => {
      const height = Math.ceil(barEl.getBoundingClientRect().height);
      if (height > 0) {
        const next = `${height}px`;
        if (appEl.style.getPropertyValue("--workspace-bar-height") !== next) {
          appEl.style.setProperty("--workspace-bar-height", next);
        }
      }
    };

    syncBarHeight();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => syncBarHeight());
    observer.observe(barEl);
    return () => observer.disconnect();
  }, []);

  const handleSend = useCallback(
    (message: string, mode: ComposerMode): boolean => {
      if (mode === "steer") return sendCommand({ type: "steer", message });
      if (mode === "follow_up") return sendCommand({ type: "follow_up", message });
      return sendCommand({ type: "prompt", message });
    },
    [sendCommand],
  );

  const handleDialogResponse = useCallback(
    (
      requestId: string,
      response: DialogResponse,
      binding?: { publicationRequestId: string; candidateHash: string },
    ): void => {
      sendCommand({
        type: "dialog_response",
        requestId,
        response,
        ...(binding !== undefined
          ? {
              publicationRequestId: binding.publicationRequestId,
              candidateHash: binding.candidateHash,
            }
          : {}),
      });
    },
    [sendCommand],
  );

  const handlePrompt = useCallback(
    (message: string): boolean => sendCommand({ type: "prompt", message }),
    [sendCommand],
  );

  const extensionStatusEntries = Object.entries(state.extensionStatus);
  const extensionWidgetEntries = Object.entries(state.extensionWidgets);
  const hasExtensionInfo =
    extensionStatusEntries.length > 0 ||
    extensionWidgetEntries.length > 0 ||
    state.extensionTitle !== null ||
    state.extensionEditorText !== null;
  const pendingDialogCount = state.dialogs.filter((dialog) => dialog.status === "pending").length;
  const projection = state.workflowProjection;
  const pendingApprovalCount = (projection?.approvals ?? []).filter(
    (approval) => approval.status === "pending",
  ).length;
  const needsAction = pendingDialogCount > 0 || pendingApprovalCount > 0;

  const tabStats = useMemo(() => {
    const artifactPaths = new Set<string>();
    for (const artifact of projection?.artifacts ?? []) artifactPaths.add(artifact.path);
    const snapshots = Object.values(state.workflowArtifacts);
    for (const snapshot of snapshots) artifactPaths.add(snapshot.path);

    const tasks = projection?.tasks ?? [];
    const completedTasks = tasks.filter((task) => task.status === "completed").length;

    const findingsCount = projection?.findings.length ?? 0;
    const reviewArtifactCount = snapshots.filter(
      (artifact) => artifact.kind === "review" || artifact.kind === "test",
    ).length;

    const verifications = projection?.verifications ?? [];
    const hasFailedVerification = verifications.some((record) => record.outcome === "failed");

    const diffSnapshots = snapshots.filter((artifact) => artifact.kind === "diff");
    const latestDiff = [...diffSnapshots]
      .sort((a, b) => a.observedAt.localeCompare(b.observedAt))
      .at(-1);
    const fallbackDiffMeta = projection?.artifacts.find((artifact) => artifact.kind === "diff");
    const hasDiff =
      latestDiff !== undefined
        ? latestDiff.content !== null
          ? latestDiff.content.trim().length > 0
          : true
        : fallbackDiffMeta !== undefined;

    return {
      artifactCount: artifactPaths.size,
      completedTasks,
      totalTasks: tasks.length,
      reviewItemCount: findingsCount + reviewArtifactCount,
      verificationCount: verifications.length,
      hasFailedVerification,
      hasDiff,
    };
  }, [projection, state.workflowArtifacts]);

  useEffect(() => {
    if (!needsAction) {
      if (document.title.startsWith(ACTION_NEEDED_PREFIX)) {
        document.title = document.title.slice(ACTION_NEEDED_PREFIX.length);
      }
      return;
    }

    if (!document.title.startsWith(ACTION_NEEDED_PREFIX)) {
      const baseTitle = document.title.trim();
      document.title =
        baseTitle.length > 0
          ? `${ACTION_NEEDED_PREFIX}${baseTitle}`
          : `${ACTION_NEEDED_PREFIX}Agent Actions Console`;
    }

    return () => {
      if (document.title.startsWith(ACTION_NEEDED_PREFIX)) {
        document.title = document.title.slice(ACTION_NEEDED_PREFIX.length);
      }
    };
  }, [needsAction]);

  const policy = orchestration?.supervisionPolicy ?? supervisionPolicy ?? "legacy";
  const followup = policy === "factory_pr_followup_v1";
  const factory = followup || policy === "factory_v1";
  const terminal = state.runFinalized !== null || headerInfo?.endedAt != null ||
    RUN_FINAL_STATUSES.some((status) => status === (headerInfo?.status ?? orchestration?.factoryState));
  const gates = factory && !terminal ? orchestration?.gates : undefined;
  const unavailable = factory && !terminal && !gates ? "The host could not confirm workflow readiness." : undefined;
  const finishBlockedReason = gates ? missingRequirements(missingFactoryPrerequisites(gates, policy), followup) : unavailable;
  const shutdownWarning = gates
    ? missingRequirements(evaluateFactoryGates(gates, {
        supervisionPolicy: policy, requirePublicationForPushPr: true,
      }).unmetGates, followup)
    : unavailable;
  const blocked = !terminal && !needsAction && state.run.status === "ready" &&
    orchestration != null && isWorkflowBlocked(orchestration.factoryState, orchestration.factoryStateReason);
  const verificationBlocked = blocked && gates?.verification === "failed";
  const allowException = blocked && policy === "factory_v1" && onRecordException !== undefined &&
    !orchestration.verificationException && (gates?.verification === "failed" || gates?.verification === "none");
  const showWarning = Boolean(shutdownWarning) && (confirmShutdown || blocked ||
    (state.run.status === "ready" && state.lastSettled !== null));
  useEffect(() => {
    setExceptionOpen(false);
  }, [state.runId, allowException, confirmShutdown]);
  useEffect(() => {
    setConfirmShutdown(false);
  }, [connected, state.runId, state.run.status, shutdownWarning]);

  // Only FinishCard can send the candidate binding. Keep the generic dialog
  // and approval controls for other requests, including text feedback.
  const finish = factory ? pendingFinishApproval(projection) : null;
  const finishDialog = finish?.dialogRequestId && state.dialogs.find((dialog) =>
    dialog.requestId === finish.dialogRequestId && dialog.status === "pending" &&
    (dialog.method === "select" || dialog.method === "confirm"),
  );
  const otherDialogs = finishDialog ? state.dialogs.filter((dialog) => dialog !== finishDialog) : state.dialogs;
  const otherApprovals = finishDialog && projection
    ? { ...projection, approvals: projection.approvals.filter((approval) => approval !== finish) }
    : projection;
  const rejectedPublication = state.commandErrors.findLast((error) => error.code === "PUBLICATION_UNAVAILABLE");

  return (
    <div
      ref={appRef}
      className="app workspace-app"
      data-testid="app"
      data-socket-ready={socketReady ? "true" : "false"}
    >
      <header ref={commandBarRef} className="workspace-command-bar">
        <div className="workspace-command-bar-inner">
          <div className="workspace-bar-left">
            {commandBarLeft ? (
              commandBarLeft
            ) : (
              <div className="workspace-brand-inline">
                <BrandMark size={24} className="workspace-brand-mark" />
                <span className="workspace-brand-title">Agent Actions Console</span>
              </div>
            )}
            {topbarExtra ? <div className="topbar-extra">{topbarExtra}</div> : null}
            <ThemeToggle className="theme-toggle-compact" />
          </div>

          <div className="workspace-bar-right">
            <RunControls
              connectionStatus={state.connection.status}
              clients={state.connection.clients}
              run={state.run}
              lastSettled={state.lastSettled}
              connectionLabel={connectionLabel}
              shutdownLabel={shutdownLabel}
              shutdownDisabled={terminal || confirmShutdown}
              shutdownDescriptionId={showWarning ? "shutdown-warning" : undefined}
              onStart={() => sendCommand({ type: "start" })}
              onAbort={(clearQueue) =>
                sendCommand({ type: "abort", ...(clearQueue ? { clearQueue: true } : {}) })
              }
              onShutdown={() => {
                if (shutdownWarning) setConfirmShutdown(true);
                else sendCommand({ type: "shutdown" });
              }}
            />
            {commandBarAdminActions ? (
              <>
                <span className="workspace-bar-divider" aria-hidden="true" />
                <div className="workspace-admin-actions">{commandBarAdminActions}</div>
              </>
            ) : null}
          </div>
        </div>
        {commandBarAlert ? (
          <div className="workspace-command-bar-alert">{commandBarAlert}</div>
        ) : null}
        {showWarning ? (
          <div className="workspace-command-bar-alert">
            <div className="warning-banner shutdown-warning" data-testid="shutdown-warning">
              <AlertTriangle size={16} aria-hidden="true" />
              <span id="shutdown-warning" role="alert">
                {verificationBlocked && !confirmShutdown ? (
                  <><strong>Blocked — verification failed.</strong> No PR approval is pending. Ask the agent to resolve the failed checks and request a new finish decision.</>
                ) : (
                  <><strong>Finishing now could mark this run as failed.</strong> {shutdownWarning}</>
                )}
              </span>
              {verificationBlocked && !confirmShutdown ? (
                <button
                  type="button"
                  className="btn-secondary workspace-control-btn"
                  onClick={() => {
                    setActiveTab("verification");
                    verificationTabRef.current?.focus();
                  }}
                >
                  View verification
                </button>
              ) : null}
              {allowException && !confirmShutdown ? (
                <button
                  ref={exceptionButton}
                  type="button"
                  className="btn-secondary workspace-control-btn"
                  aria-expanded={exceptionOpen}
                  aria-controls="verification-exception"
                  onClick={() => setExceptionOpen(true)}
                >
                  Verification exception
                </button>
              ) : null}
              {confirmShutdown ? (
                <div className="control-buttons">
                  <button
                    type="button"
                    className="btn-secondary workspace-control-btn"
                    autoFocus
                    onClick={() => setConfirmShutdown(false)}
                  >
                    Keep working
                  </button>
                  <button
                    type="button"
                    className="btn-danger-outline workspace-control-btn"
                    disabled={!connected || terminal}
                    onClick={() => {
                      setConfirmShutdown(false);
                      sendCommand({ type: "shutdown" });
                    }}
                  >
                    Finish anyway
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </header>

      <div className="workspace-body">
        <RunHeader
          runId={headerInfo?.runId ?? state.runId}
          repository={headerInfo?.repository ?? null}
          refName={headerInfo?.refName ?? null}
          sha={headerInfo?.sha ?? null}
          createdAt={headerInfo?.createdAt ?? null}
          startedAt={headerInfo?.startedAt ?? null}
          endedAt={headerInfo?.endedAt ?? null}
          status={headerInfo?.status ?? state.run.status}
          model={headerInfo?.model ?? state.run.model}
          executionMode={headerInfo?.executionMode ?? null}
          costUsd={headerInfo?.costUsd ?? state.run.costUsd ?? null}
          connectionStatus={state.connection.status}
          connectionLabel={connectionLabel}
          runnerConnected={headerInfo?.runnerConnected ?? null}
          projection={projection}
          nowMs={headerInfo?.nowMs}
        />

        <div className="banner-area">
          {state.lastReplayGap ? (
            <div className="warning-banner" data-testid="replay-gap-notice">
              Replay history was truncated or reset ({state.lastReplayGap.reason}). Earlier
              messages may be missing.
            </div>
          ) : null}
          {state.commandErrors.length > 0 ? (
            <div className="error-banner" data-testid="command-errors">
              {state.commandErrors.map((error, index) => (
                <div key={`${error.timestamp}-${index}`} role="alert" data-testid="command-error">
                  <strong>{error.code}</strong>: {error.message}
                </div>
              ))}
              <button type="button" onClick={() => store.clearCommandErrors()}>
                Dismiss
              </button>
            </div>
          ) : null}
          {state.lastSettled?.aborted ? (
            <div className="info-banner" data-testid="agent-stopped-notice">
              Agent stopped by operator. The bridge and Pi process remain available for new work.
            </div>
          ) : null}
        </div>

        <main className="layout layout-phase3">
          <aside className="workflow-nav" aria-label="Workflow navigation">
            <PhaseStepper projection={projection} />
            <ExecutionModeCard projection={projection} />
          </aside>

          <div className="main-column">
            {exceptionOpen && allowException && onRecordException ? (
              <VerificationExceptionForm
                key={JSON.stringify([state.runId, orchestration.verificationFailures])}
                failures={orchestration.verificationFailures}
                onRecord={onRecordException}
                onCancel={() => {
                  setExceptionOpen(false);
                  exceptionButton.current?.focus();
                }}
              />
            ) : null}
            {!finishDialog || pendingDialogCount > 1 ? (
              <DialogHost followup={followup} dialogs={otherDialogs} connected={connected} onRespond={handleDialogResponse} />
            ) : null}
            {pendingDialogCount > 0 ? (
              <p className="muted" data-testid="pending-dialog-count">
                {pendingDialogCount} dialog{pendingDialogCount === 1 ? "" : "s"} waiting for
                operator input
              </p>
            ) : null}
            <ApprovalCard
              projection={otherApprovals}
              dialogs={otherDialogs}
              connected={connected}
              onRespondDialog={handleDialogResponse}
            />
            <FinishCard
              key={finishDialog ? rejectedPublication?.commandId : undefined}
              projection={projection}
              dialogs={state.dialogs}
              connected={connected && !terminal}
              onRespondDialog={handleDialogResponse}
              onSendPrompt={handlePrompt}
              publication={publication}
              followup={followup}
              canApproveUpdate={canApproveUpdate}
              publicationBindingRequired={factory || (orchestration === undefined && publication !== undefined)}
              finishBlockedReason={finishBlockedReason}
            />
            <Conversation messages={state.messages} />
            <ToolActivity tools={state.tools} />
          </div>

          <aside className="side-column">
            {resultPanel}
            {jiraSyncPanel}
            <OrchestrationCard orchestration={orchestration} />

            <section
              className="panel workflow-tabs"
              aria-label="Artifacts and review views"
              data-testid="workflow-tabs"
            >
              <div className="tab-list" role="tablist" aria-label="Workflow views">
                {TABS.map((tab) => {
                  const selected = activeTab === tab.id;
                  const countText =
                    tab.id === "artifacts"
                      ? String(tabStats.artifactCount)
                      : tab.id === "tasks"
                        ? `${tabStats.completedTasks}/${tabStats.totalTasks}`
                        : tab.id === "reviews"
                          ? String(tabStats.reviewItemCount)
                          : tab.id === "verification"
                            ? String(tabStats.verificationCount)
                            : null;
                  const hasFailure = tab.id === "verification" && tabStats.hasFailedVerification;
                  const hasDiffIndicator = tab.id === "diff" && tabStats.hasDiff;
                  return (
                    <button
                      key={tab.id}
                      ref={tab.id === "verification" ? verificationTabRef : undefined}
                      type="button"
                      role="tab"
                      id={`workflow-tab-${tab.id}`}
                      aria-selected={selected}
                      aria-controls={`workflow-panel-${tab.id}`}
                      className={`tab${selected ? " tab-active" : ""}${hasFailure ? " tab-has-failure" : ""}`}
                      data-testid={`workflow-tab-${tab.id}`}
                      onClick={() => setActiveTab(tab.id)}
                    >
                      <span className="tab-label">{tab.label}</span>
                      {countText !== null ? (
                        <>
                          {" "}
                          <span
                            className="tab-count tabular-nums"
                            data-testid={`workflow-tab-count-${tab.id}`}
                          >
                            {countText}
                          </span>
                        </>
                      ) : null}
                      {hasFailure ? (
                        <>
                          <span
                            className="tab-failure-dot"
                            data-testid="workflow-tab-verification-failed-dot"
                            aria-hidden="true"
                            title="One or more verifications failed"
                          />
                          <span className="sr-only"> (failed verification)</span>
                        </>
                      ) : null}
                      {hasDiffIndicator ? (
                        <>
                          <span
                            className="tab-diff-dot"
                            data-testid="workflow-tab-diff-indicator"
                            aria-hidden="true"
                            title="Working tree diff available"
                          />
                          <span className="sr-only"> (diff available)</span>
                        </>
                      ) : null}
                    </button>
                  );
                })}
              </div>
              <div
                role="tabpanel"
                id={`workflow-panel-${activeTab}`}
                aria-labelledby={`workflow-tab-${activeTab}`}
                data-testid={`workflow-panel-${activeTab}`}
              >
                {activeTab === "artifacts" ? (
                  <ArtifactPanel projection={projection} artifacts={state.workflowArtifacts} />
                ) : null}
                {activeTab === "tasks" ? <TaskBoard projection={projection} /> : null}
                {activeTab === "reviews" ? (
                  <ReviewTimeline projection={projection} artifacts={state.workflowArtifacts} />
                ) : null}
                {activeTab === "verification" ? (
                  <VerificationPanel projection={projection} />
                ) : null}
                {activeTab === "diff" ? (
                  <DiffPanel projection={projection} artifacts={state.workflowArtifacts} />
                ) : null}
              </div>
            </section>

            {state.notifications.length > 0 ? (
              <section
                className="panel notifications-panel"
                aria-label="Notifications"
                data-testid="notifications"
              >
                <div className="secondary-panel-header">
                  <h2>Notifications</h2>
                  <span className="count-pill tabular-nums">{state.notifications.length}</span>
                </div>
                <ul className="notifications-list">
                  {state.notifications.map((notification) => (
                    <li
                      key={notification.id}
                      className={`notice notice-item notice-${notification.level}`}
                    >
                      <span className="notice-icon" aria-hidden="true">
                        {notification.level === "error" ? (
                          <XCircle size={13} />
                        ) : notification.level === "warning" ? (
                          <AlertTriangle size={13} />
                        ) : (
                          <span className="notice-dot" />
                        )}
                      </span>
                      <div className="notice-body">
                        <span className={`badge notice-level-pill notice-level-${notification.level}`}>
                          {notification.level}
                        </span>
                        <span className="notice-message">{notification.message}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {hasExtensionInfo ? (
              <section
                className="panel extension-state-panel"
                aria-label="Extension state"
                data-testid="extension-state"
              >
                <div className="secondary-panel-header">
                  <div className="secondary-panel-title">
                    <Cpu size={14} className="secondary-panel-icon" />
                    <h2>Extension state</h2>
                  </div>
                  {state.extensionTitle ? (
                    <span className="badge badge-info extension-title-chip">
                      {state.extensionTitle}
                    </span>
                  ) : null}
                </div>
                {extensionStatusEntries.length > 0 ? (
                  <dl className="extension-status-list">
                    {extensionStatusEntries.map(([key, value]) => (
                      <div key={key} className="extension-status-row">
                        <dt>{key}</dt>
                        <dd>{value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
                {extensionWidgetEntries.map(([key, lines]) => (
                  <div key={key} className="extension-widget-block">
                    <span className="card-section-label">{key}</span>
                    <pre
                      className="extension-widget-pre"
                      data-testid={`extension-widget-${key}`}
                    >
                      {lines.join("\n")}
                    </pre>
                  </div>
                ))}
                {state.extensionEditorText ? (
                  <div className="extension-editor-suggestion">
                    <span className="card-section-label">Editor suggestion</span>
                    <p>{state.extensionEditorText}</p>
                  </div>
                ) : null}
              </section>
            ) : null}

            {state.retry || state.compaction || state.processExit ? (
              <section
                className="panel lifecycle-panel"
                aria-label="Lifecycle"
                data-testid="lifecycle-state"
              >
                <div className="secondary-panel-header">
                  <div className="secondary-panel-title">
                    <RefreshCw size={14} className="secondary-panel-icon" />
                    <h2>Lifecycle</h2>
                  </div>
                </div>
                <div className="lifecycle-rows">
                  {state.retry ? (
                    <div className="lifecycle-row">
                      <span className="badge badge-warning">Retry · {state.retry.phase}</span>
                      <p className="lifecycle-text tabular-nums">
                        attempt {state.retry.attempt ?? "?"}/{state.retry.maxAttempts ?? "?"}
                        {state.retry.errorMessage ? ` — ${state.retry.errorMessage}` : ""}
                        {state.retry.finalError ? ` — ${state.retry.finalError}` : ""}
                      </p>
                    </div>
                  ) : null}
                  {state.compaction ? (
                    <div className="lifecycle-row">
                      <span className="badge badge-info">Compaction · {state.compaction.phase}</span>
                      <p className="lifecycle-text">
                        {state.compaction.reason ? state.compaction.reason : "context compaction"}
                        {state.compaction.errorMessage ? ` — ${state.compaction.errorMessage}` : ""}
                      </p>
                    </div>
                  ) : null}
                  {state.processExit ? (
                    <div
                      className={`lifecycle-row ${state.processExit.expected ? "lifecycle-row-expected" : "lifecycle-row-unexpected"}`}
                      data-testid="process-exit"
                    >
                      <span
                        className={
                          state.processExit.expected
                            ? "badge badge-success"
                            : "badge badge-danger"
                        }
                      >
                        Pi exit · {state.processExit.expected ? "expected" : "unexpected"}
                      </span>
                      <p className="lifecycle-text tabular-nums">
                        code <code>{state.processExit.code ?? "null"}</code>, signal{" "}
                        <code>{state.processExit.signal ?? "null"}</code>
                        {state.processExit.error ? ` — ${state.processExit.error}` : ""}
                      </p>
                    </div>
                  ) : null}
                </div>
              </section>
            ) : null}

            {state.diagnostics.length > 0 ? (
              <details className="panel diagnostics diagnostics-panel" data-testid="diagnostics">
                <summary className="diagnostics-summary">
                  <span className="diagnostics-summary-left">
                    <ChevronRight size={14} className="diagnostics-chevron" />
                    <Terminal size={14} className="secondary-panel-icon" />
                    <span>Diagnostics</span>
                  </span>
                  <span className="count-pill tabular-nums">{state.diagnostics.length}</span>
                </summary>
                <ul className="diagnostics-list">
                  {state.diagnostics.slice(-20).map((diagnostic, index) => (
                    <li
                      key={`${diagnostic.timestamp}-${index}`}
                      className={`diagnostic-row diagnostic-level-${diagnostic.level}`}
                    >
                      <strong
                        className={`diagnostic-tag diagnostic-tag-${diagnostic.level}`}
                      >
                        [{diagnostic.source}/{diagnostic.level}]
                      </strong>{" "}
                      <span className="diagnostic-message">{diagnostic.message}</span>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </aside>
        </main>

        <footer className="composer-area">
          <Composer connected={connected} runStatus={state.run.status} onSend={handleSend} />
        </footer>
      </div>
    </div>
  );
}
