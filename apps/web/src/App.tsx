import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { DialogResponse } from "@agent-actions-console/protocol";
import { ConsoleSocket, type BrowserCommandInput } from "./api/socket";
import { Composer, type ComposerMode } from "./components/Composer";
import { Conversation } from "./components/Conversation";
import { DialogHost } from "./components/DialogHost";
import { RunControls } from "./components/RunControls";
import { ToolActivity } from "./components/ToolActivity";
import { RunStore } from "./state/run";

export function App() {
  const storeRef = useRef<RunStore | null>(null);
  if (storeRef.current === null) storeRef.current = new RunStore();
  const store = storeRef.current;
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const socketRef = useRef<ConsoleSocket | null>(null);
  const [socketReady, setSocketReady] = useState(false);

  useEffect(() => {
    const socket = new ConsoleSocket({
      onEvent: (event) => store.applyEvent(event),
      onConnectionChange: (status) => store.setConnectionStatus(status),
    });
    socketRef.current = socket;
    setSocketReady(true);
    socket.connect();
    return () => {
      socketRef.current = null;
      setSocketReady(false);
      socket.close();
    };
  }, [store]);

  const sendCommand = useCallback((input: BrowserCommandInput): boolean => {
    const socket = socketRef.current;
    if (!socket) return false;
    return socket.sendCommand(input) !== null;
  }, []);

  const connected = state.connection.status === "connected";

  const handleSend = useCallback(
    (message: string, mode: ComposerMode): boolean => {
      if (mode === "steer") return sendCommand({ type: "steer", message });
      if (mode === "follow_up") return sendCommand({ type: "follow_up", message });
      return sendCommand({ type: "prompt", message });
    },
    [sendCommand],
  );

  const handleDialogResponse = useCallback(
    (requestId: string, response: DialogResponse): void => {
      sendCommand({ type: "dialog_response", requestId, response });
    },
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

  return (
    <div className="app" data-testid="app" data-socket-ready={socketReady ? "true" : "false"}>
      <header className="topbar">
        <div className="brand">
          <h1>Agent Actions Console</h1>
          <p className="subtitle">Local Pi RPC Phase 1 · loopback-only operator console</p>
        </div>
        <RunControls
          connectionStatus={state.connection.status}
          clients={state.connection.clients}
          run={state.run}
          lastSettled={state.lastSettled}
          onStart={() => sendCommand({ type: "start" })}
          onAbort={(clearQueue) =>
            sendCommand({ type: "abort", ...(clearQueue ? { clearQueue: true } : {}) })
          }
          onShutdown={() => sendCommand({ type: "shutdown" })}
        />
      </header>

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

      <main className="layout">
        <div className="main-column">
          <Conversation messages={state.messages} />
          <ToolActivity tools={state.tools} />
        </div>
        <aside className="side-column">
          <DialogHost
            dialogs={state.dialogs}
            connected={connected}
            onRespond={handleDialogResponse}
          />

          {pendingDialogCount > 0 ? (
            <p className="muted" data-testid="pending-dialog-count">
              {pendingDialogCount} dialog{pendingDialogCount === 1 ? "" : "s"} waiting
            </p>
          ) : null}

          {state.notifications.length > 0 ? (
            <section className="panel" aria-label="Notifications" data-testid="notifications">
              <h2>Notifications</h2>
              <ul>
                {state.notifications.map((notification) => (
                  <li key={notification.id} className={`notice notice-${notification.level}`}>
                    {notification.message}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {hasExtensionInfo ? (
            <section className="panel" aria-label="Extension state" data-testid="extension-state">
              <h2>Extension state</h2>
              {state.extensionTitle ? <p>Title: {state.extensionTitle}</p> : null}
              {extensionStatusEntries.length > 0 ? (
                <ul>
                  {extensionStatusEntries.map(([key, value]) => (
                    <li key={key}>
                      {key}: {value}
                    </li>
                  ))}
                </ul>
              ) : null}
              {extensionWidgetEntries.map(([key, lines]) => (
                <pre key={key} data-testid={`extension-widget-${key}`}>
                  {lines.join("\n")}
                </pre>
              ))}
              {state.extensionEditorText ? (
                <p>Editor suggestion available: {state.extensionEditorText}</p>
              ) : null}
            </section>
          ) : null}

          {state.retry || state.compaction || state.processExit ? (
            <section className="panel" aria-label="Lifecycle" data-testid="lifecycle-state">
              <h2>Lifecycle</h2>
              {state.retry ? (
                <p>
                  Retry ({state.retry.phase}): attempt {state.retry.attempt ?? "?"}/
                  {state.retry.maxAttempts ?? "?"}
                  {state.retry.errorMessage ? ` — ${state.retry.errorMessage}` : ""}
                  {state.retry.finalError ? ` — ${state.retry.finalError}` : ""}
                </p>
              ) : null}
              {state.compaction ? (
                <p>
                  Compaction ({state.compaction.phase})
                  {state.compaction.reason ? `: ${state.compaction.reason}` : ""}
                  {state.compaction.errorMessage ? ` — ${state.compaction.errorMessage}` : ""}
                </p>
              ) : null}
              {state.processExit ? (
                <p data-testid="process-exit">
                  Pi exit: code {state.processExit.code ?? "null"}, signal{" "}
                  {state.processExit.signal ?? "null"} ({state.processExit.expected ? "expected" : "unexpected"})
                  {state.processExit.error ? ` — ${state.processExit.error}` : ""}
                </p>
              ) : null}
            </section>
          ) : null}

          {state.diagnostics.length > 0 ? (
            <details className="panel diagnostics" data-testid="diagnostics">
              <summary>Diagnostics ({state.diagnostics.length})</summary>
              <ul>
                {state.diagnostics.slice(-20).map((diagnostic, index) => (
                  <li key={`${diagnostic.timestamp}-${index}`}>
                    <strong>
                      [{diagnostic.source}/{diagnostic.level}]
                    </strong>{" "}
                    {diagnostic.message}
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
  );
}
