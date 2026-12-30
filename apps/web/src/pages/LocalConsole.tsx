import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import { ConsoleSocket, type BrowserCommandInput } from "../api/socket";
import { BrandMark } from "../components/Icons";
import { RunWorkspace } from "../components/RunWorkspace";
import { RunStore } from "../state/run";

/** Phase 1 loopback bridge console, preserved when /api/session is absent. */
export function LocalConsole(): ReactElement {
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

  return (
    <RunWorkspace
      store={store}
      state={state}
      sendCommand={sendCommand}
      socketReady={socketReady}
      commandBarLeft={
        <div className="workspace-brand-inline">
          <BrandMark size={24} className="workspace-brand-mark" />
          <span className="workspace-brand-title">Agent Actions Console</span>
          <span className="badge badge-info workspace-local-pill">Local bridge</span>
        </div>
      }
      headerInfo={{
        runId: state.runId,
        model: state.run.model,
        status: state.run.status,
        costUsd: state.run.costUsd ?? null,
      }}
      connectionLabel="Bridge"
      shutdownLabel="Shutdown bridge"
    />
  );
}
