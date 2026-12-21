import { useCallback, useEffect, useState } from "react";
import {
  detectConsoleMode,
  getSession,
  logoutOperator,
  type OperatorSessionInfo,
} from "./api/runs";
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
  const [session, setSession] = useState<OperatorSessionInfo | null>(null);
  const [pathname, navigate] = usePathname();

  useEffect(() => {
    let cancelled = false;
    void detectConsoleMode().then((result) => {
      if (cancelled) return;
      if (result.mode === "local") {
        setMode("local");
      } else {
        setSession(result.session);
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
    return (
      <Login
        authMode={session?.authMode ?? "token"}
        {...(session?.loginUrl !== undefined ? { loginUrl: session.loginUrl } : {})}
        onAuthenticated={() => {
          void getSession()
            .then((info) => setSession(info))
            .catch(() => undefined);
          setMode("ready");
        }}
      />
    );
  }

  const runMatch = RUN_PATH.exec(pathname);
  const runId = runMatch?.[1];
  if (runId !== undefined) {
    return (
      <RunDetail
        key={runId}
        runId={runId}
        session={session}
        onBack={() => navigate("/")}
        onOpenRun={(id) => navigate(`/runs/${id}`)}
        onUnauthorized={() => setMode("auth")}
      />
    );
  }
  return (
    <RunList
      session={session}
      onOpen={(id) => navigate(`/runs/${id}`)}
      onUnauthorized={() => setMode("auth")}
      onLogout={async () => {
        try {
          await logoutOperator();
        } catch {
          // Clearing the local view is still safe if the network call fails.
        }
        setSession(null);
        setMode("auth");
      }}
    />
  );
}
