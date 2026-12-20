import { useCallback, useEffect, useState } from "react";
import { detectConsoleMode, logoutOperator } from "./api/runs";
import { Login } from "./components/Login";
import { LocalConsole } from "./pages/LocalConsole";
import { RunDetail } from "./pages/RunDetail";
import { RunList } from "./pages/RunList";

type Mode = "loading" | "local" | "auth" | "ready";

const RUN_PATH = /^\/runs\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function usePathname(): [string, (path: string) => void] {
  const [pathname, setPathname] = useState(() => window.location.pathname);
  useEffect(() => {
    const onPop = (): void => setPathname(window.location.pathname);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const navigate = useCallback((path: string): void => {
    window.history.pushState({}, "", path);
    setPathname(path);
  }, []);
  return [pathname, navigate];
}

export function App() {
  const [mode, setMode] = useState<Mode>("loading");
  const [pathname, navigate] = usePathname();

  useEffect(() => {
    let cancelled = false;
    void detectConsoleMode().then((result) => {
      if (cancelled) return;
      if (result.mode === "local") {
        setMode("local");
      } else {
        setMode(result.authenticated ? "ready" : "auth");
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (mode === "loading") {
    return (
      <div className="app loading-page" data-testid="console-loading">
        Loading console…
      </div>
    );
  }
  if (mode === "local") return <LocalConsole />;
  if (mode === "auth") {
    return <Login onAuthenticated={() => setMode("ready")} />;
  }

  const runMatch = RUN_PATH.exec(pathname);
  const runId = runMatch?.[1];
  if (runId !== undefined) {
    return (
      <RunDetail
        key={runId}
        runId={runId}
        onBack={() => navigate("/")}
        onUnauthorized={() => setMode("auth")}
      />
    );
  }
  return (
    <RunList
      onOpen={(id) => navigate(`/runs/${id}`)}
      onUnauthorized={() => setMode("auth")}
      onLogout={async () => {
        try {
          await logoutOperator();
        } catch {
          // Clearing the local view is still safe if the network call fails.
        }
        setMode("auth");
      }}
    />
  );
}
