import type { BrowserCommand } from "@agent-actions-console/protocol";
import type { AllowedRepository, ControlPlaneConfig } from "../config.js";

export type Role = "viewer" | "operator" | "approver" | "admin";

const ROLE_RANK: Record<Role, number> = {
  viewer: 1,
  operator: 2,
  approver: 3,
  admin: 4,
};

export type PermissionAction =
  | "view"
  | "resume"
  | "ping"
  | "start"
  | "prompt"
  | "steer"
  | "follow_up"
  | "dialog_response"
  | "approval"
  | "verification_exception"
  | "abort"
  | "shutdown"
  | "checkpoint"
  | "dispatch"
  | "iterate"
  | "cancel"
  | "resume_run"
  | "audit"
  | "audit_append"
  | "metrics"
  | "retention"
  | "jira_sync_retry";

const ACTION_ROLE: Record<PermissionAction, Role> = {
  view: "viewer",
  resume: "viewer",
  ping: "viewer",
  start: "operator",
  prompt: "operator",
  steer: "operator",
  follow_up: "operator",
  dialog_response: "operator",
  approval: "approver",
  verification_exception: "approver",
  abort: "operator",
  shutdown: "operator",
  checkpoint: "admin",
  dispatch: "admin",
  iterate: "operator",
  cancel: "admin",
  resume_run: "admin",
  audit: "admin",
  audit_append: "admin",
  metrics: "admin",
  retention: "admin",
  jira_sync_retry: "admin",
};

export function roleAtLeast(role: Role | null, required: Role): boolean {
  if (role === null) return false;
  return ROLE_RANK[role] >= ROLE_RANK[required];
}

export function requiredRoleForAction(action: PermissionAction): Role {
  return ACTION_ROLE[action];
}

export function isAuthorizedForAction(role: Role | null, action: PermissionAction): boolean {
  return roleAtLeast(role, ACTION_ROLE[action]);
}

export function findAllowedRepository(
  config: ControlPlaneConfig,
  owner: string,
  name: string,
): AllowedRepository | null {
  const lowerOwner = owner.toLowerCase();
  const lowerName = name.toLowerCase();
  return (
    config.allowedRepositories.find(
      (repo) => repo.owner.toLowerCase() === lowerOwner && repo.name.toLowerCase() === lowerName,
    ) ?? null
  );
}

export function repositoryAllowed(
  config: ControlPlaneConfig,
  repository: { owner: string; name: string; id?: number },
  requireConfiguredId: boolean = config.production,
): boolean {
  const allowed = findAllowedRepository(config, repository.owner, repository.name);
  if (!allowed) return false;
  if (allowed.id !== undefined && repository.id !== undefined && allowed.id !== repository.id) {
    return false;
  }
  if (requireConfiguredId && allowed.id === undefined) return false;
  return true;
}

/** Maps a GitHub repository permission/role name to the Phase 4 role hierarchy. */
export function roleFromGitHubPermission(
  permission: string | null | undefined,
  login: string,
  config: ControlPlaneConfig,
): Role | null {
  if (permission === null || permission === undefined) return null;
  const normalized = permission.toLowerCase();
  if (normalized === "none" || normalized === "") return null;
  let base: Role | null = null;
  if (normalized === "admin") base = "admin";
  else if (normalized === "maintain" || normalized === "write" || normalized === "push") base = "operator";
  else if (normalized === "triage" || normalized === "read" || normalized === "pull") base = "viewer";
  if (base === null) return null;
  const lowerLogin = login.toLowerCase();
  if (config.adminLogins.some((candidate) => candidate.toLowerCase() === lowerLogin)) {
    return "admin";
  }
  if (config.approverLogins.some((candidate) => candidate.toLowerCase() === lowerLogin)) {
    return "approver";
  }
  return base;
}

export function isFinishSensitiveApprovalKind(kind: string | undefined | null): boolean {
  return kind === "finish" || kind === "security_sensitive";
}

export function commandAction(
  command: BrowserCommand,
  context: { approvalKind?: string | null } = {},
): PermissionAction {
  switch (command.type) {
    case "checkpoint":
      return "checkpoint";
    case "dialog_response":
      if (isFinishSensitiveApprovalKind(context.approvalKind)) return "approval";
      return "dialog_response";
    case "resume":
      return "resume";
    case "ping":
      return "ping";
    case "start":
      return "start";
    case "prompt":
      return "prompt";
    case "steer":
      return "steer";
    case "follow_up":
      return "follow_up";
    case "abort":
      return "abort";
    case "shutdown":
      return "shutdown";
  }
}

export interface SessionUser {
  id: string;
  login: string;
}
