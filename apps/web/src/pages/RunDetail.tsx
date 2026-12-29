import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ConsoleSocket, type BrowserCommandInput } from "../api/socket";
import {
  ApiError,
  cancelRun,
  dispatchRun,
  getRun,
  hydrateRunEvents,
  retryJiraSync,
  type OperatorSessionInfo,
  type RunDetail as RunDetailRecord,
} from "../api/runs";
import { CheckpointCard } from "../components/CheckpointCard";
import { JiraSyncCard } from "../components/JiraSyncCard";
import { RolloutBadge } from "../components/RolloutBadge";
import { RunResult } from "../components/RunResult";
import { RunWorkspace } from "../components/RunWorkspace";
import { RunStore } from "../state/run";

export interface RunDetailProps {
  runId: string;
  onBack: () => void;
  onUnauthorized: () => void;
  session?: OperatorSessionInfo | null;
  onOpenRun?: (runId: string) => void;
}

function shortSha(sha: string): string {
  return sha.length > 12 ? sha.slice(0, 12) : sha;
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
}: RunDetailProps) {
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

  const handleError = useCallback(
    (caught: unknown, fallback: string): void => {
      if (caught instanceof ApiError && caught.status === 401) {
        onUnauthorized();
        return;
      }
      if (caught instanceof ApiError && caught.status === 403) {
        setLoadError("You are not authorized to view this run.");
        return;
      }
      if (caught instanceof ApiError && caught.status === 404) {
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

    const load = async (): Promise<void> => {
      try {
        const detail = await getRun(runId);
        if (cancelled) return;
        setRunRecord(detail);
        const history = await hydrateRunEvents(runId, {
          isCancelled: () => cancelled,
          onBatch: (events) => {
            for (const event of events) store.applyEvent(event);
          },
        });
        if (cancelled) return;
        void history;
        // Resume from the last hydrated sequence; the socket replays anything
        // that arrived between HTTP pagination and this subscription.
        const resumeCursor = store.getSnapshot().lastSequence;
        socket = new ConsoleSocket({
          runId,
          initialCursor: resumeCursor,
          onEvent: (event) => store.applyEvent(event),
          onConnectionChange: (status) => store.setConnectionStatus(status),
        });
        socketRef.current = socket;
        setSocketReady(true);
        setHydrated(true);
        socket.connect();
      } catch (caught) {
        if (!cancelled) handleError(caught, "Failed to load run");
      }
    };
    void load();

    const poll = setInterval(() => {
      void getRun(runId)
        .then((detail) => {
          if (!cancelled) setRunRecord(detail);
        })
        .catch((caught: unknown) => {
          if (cancelled) return;
          if (caught instanceof ApiError && caught.status === 401) {
            onUnauthorized();
          } else if (caught instanceof ApiError && caught.status === 403) {
            setLoadError("You are not authorized to view this run.");
          }
        });
    }, 1_000);

    return () => {
      cancelled = true;
      clearInterval(poll);
      socketRef.current = null;
      if (socket) socket.close();
      setSocketReady(false);
    };
  }, [runId, store, handleError, onUnauthorized]);

  useEffect(() => {
    if (!state.runFinalized) return;
    let cancelled = false;
    void getRun(runId)
      .then((detail) => {
        if (!cancelled) setRunRecord(detail);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [runId, state.runFinalized]);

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

  const displayStatus = state.runFinalized?.status ?? runRecord?.status ?? "queued";
  const result = state.runFinalized ?? runRecord?.result ?? null;
  const errorSummary = runRecord?.errorSummary ?? null;
  const canAdmin = session?.canDispatch === true;
  const terminalStatus =
    displayStatus === "completed" ||
    displayStatus === "failed" ||
    displayStatus === "cancelled" ||
    displayStatus === "checkpointed";

  const topbarExtra = (
    <div className="run-detail-header" data-testid="run-detail-header">
      <button type="button" data-testid="back-to-runs" onClick={onBack}>
        ← Runs
      </button>
      <RolloutBadge rollout={session?.rollout} />
      {runRecord ? (
        <>
          <span className="badge" data-testid="run-status" data-status={displayStatus}>
            {displayStatus}
          </span>
          <span data-testid="run-detail-repo">
            {runRecord.repository.owner}/{runRecord.repository.name}
          </span>
          <span className="muted">
            {runRecord.githubRunId !== null
              ? `run ${runRecord.githubRunId}.${runRecord.githubRunAttempt ?? 1}`
              : "pending dispatch"}
            {" · "}
            {runRecord.ref} @ {shortSha(runRecord.sha)}
            {runRecord.dispatchState ? ` · dispatch: ${runRecord.dispatchState}` : ""}
          </span>
          {runRecord.model ? (
            <span className="muted">
              Model: {runRecord.model}
              {runRecord.thinkingLevel ? ` (${runRecord.thinkingLevel})` : ""}
            </span>
          ) : null}
          {runRecord.resumeFromRunId ? (
            <span className="muted" data-testid="resumed-from">
              resumed from {runRecord.resumeFromRunId}
            </span>
          ) : null}
          {runRecord.source ? (
            <span className="muted" data-testid="run-source">
              Jira:{" "}
              {runRecord.source.issueUrl.startsWith("https://") ? (
                <a href={runRecord.source.issueUrl} target="_blank" rel="noreferrer">
                  {runRecord.source.issueKey}
                </a>
              ) : (
                runRecord.source.issueKey
              )}
              {" · "}
              {runRecord.source.siteKey} · source state: {runRecord.source.state}
            </span>
          ) : null}
          {canAdmin ? (
            <>
              <button
                type="button"
                data-testid="checkpoint-run-button"
                disabled={actionBusy || !socketReady || terminalStatus}
                title="Stop new work, wait for an agent_settled safe boundary, and checkpoint this run"
                onClick={() => sendCommand({ type: "checkpoint" })}
              >
                Checkpoint run
              </button>
              <button
                type="button"
                data-testid="cancel-run-button"
                disabled={actionBusy || terminalStatus}
                title="Cancel the GitHub Actions workflow run (distinct from Stop agent and Finish run)"
                onClick={() => void handleCancel()}
              >
                {actionBusy ? "Cancelling…" : "Cancel run"}
              </button>
            </>
          ) : null}
          {actionError ? (
            <span className="error" role="alert" data-testid="run-action-error">
              {actionError}
            </span>
          ) : null}
        </>
      ) : (
        <span className="badge" data-testid="run-status">
          loading
        </span>
      )}
    </div>
  );

  if (loadError && !runRecord) {
    return (
      <div className="app run-detail-page" data-testid="run-detail-error">
        <header className="topbar">
          <div className="brand">
            <h1>Agent Actions Console</h1>
          </div>
          <button type="button" data-testid="back-to-runs" onClick={onBack}>
            ← Runs
          </button>
        </header>
        <main className="run-list-main">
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
      topbarExtra={topbarExtra}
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
