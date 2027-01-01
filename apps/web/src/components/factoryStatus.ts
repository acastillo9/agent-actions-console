import type { FactoryState, FactoryVerificationState } from "@agent-actions-console/protocol";

// The host also uses waiting_for_human_input when a settled run has unmet gates.
export function isWorkflowBlocked(state: FactoryState, reason?: string | null): boolean {
  return state === "waiting_for_human_input" && reason?.startsWith("workflow_incomplete:") === true;
}

export function factoryStatusLabel(
  state: FactoryState,
  reason?: string | null,
  verification?: FactoryVerificationState,
): string {
  if (isWorkflowBlocked(state, reason)) {
    return verification === "failed" ? "Blocked — verification failed" : "Blocked — workflow incomplete";
  }
  if (state === "waiting_for_approval") return "Waiting for approval";
  if (state === "waiting_for_human_input") return "Waiting for input";
  return state;
}
