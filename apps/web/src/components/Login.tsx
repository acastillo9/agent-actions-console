import { useState, type FormEvent } from "react";
import { ApiError, loginOperator } from "../api/runs";

export interface LoginProps {
  onAuthenticated: () => void;
  authMode?: "github" | "token";
  loginUrl?: string;
}

export function Login({ onAuthenticated, authMode = "token", loginUrl }: LoginProps) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (token.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      await loginOperator(token);
      setToken("");
      onAuthenticated();
    } catch (caught) {
      setError(
        caught instanceof ApiError && caught.status === 401
          ? "Invalid operator token."
          : "Unable to sign in.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="app login-page" data-testid="login-page">
      <header className="topbar">
        <div className="brand">
          <h1>Agent Actions Console</h1>
          <p className="subtitle">Private operator sign-in</p>
        </div>
      </header>
      <main className="login-main">
        {authMode === "github" ? (
          <section className="panel login-form" aria-label="GitHub sign-in">
            <h2>Sign in with GitHub</h2>
            <p className="muted">
              Operators are authenticated with GitHub and authorized per repository role. Access is
              re-checked against the repository allowlist and current GitHub permission.
            </p>
            <a
              className="button-link"
              data-testid="github-login"
              href={loginUrl ?? "/api/auth/github/start"}
            >
              Sign in with GitHub
            </a>
          </section>
        ) : (
          <form className="panel login-form" onSubmit={(event) => void handleSubmit(event)}>
            <label htmlFor="operator-token">Operator token</label>
            <input
              id="operator-token"
              data-testid="login-token"
              type="password"
              autoComplete="off"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              disabled={busy}
            />
            {error ? (
              <p className="error" role="alert" data-testid="login-error">
                {error}
              </p>
            ) : null}
            <button type="submit" data-testid="login-submit" disabled={busy || token.length === 0}>
              {busy ? "Signing in…" : "Sign in"}
            </button>
            <p className="muted">
              Development token mode only: exchanged for a same-origin HttpOnly session cookie; it
              is not stored in browser storage or URLs. Production disables shared-token login.
            </p>
          </form>
        )}
      </main>
    </div>
  );
}
