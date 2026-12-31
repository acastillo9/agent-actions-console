import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { isTerminalRunStatus } from "@agent-actions-console/protocol";
import { ConsoleSocket, type BrowserCommandInput } from "../api/socket";
import {
  ApiError,
  cancelRun,
  dispatchRun,
  getRun,
  hydrateRun,
  retryJiraSync,
  type OperatorSessionInfo,
  type RunDetail as RunDetailRecord,
} from "../api/runs";
import { CheckpointCard } from "../components/CheckpointCard";
import { ArrowLeft, BrandMark, Pause, Ticket } from "../components/Icons";
import { JiraSyncCard } from "../components/JiraSyncCard";
import { RolloutBadge } from "../components/RolloutBadge";
import { RunResult } from "../components/RunResult";
import { RunWorkspace } from "../components/RunWorkspace";
import { ThemeToggle } from "../components/ThemeToggle";
import { RunStore } from "../state/run";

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

  const displayStatus = state.runFinalized?.status ?? runRecord?.status ?? "queued";
  const terminalStatus = isTerminalRunStatus(displayStatus);
  terminalRef.current = terminalStatus;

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
        store.hydrate(initialState);
        setRunRecord(detail);
        terminalRef.current = isTerminalRunStatus(initialState.runFinalized?.status ?? detail.status);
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
    if (terminalStatus) {
      socketRef.current?.markTerminal();
    }
  }, [terminalStatus]);

  useEffect(() => {
    if (!hydrated || terminalStatus || pollingStopped) return;
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    const pollOnce = (): void => {
      if (cancelled || document.visibilityState === "hidden") return;
      void getRun(runId)
        .then((detail) => {
          if (cancelled) return;
          setRunRecord(detail);
          if (isTerminalRunStatus(detail.status)) {
            terminalRef.current = true;
            socketRef.current?.markTerminal();
            if (timer !== null) {
              clearInterval(timer);
              timer = null;
            }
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
        });
    };

    const startPolling = (): void => {
      if (timer !== null || cancelled || document.visibilityState === "hidden") return;
      timer = setInterval(pollOnce, 1_000);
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
  }, [runId, hydrated, terminalStatus, pollingStopped, onUnauthorized]);

  useEffect(() => {
    // A terminal snapshot already includes final detail. Only refresh if the
    // final event came later (live, or during legacy HTTP pagination).
    if (!hydrated || !state.runFinalized || !runRecord || runRecord.latestSequence >= state.lastSequence) return;
    let cancelled = false;
    void getRun(runId)
      .then((detail) => {
        if (!cancelled) setRunRecord(detail);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [runId, hydrated, state.runFinalized, state.lastSequence, runRecord?.latestSequence]);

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
      const response = await dispatchRun(
        {
          repository: `${runRecord.repository.owner}/${runRecord.repository.name}`,
          resumeFromRunId: runRecord.id,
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
          {runRecord.resumeFromRunId ? (
            <span className="workspace-meta-chip" data-testid="resumed-from">
              resumed from {runRecord.resumeFromRunId}
            </span>
          ) : null}
          {runRecord.source ? (
            <span className="workspace-source-chip" data-testid="run-source">
              <Ticket size={12} />
              {runRecord.source.issueUrl.startsWith("https://") ? (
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
          {runRecord?.checkpoint ? (
            <CheckpointCard
              checkpoint={runRecord.checkpoint}
              status={runRecord.checkpointStatus ?? null}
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
