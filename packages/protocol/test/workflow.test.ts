import { describe, expect, it } from "vitest";
import {
  ARTIFACT_LIMITS,
  PROTOCOL_VERSION,
  WORKFLOW_PHASES,
  WORKFLOW_PIPELINE_PHASES,
  WorkflowArtifactSnapshotSchema,
  WorkflowProjectionSnapshotSchema,
  WorkflowReportPayloadSchema,
  isSafeRepoRelativePath,
  validateBridgeEvent,
  validateBrowserCommand,
} from "../src/index.js";
import type { WorkflowProjectionSnapshot } from "../src/index.js";

function snapshot(): WorkflowProjectionSnapshot {
  return {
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
      notes: [],
    },
    finish: {
      environment: "detached_ci",
      options: [
        { id: "push_pr", label: "Push branch and create pull request", available: false, reason: "read-only" },
        { id: "keep_branch", label: "Keep branch (no push)", available: true },
        { id: "merge_local", label: "Merge locally", available: false, reason: "detached" },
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
}

describe("Phase 3 workflow/artifact protocol contracts", () => {
  it("keeps workflow phases separate from run states and includes special phases", () => {
    expect(WORKFLOW_PIPELINE_PHASES).toEqual([
      "brainstorming",
      "design_review",
      "planning",
      "plan_review",
      "execution",
      "review",
      "finishing",
      "complete",
    ]);
    expect(WORKFLOW_PHASES).toEqual([...WORKFLOW_PIPELINE_PHASES, "blocked", "unknown"]);
    for (const phase of WORKFLOW_PHASES) {
      expect(["ready", "streaming", "stopped", "failed", "starting"]).not.toContain(phase);
    }
  });

  it("validates repository-relative paths and rejects absolute/traversal/backslash/NUL", () => {
    for (const good of [
      "docs/superpowers/specs/2026-12-20-x.md",
      ".superpowers/sdd/demo/progress.md",
      "a/b.txt",
    ]) {
      expect(isSafeRepoRelativePath(good)).toBe(true);
    }
    for (const bad of [
      "",
      "/etc/passwd",
      "../escape.md",
      "a/../../b.md",
      "a\\b.md",
      "C:/file.md",
      "a/./b",
      "a//b",
      "a\0b",
      `${"x".repeat(ARTIFACT_LIMITS.maxPathChars + 1)}`,
    ]) {
      expect(isSafeRepoRelativePath(bad)).toBe(false);
    }
  });

  it("validates projection, report, and artifact event payloads", () => {
    const parsed = WorkflowProjectionSnapshotSchema.safeParse(snapshot());
    expect(parsed.success).toBe(true);
    const bad = snapshot();
    bad.phases[0]!.phase = "streaming" as never;
    expect(WorkflowProjectionSnapshotSchema.safeParse(bad).success).toBe(false);

    const baseEnvelope = {
      protocolVersion: PROTOCOL_VERSION,
      runId: "run-1",
      sequence: 1,
      timestamp: "2026-12-20T00:00:00.000Z",
    };
    expect(
      validateBridgeEvent({
        ...baseEnvelope,
        type: "workflow_projection",
        payload: snapshot(),
      }).ok,
    ).toBe(true);
    expect(
      validateBridgeEvent({
        ...baseEnvelope,
        type: "workflow_report",
        payload: {
          reportType: "phase",
          source: "reported",
          toolCallId: "t1",
          phase: "design_review",
          phaseStatus: "active",
          summary: "Reviewing design",
        },
      }).ok,
    ).toBe(true);
    expect(
      validateBridgeEvent({
        ...baseEnvelope,
        type: "workflow_report",
        payload: {
          reportType: "phase",
          source: "reported",
          toolCallId: "t1",
          phase: "design_review",
          phaseStatus: "active",
          summary: "bad path",
          artifactPath: "../escape.md",
        },
      }).ok,
    ).toBe(false);

    const artifact = {
      path: "docs/superpowers/plans/p.md",
      kind: "plan",
      revision: "a".repeat(64),
      sha256: "a".repeat(64),
      bytes: 12,
      truncated: false,
      binary: false,
      source: "observed",
      content: "# plan",
      contentChars: 6,
      contentLimit: 24_000,
      observedAt: "2026-12-20T00:00:00.000Z",
    };
    expect(WorkflowArtifactSnapshotSchema.safeParse(artifact).success).toBe(true);
    expect(
      WorkflowArtifactSnapshotSchema.safeParse({ ...artifact, path: "../bad" }).success,
    ).toBe(false);
    expect(
      WorkflowArtifactSnapshotSchema.safeParse({
        ...artifact,
        content: "x".repeat(ARTIFACT_LIMITS.maxDisplayChars + 1),
      }).success,
    ).toBe(false);
    expect(
      WorkflowReportPayloadSchema.safeParse({
        reportType: "verification",
        source: "reported",
        toolCallId: "t2",
        command: "node --test",
        suite: null,
        outcome: "passed",
        evidence: "ok",
        independentlyVerified: false,
      }).success,
    ).toBe(true);
    expect(
      WorkflowReportPayloadSchema.safeParse({
        reportType: "tasks",
        source: "reported",
        toolCallId: "t3",
        tasks: [
          {
            id: "task-1",
            title: "Create design tokens",
            status: "in_progress",
            evidence: "writing tokens.css",
            artifactPath: "apps/web/src/styles/tokens.css",
          },
          {
            id: "task-2",
            title: "Add unit tests",
            status: "pending",
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      WorkflowReportPayloadSchema.safeParse({
        reportType: "tasks",
        source: "reported",
        toolCallId: "t3",
        tasks: [
          {
            id: "task-1",
            title: "Bad path",
            status: "pending",
            artifactPath: "../escape.css",
          },
        ],
      }).success,
    ).toBe(false);
  });

  it("preserves unknown/inferred evidence through serialization and keeps run_state cost optional", () => {
    const value = snapshot();
    value.currentPhase = "design_review";
    value.currentPhaseSource = "inferred";
    value.phases[1]!.status = "active";
    value.phases[1]!.source = "inferred";
    value.phases[1]!.summary = "Design artifact observed";
    const roundTrip = JSON.parse(JSON.stringify(value)) as WorkflowProjectionSnapshot;
    expect(roundTrip.phases[1]).toMatchObject({ source: "inferred", status: "active" });
    expect(roundTrip.phases[0]!.source).toBe("unknown");
    expect(
      validateBridgeEvent({
        protocolVersion: PROTOCOL_VERSION,
        runId: "run-1",
        sequence: 1,
        timestamp: "2026-12-20T00:00:00.000Z",
        type: "run_state",
        payload: {
          status: "ready",
          agentActive: false,
          sessionId: null,
          sessionFile: null,
          model: null,
          cwd: "/tmp",
          queue: { steering: [], followUp: [] },
          pendingDialogIds: [],
          lastError: null,
          costUsd: 0.0123,
        },
      }).ok,
    ).toBe(true);
  });

  it("leaves browser command contracts unchanged", () => {
    expect(
      validateBrowserCommand({
        protocolVersion: PROTOCOL_VERSION,
        commandId: "c1",
        type: "dialog_response",
        requestId: "d1",
        response: { value: "Approve" },
      }).ok,
    ).toBe(true);
  });
});
