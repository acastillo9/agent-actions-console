import { useState, type FormEvent, type ReactElement } from "react";
import { ApiError, loginOperator } from "../api/runs";
import {
  AlertTriangle,
  BrandMark,
  CheckCircle,
  Eye,
  EyeOff,
  Github,
  Lock,
  ShieldCheck,
} from "./Icons";
import { ThemeToggle } from "./ThemeToggle";

export interface LoginProps {
  onAuthenticated: () => void;
  authMode?: "github" | "token";
  loginUrl?: string;
}

export function Login({
  onAuthenticated,
  authMode = "token",
  loginUrl,
}: LoginProps): ReactElement {
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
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
      setShowToken(false);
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
    <div className="login-page auth-wash" data-testid="login-page">
      <div className="login-utility">
        <ThemeToggle />
      </div>
      <main className="login-main">
        <div className="login-card">
          <div className="login-brand">
            <BrandMark size={44} className="login-brand-mark" />
            <h1 className="login-title">Agent Actions Console</h1>
            <p className="login-subtitle">Private operator sign-in</p>
          </div>

          {authMode === "github" ? (
            <section className="login-section" aria-label="GitHub sign-in">
              <a
                className="btn-primary login-github-cta"
                data-testid="github-login"
                href={loginUrl ?? "/api/auth/github/start"}
              >
                <Github size={18} />
                <span>Sign in with GitHub</span>
              </a>

              <ul className="login-security-list" aria-label="Security and authorization summary">
                <li>
                  <ShieldCheck size={15} className="login-security-icon" />
                  <span>
                    <strong>Repository allowlist</strong> — access is scoped to explicitly
                    allowlisted repositories.
                  </span>
                </li>
                <li>
                  <CheckCircle size={15} className="login-security-icon" />
                  <span>
                    <strong>Per-action role checks</strong> — GitHub repository permissions are
                    re-checked on every operator action.
                  </span>
                </li>
                <li>
                  <Lock size={15} className="login-security-icon" />
                  <span>
                    <strong>HttpOnly session cookie</strong> — credentials stay server-side in a
                    same-origin HttpOnly cookie.
                  </span>
                </li>
              </ul>
            </section>
          ) : (
            <form className="login-form" onSubmit={(event) => void handleSubmit(event)}>
              <div className="login-dev-row">
                <span className="login-dev-badge">
                  <Lock size={12} />
                  Development mode only
                </span>
              </div>

              <div className="login-field">
                <label className="login-label" htmlFor="operator-token">
                  Operator token
                </label>
                <div className="login-token-field">
                  <input
                    id="operator-token"
                    className="login-token-input"
                    data-testid="login-token"
                    type={showToken ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Enter operator token"
                    value={token}
                    onChange={(event) => setToken(event.target.value)}
                    disabled={busy}
                  />
                  <button
                    type="button"
                    className="login-token-toggle"
                    data-testid="login-token-toggle"
                    aria-label={showToken ? "Hide operator token" : "Show operator token"}
                    aria-pressed={showToken}
                    disabled={busy}
                    onClick={() => setShowToken((visible) => !visible)}
                  >
                    {showToken ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
              </div>

              {error ? (
                <div className="login-error" role="alert" data-testid="login-error">
                  <AlertTriangle size={16} className="login-error-icon" />
                  <span>{error}</span>
                </div>
              ) : null}

              <button
                type="submit"
                className="btn-primary login-submit"
                data-testid="login-submit"
                disabled={busy || token.length === 0}
              >
                {busy ? "Signing in…" : "Sign in"}
              </button>

              <p className="login-footnote">
                Exchanged for a same-origin HttpOnly session cookie; never stored in browser
                storage or URLs. Production disables shared-token login.
              </p>
            </form>
          )}
        </div>
      </main>
    </div>
  );
}
