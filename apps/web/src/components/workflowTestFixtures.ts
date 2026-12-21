import {
  WORKFLOW_PHASES,
  type WorkflowArtifactSnapshot,
  type WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";
import type { UiDialog } from "../state/run";

export function makeProjection(
  overrides: Partial<WorkflowProjectionSnapshot> = {},
): WorkflowProjectionSnapshot {
  const base: WorkflowProjectionSnapshot = {
    schemaVersion: 1,
    currentPhase: "unknown",
    currentPhaseSource: "unknown",
    phases: WORKFLOW_PHASES.map((phase) => ({
      phase,
      status: "unknown" as const,
      summary: null,
      source: "unknown" as const,
      updatedAt: "2026-12-20T00:00:00.000Z",
    })),
    approvals: [],
    tasks: [],
    findings: [],
    verifications: [],
    artifacts: [],
    artifactLimit: null,
    execution: {
      selectedMode: "inline",
      source: "observed",
      subagentAvailable: false,
      taskToolAvailable: false,
      notes: ["No subagent tool detected; inline executing-plans is the available baseline."],
    },
    finish: {
      environment: "detached_ci",
      options: [
        { id: "push_pr", label: "Push branch and create pull request", available: false, reason: "read-only" },
        { id: "keep_branch", label: "Keep branch (no push)", available: true },
        { id: "merge_local", label: "Merge locally (explicit)", available: false, reason: "detached CI" },
      ],
      selectedOption: null,
      selectedChoice: null,
      source: "unknown",
      approved: null,
      branch: null,
      commit: null,
      pullRequest: null,
      parked: [],
      deferred: [],
      updatedAt: "2026-12-20T00:00:00.000Z",
    },
    capabilities: {
      detachedCi: true,
      finishPublishEnabled: false,
      executionMode: "inline",
      companionConfigured: true,
      subagentAvailable: false,
      taskToolAvailable: false,
    },
    conflicts: [],
    notes: [],
    updatedAt: "2026-12-20T00:00:00.000Z",
  };
  return {
    ...base,
    ...overrides,
    phases: overrides.phases ?? base.phases,
    execution: overrides.execution ?? base.execution,
    finish: overrides.finish ?? base.finish,
    capabilities: overrides.capabilities ?? base.capabilities,
  };
}

export function makeArtifact(
  overrides: Partial<WorkflowArtifactSnapshot> & { path?: string } = {},
): WorkflowArtifactSnapshot {
  const path = overrides.path ?? "docs/superpowers/specs/design.md";
  const content = overrides.content !== undefined ? overrides.content : "# Design\n\nSafe content\n";
  return {
    path,
    kind: "spec",
    revision: "a".repeat(64),
    sha256: "a".repeat(64),
    bytes: content?.length ?? 0,
    truncated: false,
    binary: false,
    source: "observed",
    content,
    contentChars: content?.length ?? 0,
    contentLimit: 24_000,
    observedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

export function makeDialog(overrides: Partial<UiDialog> & { requestId: string }): UiDialog {
  return {
    requestId: overrides.requestId,
    method: overrides.method ?? "select",
    ...(overrides.title !== undefined ? { title: overrides.title } : { title: "Approve?" }),
    ...(overrides.message !== undefined ? { message: overrides.message } : {}),
    ...(overrides.options !== undefined ? { options: overrides.options } : {}),
    ...(overrides.placeholder !== undefined ? { placeholder: overrides.placeholder } : {}),
    ...(overrides.prefill !== undefined ? { prefill: overrides.prefill } : {}),
    ...(overrides.timeout !== undefined ? { timeout: overrides.timeout } : {}),
    status: overrides.status ?? "pending",
    createdAt: overrides.createdAt ?? "2026-12-20T00:00:00.000Z",
  };
}
