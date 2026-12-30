import type { ReactElement, ReactNode } from "react";
import type { RolloutInfo } from "../api/runs";
import { BrandMark } from "./Icons";
import { RolloutBadge } from "./RolloutBadge";
import { ThemeToggle } from "./ThemeToggle";

export interface AppHeaderUser {
  id?: string;
  login: string;
}

export interface AppHeaderProps {
  onBrandClick?: () => void;
  breadcrumb?: ReactNode;
  subtitle?: string;
  rollout?: RolloutInfo | undefined;
  user?: AppHeaderUser | null;
  onLogout?: () => void | Promise<void>;
  actions?: ReactNode;
}

export function getUserInitials(login: string): string {
  const parts = login
    .trim()
    .split(/[-_.\s]+/)
    .map((part) => part.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ""))
    .filter((part) => part.length > 0);
  if (parts.length === 0) return "?";
  const first = parts[0];
  const second = parts[1];
  if (first !== undefined && second !== undefined) {
    return `${first.charAt(0)}${second.charAt(0)}`.toUpperCase();
  }
  if (first !== undefined) {
    return first.slice(0, 2).toUpperCase();
  }
  return "?";
}

export function AppHeader({
  onBrandClick,
  breadcrumb,
  subtitle,
  rollout,
  user,
  onLogout,
  actions,
}: AppHeaderProps = {}): ReactElement {
  const trimmedLogin = user?.login.trim() ?? "";
  const hasUser = trimmedLogin.length > 0;

  return (
    <header className="app-header" data-testid="app-header">
      <div className="app-header-inner">
        <div className="app-header-left">
          <h1 className="app-header-heading">
            {onBrandClick ? (
              <button
                type="button"
                className="app-header-brand app-header-brand-button"
                data-testid="app-header-brand"
                onClick={onBrandClick}
              >
                <BrandMark size={28} className="app-header-mark" />
                <span className="app-header-title">Agent Actions Console</span>
              </button>
            ) : (
              <span className="app-header-brand" data-testid="app-header-brand">
                <BrandMark size={28} className="app-header-mark" />
                <span className="app-header-title">Agent Actions Console</span>
              </span>
            )}
          </h1>
          {breadcrumb ? (
            <div className="app-header-breadcrumb">
              <span className="app-header-divider" aria-hidden="true">
                /
              </span>
              {breadcrumb}
            </div>
          ) : null}
          {subtitle ? <span className="app-header-subtitle">{subtitle}</span> : null}
        </div>

        <div className="app-header-right">
          <RolloutBadge rollout={rollout} />
          {actions}
          {hasUser && user ? (
            <span className="app-header-user" title={`Signed in as ${user.login}`}>
              <span
                className="app-header-user-avatar"
                aria-hidden="true"
                data-testid="user-initials"
              >
                {getUserInitials(user.login)}
              </span>
              <span className="app-header-user-login" data-testid="signed-in-user">
                {user.login}
              </span>
            </span>
          ) : null}
          <ThemeToggle />
          {onLogout ? (
            <button
              type="button"
              className="btn-ghost app-header-logout"
              data-testid="logout-button"
              onClick={() => void onLogout()}
            >
              Sign out
            </button>
          ) : null}
        </div>
      </div>
    </header>
  );
}
