import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ConsoleSocket, type BrowserCommandInput } from "../api/socket";
import {
  ApiError,
  getRun,
  hydrateRunEvents,
  type RunDetail as RunDetailRecord,
} from "../api/runs";
import { RunResult } from "../components/RunResult";
import { RunWorkspace } from "../components/RunWorkspace";
import { RunStore } from "../state/run";

export interface RunDetailProps {
  runId: string;
  onBack: () => void;
  onUnauthorized: () => void;
}

function shortSha(sha: string): string {
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

export function RunDetail({ runId, onBack, onUnauthorized }: RunDetailProps) {
  const storeRef = useRef<RunStore | null>(null);
  if (storeRef.current === null) storeRef.current = new RunStore();
  const store = storeRef.current;
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const socketRef = useRef<ConsoleSocket | null>(null);
  const [runRecord, setRunRecord] = useState<RunDetailRecord | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [socketReady, setSocketReady] = useState(false);

  const handleError = useCallback(
    (caught: unknown, fallback: string): void => {
      if (caught instanceof ApiError && caught.status === 401) {
        onUnauthorized();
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
          if (!cancelled && caught instanceof ApiError && caught.status === 401) {
            onUnauthorized();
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

  const displayStatus = state.runFinalized?.status ?? runRecord?.status ?? "queued";
  const result = state.runFinalized ?? runRecord?.result ?? null;
  const errorSummary = runRecord?.errorSummary ?? null;

  const topbarExtra = (
    <div className="run-detail-header" data-testid="run-detail-header">
      <button type="button" data-testid="back-to-runs" onClick={onBack}>
        ← Runs
      </button>
      {runRecord ? (
        <>
          <span className="badge" data-testid="run-status" data-status={displayStatus}>
            {displayStatus}
          </span>
          <span data-testid="run-detail-repo">
            {runRecord.repository.owner}/{runRecord.repository.name}
          </span>
          <span className="muted">
            run {runRecord.githubRunId}.{runRecord.githubRunAttempt} · {runRecord.ref} @{" "}
            {shortSha(runRecord.sha)}
          </span>
          {runRecord.model ? <span className="muted">Model: {runRecord.model}</span> : null}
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
      connectionLabel="Control plane"
      shutdownLabel="Finish run"
      resultPanel={
        <RunResult result={result} status={displayStatus} errorSummary={errorSummary} />
      }
    />
  );
}
