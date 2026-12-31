import { useCallback, useEffect, useState, type ReactElement } from "react";
import {
  detectConsoleMode,
  getSession,
  logoutOperator,
  type OperatorSessionInfo,
} from "./api/runs";
import { BrandMark } from "./components/Icons";
import { Login } from "./components/Login";
import { LocalConsole } from "./pages/LocalConsole";
import { RunDetail } from "./pages/RunDetail";
import { RunList } from "./pages/RunList";

type Mode = "loading" | "local" | "auth" | "ready";

const RUN_PATH = /^\/runs\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const APP_TITLE = "Agent Actions Console";

function getDocumentTitle(mode: Mode, runId: string | undefined): string {
  switch (mode) {
    case "auth":
      return `Sign in · ${APP_TITLE}`;
    case "local":
      return `Local Bridge · ${APP_TITLE}`;
    case "ready":
      return runId !== undefined ? `Run · ${APP_TITLE}` : `Runs · ${APP_TITLE}`;
    case "loading":
      return APP_TITLE;
  }
}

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

export function App(): ReactElement {
  const [mode, setMode] = useState<Mode>("loading");
  const [session, setSession] = useState<OperatorSessionInfo | null>(null);
  const [pathname, navigate] = usePathname();
  const handleUnauthorized = useCallback(() => setMode("auth"), []);

  const runMatch = RUN_PATH.exec(pathname);
  const runId = runMatch?.[1];
  const pageTitle = getDocumentTitle(mode, runId);

  useEffect(() => {
    document.title = pageTitle;
  }, [pageTitle]);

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
      <div className="loading-page auth-wash" data-testid="console-loading">
        <div className="loading-card" role="status" aria-live="polite">
          <BrandMark size={44} className="loading-brand-mark" />
          <p className="loading-title">Agent Actions Console</p>
          <div className="loading-progress" aria-hidden="true">
            <div className="loading-progress-bar" />
          </div>
          <p className="loading-status">Loading console…</p>
        </div>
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

  if (runId !== undefined) {
    return (
      <RunDetail
        key={runId}
        runId={runId}
        session={session}
        onBack={() => navigate("/")}
        onOpenRun={(id) => navigate(`/runs/${id}`)}
        onUnauthorized={handleUnauthorized}
      />
    );
  }
  return (
    <RunList
      session={session}
      onOpen={(id) => navigate(`/runs/${id}`)}
      onUnauthorized={handleUnauthorized}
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
