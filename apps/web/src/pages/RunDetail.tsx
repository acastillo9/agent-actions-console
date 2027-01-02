import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { isActivePublicationState, isTerminalRunStatus, type RunFinalStatus } from "@agent-actions-console/protocol";
import { ConsoleSocket, type BrowserCommandInput } from "../api/socket";
import {
  ApiError,
  cancelRun,
  dispatchRun,
  getRun,
  hydrateRun,
  recordVerificationException,
  repositoryRole,
  retryJiraSync,
  type OperatorSessionInfo,
  type RunDetail as RunDetailRecord,
} from "../api/runs";
import { CheckpointCard } from "../components/CheckpointCard";
import { ArrowLeft, BrandMark, Pause, Ticket } from "../components/Icons";
import { JiraSyncCard } from "../components/JiraSyncCard";
import { PrFeedback } from "../components/PrFeedback";
import { RolloutBadge } from "../components/RolloutBadge";
import { RunCountdown } from "../components/RunCountdown";
import { RunResult } from "../components/RunResult";
import { RunWorkspace } from "../components/RunWorkspace";
import { ThemeToggle } from "../components/ThemeToggle";
import { safeHttpsUrl } from "../components/publicationEvidence";
import { RunStore, type RunUiState } from "../state/run";

export interface RunDetailProps {
  runId: string;
  onBack: () => void;
  onUnauthorized: () => void;
  session?: OperatorSessionInfo | null;
  onOpenRun?: (runId: string) => void;
}

function statusBadgeTone(status: string): string {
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
    default:
      return "";
  }
}

// The final event commits before the factory projection and publication
// cleanup. Cursor equality alone does not mean those views have caught up.
function finalDetailReady(detail: RunDetailRecord, status: RunFinalStatus): boolean {
  const policy = detail.orchestration?.supervisionPolicy ?? detail.supervisionPolicy;
  return (
    detail.result?.status === status &&
    ((policy !== "factory_v1" && policy !== "factory_pr_followup_v1") || detail.orchestration?.factoryState === status) &&
    (!detail.publication || !isActivePublicationState(detail.publication.state))
  );
}

function newIdempotencyKey(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function RunDetail({
  runId,
  onBack,
  onUnauthorized,
  session,
  onOpenRun,
}: RunDetailProps): ReactElement {
  const storeRef = useRef<RunStore | null>(null);
  if (storeRef.current === null) storeRef.current = new RunStore();
  const store = storeRef.current;
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const socketRef = useRef<ConsoleSocket | null>(null);
  const [runRecord, setRunRecord] = useState<RunDetailRecord | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [socketReady, setSocketReady] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [jiraSyncBusy, setJiraSyncBusy] = useState(false);
  const [jiraSyncError, setJiraSyncError] = useState<string | null>(null);
  const [pollingStopped, setPollingStopped] = useState(false);
  const terminalRef = useRef(false);
  const hydratedFinal = useRef<RunUiState["runFinalized"]>(null);

  const displayStatus = state.runFinalized?.status ?? runRecord?.status ?? "queued";
  const terminalStatus = isTerminalRunStatus(displayStatus);
  const socketTerminal = state.runFinalized !== null || (
    terminalStatus && runRecord?.endedAt != null && state.lastSequence >= runRecord.latestSequence
  );
  terminalRef.current = socketTerminal;

  const handleError = useCallback(
    (caught: unknown, fallback: string): void => {
      if (caught instanceof ApiError && caught.status === 401) {
        setPollingStopped(true);
        socketRef.current?.close();
        onUnauthorized();
        return;
      }
      if (caught instanceof ApiError && caught.status === 403) {
        setPollingStopped(true);
        socketRef.current?.close();
        setLoadError("You are not authorized to view this run.");
        return;
      }
      if (caught instanceof ApiError && caught.status === 404) {
        setPollingStopped(true);
        setLoadError("Run not found.");
        return;
      }
      setLoadError(caught instanceof Error ? caught.message : fallback);
    },
    [onUnauthorized],
  );

  useEffect(() => {
    let cancelled = false;
    let socket: ConsoleSocket | null = null;
    setRunRecord(null);
    setHydrated(false);
    setLoadError(null);
    setSocketReady(false);
    setActionError(null);
    setJiraSyncError(null);
    setPollingStopped(false);

    const load = async (): Promise<void> => {
      try {
        const snapshot = await hydrateRun(runId, () => cancelled);
        if (cancelled || !snapshot) return;
        const { run: detail, state: initialState, atSequence } = snapshot;
        const final = initialState.runFinalized;
        hydratedFinal.current = final && detail.latestSequence === atSequence && finalDetailReady(detail, final.status)
          ? final : null;
        store.hydrate(initialState);
        setRunRecord(detail);
        terminalRef.current = final !== null || (detail.endedAt !== null && isTerminalRunStatus(detail.status));
        socket = new ConsoleSocket({
          runId: detail.id,
          initialCursor: atSequence,
          onEvent: (event) => store.applyEvent(event),
          onConnectionChange: (status) => store.setConnectionStatus(status),
          onUnauthorized: () => {
            setPollingStopped(true);
            onUnauthorized();
          },
          isTerminal: () => terminalRef.current,
        });
        if (terminalRef.current) {
          socket.markTerminal();
        }
        socketRef.current = socket;
        setSocketReady(true);
        setHydrated(true);
        socket.connect();
      } catch (caught) {
        if (!cancelled) handleError(caught, "Failed to load run");
      }
    };
    // Strict Mode can immediately dispose and recreate this effect. Avoid
    // issuing a request for a load that's already been cancelled.
    void Promise.resolve().then(() => { if (!cancelled) return load(); });

    return () => {
      cancelled = true;
      socketRef.current = null;
      if (socket) socket.close();
      setSocketReady(false);
    };
  }, [runId, store, handleError, onUnauthorized]);

  useEffect(() => {
    if (socketTerminal) socketRef.current?.markTerminal();
  }, [socketTerminal]);

  // A verified PR can outlive its event stream. Refresh only HTTP metadata
  // after finalization; ordinary terminal runs stay completely idle.
  const pollFeedback = terminalStatus && !!runRecord?.prFeedback;
  useEffect(() => {
    if (!hydrated || (terminalStatus && !pollFeedback) || pollingStopped) return;
    let inFlight = false;
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    const pollOnce = (): void => {
      if (cancelled || inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      void getRun(runId)
        .then((detail) => {
          if (cancelled) return;
          setRunRecord(detail);
          if (!pollFeedback && isTerminalRunStatus(detail.status) && timer !== null) {
            clearInterval(timer);
            timer = null;
          }
        })
        .catch((caught: unknown) => {
          if (cancelled) return;
          if (caught instanceof ApiError && caught.status === 401) {
            setPollingStopped(true);
            socketRef.current?.close();
            onUnauthorized();
          } else if (caught instanceof ApiError && caught.status === 403) {
            setPollingStopped(true);
            socketRef.current?.close();
            setLoadError("You are not authorized to view this run.");
          }
        })
        .finally(() => { inFlight = false; });
    };

    const startPolling = (): void => {
      if (timer !== null || cancelled || document.visibilityState === "hidden") return;
      timer = setInterval(pollOnce, pollFeedback ? 30_000 : 1_000);
    };

    const stopPolling = (): void => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const handleVisibilityChange = (): void => {
      if (document.visibilityState === "hidden") {
        stopPolling();
      } else {
        pollOnce();
        startPolling();
      }
    };

    startPolling();
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      cancelled = true;
      stopPolling();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [runId, hydrated, terminalStatus, pollFeedback, pollingStopped, onUnauthorized]);

  useEffect(() => {
    const final = state.runFinalized;
    if (!hydrated || pollingStopped || !final || final === hydratedFinal.current) return;
    // Always refresh a live finalization, even if a poll saw the same sequence
    // before its broadcast. Only retry when terminal metadata is still pending.
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async (attempt: number): Promise<void> => {
      try {
        const detail = await getRun(runId);
        if (cancelled) return;
        setRunRecord(detail);
        if (finalDetailReady(detail, final.status)) return;
        if (attempt < 5) {
          timer = setTimeout(() => void refresh(attempt + 1), 1_000);
        } else {
          setLoadError("Final workflow metadata is still pending. Reload to refresh.");
        }
      } catch (caught) {
        if (!cancelled) handleError(caught, "Failed to refresh final run detail");
      }
    };
    void refresh(1);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [runId, hydrated, pollingStopped, state.runFinalized, handleError]);

  const sendCommand = useCallback((input: BrowserCommandInput): boolean => {
    const socket = socketRef.current;
    if (!socket) return false;
    return socket.sendCommand(input) !== null;
  }, []);

  const refreshRun = useCallback(async (): Promise<void> => {
    try {
      const detail = await getRun(runId);
      setRunRecord(detail);
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : "Unable to refresh run");
    }
  }, [runId]);

  const handleCancel = useCallback(async (): Promise<void> => {
    if (actionBusy) return;
    setActionBusy(true);
    setActionError(null);
    try {
      await cancelRun(runId);
      await refreshRun();
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : "Unable to cancel run");
    } finally {
      setActionBusy(false);
    }
  }, [actionBusy, refreshRun, runId]);

  const handleRetryJiraSync = useCallback(async (): Promise<void> => {
    if (jiraSyncBusy) return;
    setJiraSyncBusy(true);
    setJiraSyncError(null);
    try {
      await retryJiraSync(runId);
      await refreshRun();
    } catch (caught) {
      setJiraSyncError(caught instanceof Error ? caught.message : "Unable to retry Jira sync");
    } finally {
      setJiraSyncBusy(false);
    }
  }, [jiraSyncBusy, refreshRun, runId]);

  const handleResume = useCallback(
    async (pendingAnswer?: string): Promise<void> => {
      if (!runRecord) return;
      const sourcePolicy = runRecord.orchestration?.supervisionPolicy ?? runRecord.supervisionPolicy;
      const response = await dispatchRun(
        {
          repository: `${runRecord.repository.owner}/${runRecord.repository.name}`,
          resumeFromRunId: runRecord.id,
          supervisionPolicy: sourcePolicy === "factory_pr_followup_v1" ? "factory_v1" : sourcePolicy,
          ...(pendingAnswer !== undefined ? { pendingAnswer } : {}),
        },
        newIdempotencyKey("ui-resume"),
      );
      onOpenRun?.(response.run.id);
    },
    [onOpenRun, runRecord],
  );

  const statusTone = statusBadgeTone(displayStatus);
  const result = state.runFinalized ?? runRecord?.result ?? null;
  const errorSummary = runRecord?.errorSummary ?? null;
  const canAdmin = session?.canDispatch === true;
  const role = runRecord && !pollingStopped ? repositoryRole(session, runRecord.repository) : null;
  const canApprove = role === "approver" || role === "admin";
  const recordException = useCallback(async (reason: string) => {
    const { run } = await recordVerificationException(runId, reason);
    if (run.id !== runId || !run.orchestration?.verificationException) throw new Error("Unconfirmed exception");
    // The action response contains the new gate state. Keep live timer, Jira and publication metadata.
    setRunRecord((current) => current?.id === runId && !current.endedAt
      ? { ...current, orchestration: run.orchestration } : current);
  }, [runId]);

  const commandBarLeft = (
    <div className="run-detail-header" data-testid="run-detail-header">
      <button
        type="button"
        className="btn-ghost workspace-back-btn"
        data-testid="back-to-runs"
        onClick={onBack}
      >
        <ArrowLeft size={14} />
        <span>Runs</span>
      </button>
      <BrandMark size={24} className="workspace-brand-mark" />
      {runRecord ? (
        <>
          <span className="workspace-repo-name" data-testid="run-detail-repo">
            {runRecord.repository.owner}/{runRecord.repository.name}
          </span>
          <span
            className={`badge workspace-status-pill${statusTone ? ` ${statusTone}` : ""}`}
            data-testid="run-status"
            data-status={displayStatus}
          >
            {displayStatus}
          </span>
          {runRecord.id === runId && runRecord.timer && runRecord.runnerConnected && !terminalStatus &&
            !runRecord.endedAt && !runRecord.cancelRequestedAt && !pollingStopped ? (
              <RunCountdown timer={runRecord.timer} />
            ) : null}
          {runRecord.resumeFromRunId ? (
            <span className="workspace-meta-chip" data-testid="resumed-from">
              resumed from {runRecord.resumeFromRunId}
            </span>
          ) : null}
          {runRecord.source ? (
            <span className="workspace-source-chip" data-testid="run-source">
              <Ticket size={12} />
              {safeHttpsUrl(runRecord.source.issueUrl) ? (
                <a
                  href={runRecord.source.issueUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {runRecord.source.issueKey}
                </a>
              ) : (
                <span>{runRecord.source.issueKey}</span>
              )}
              <span className="workspace-source-meta">
                {runRecord.source.siteKey} · {runRecord.source.state}
              </span>
            </span>
          ) : null}
        </>
      ) : (
        <span className="badge workspace-status-pill" data-testid="run-status">
          loading
        </span>
      )}
      <RolloutBadge rollout={session?.rollout} />
    </div>
  );

  const commandBarAdminActions =
    runRecord && canAdmin ? (
      <>
        <button
          type="button"
          className="btn-secondary workspace-control-btn"
          data-testid="checkpoint-run-button"
          disabled={actionBusy || !socketReady || terminalStatus}
          title="Stop new work, wait for an agent_settled safe boundary, and checkpoint this run"
          onClick={() => sendCommand({ type: "checkpoint" })}
        >
          <Pause size={12} />
          <span>Checkpoint run</span>
        </button>
        <button
          type="button"
          className="btn-danger-outline workspace-control-btn"
          data-testid="cancel-run-button"
          disabled={actionBusy || terminalStatus}
          title="Cancel the GitHub Actions workflow run (distinct from Stop agent and Finish run)"
          onClick={() => void handleCancel()}
        >
          {actionBusy ? "Cancelling…" : "Cancel run"}
        </button>
      </>
    ) : null;

  const inlineAlert = actionError ?? loadError;
  const commandBarAlert = inlineAlert ? (
    <span className="error workspace-inline-error" role="alert" data-testid="run-action-error">
      {inlineAlert}
    </span>
  ) : null;

  if (loadError && !runRecord) {
    return (
      <div className="app workspace-app run-detail-page" data-testid="run-detail-error">
        <header className="workspace-command-bar">
          <div className="workspace-command-bar-inner">
            <div className="workspace-bar-left">
              <button
                type="button"
                className="btn-ghost workspace-back-btn"
                data-testid="back-to-runs"
                onClick={onBack}
              >
                <ArrowLeft size={14} />
                <span>Runs</span>
              </button>
              <BrandMark size={24} className="workspace-brand-mark" />
              <span className="workspace-brand-title">Agent Actions Console</span>
            </div>
            <div className="workspace-bar-right">
              <ThemeToggle className="theme-toggle-compact" />
            </div>
          </div>
        </header>
        <main className="workspace-body">
          <p className="error-banner" role="alert">
            {loadError}
          </p>
        </main>
      </div>
    );
  }

  return (
    <RunWorkspace
      store={store}
      state={state}
      sendCommand={sendCommand}
      socketReady={socketReady && hydrated}
      commandBarLeft={commandBarLeft}
      commandBarAdminActions={commandBarAdminActions}
      commandBarAlert={commandBarAlert}
      headerInfo={{
        runId,
        repository: runRecord?.repository ?? null,
        refName: runRecord?.ref ?? null,
        sha: runRecord?.sha ?? null,
        createdAt: runRecord?.createdAt ?? null,
        startedAt: runRecord?.startedAt ?? null,
        endedAt: runRecord?.endedAt ?? null,
        status: displayStatus,
        model: state.run.model ?? runRecord?.model ?? null,
        executionMode: runRecord?.executionMode ?? null,
        costUsd: state.run.costUsd ?? null,
        runnerConnected: runRecord?.runnerConnected ?? null,
      }}
      orchestration={runRecord?.orchestration ?? null}
      supervisionPolicy={runRecord?.supervisionPolicy}
      canApproveUpdate={canApprove}
      onRecordException={canApprove && runRecord?.id === runId && runRecord.runnerConnected && !runRecord.cancelRequestedAt
        ? recordException : undefined}
      publication={runRecord?.publication ?? null}
      jiraSyncPanel={
        runRecord?.jiraSync ? (
          <JiraSyncCard
            sync={runRecord.jiraSync}
            canAdmin={canAdmin}
            onRetry={handleRetryJiraSync}
            busy={jiraSyncBusy}
            error={jiraSyncError}
          />
        ) : null
      }
      connectionLabel="Control plane"
      shutdownLabel="Finish run"
      resultPanel={
        <>
          {runRecord?.prFeedback ? (
            <section className="panel" aria-label="Pull request feedback">
              <PrFeedback run={runRecord} session={pollingStopped ? null : session} onOpen={onOpenRun} />
            </section>
          ) : null}
          {runRecord?.checkpoint ? (
            <CheckpointCard
              checkpoint={runRecord.checkpoint}
              status={runRecord.checkpointStatus ?? null}
              supervisionPolicy={runRecord.orchestration?.supervisionPolicy ?? runRecord.supervisionPolicy}
              canResume={canAdmin}
              onResume={handleResume}
            />
          ) : null}
          <RunResult
            result={result}
            status={displayStatus}
            errorSummary={errorSummary}
            publication={runRecord?.publication ?? null}
          />
        </>
      }
    />
  );
}
