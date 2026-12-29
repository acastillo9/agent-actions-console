import { describe, expect, it } from "vitest";
import {
  ARTIFACT_LIMITS,
  PROTOCOL_VERSION,
  WorkflowProjectionSnapshotSchema,
  evaluateFactoryCompletion,
  type BridgeEvent,
  type WorkflowArtifactSnapshot,
  type WorkflowCapabilities,
  type WorkflowReportPayload,
} from "@agent-actions-console/protocol";
import { WorkflowEvidenceLog } from "../../src/superpowers/evidence-log.js";
import { buildWorkflowProjection } from "../../src/superpowers/projector.js";

function caps(overrides: Partial<WorkflowCapabilities> = {}): Partial<WorkflowCapabilities> {
  return {
    detachedCi: true,
    finishPublishEnabled: true,
    executionMode: "subagent",
    companionConfigured: true,
    subagentAvailable: false,
    taskToolAvailable: false,
    ...overrides,
  };
}

function makeEvent<T extends BridgeEvent["type"]>(
  sequence: number,
  type: T,
  payload: Extract<BridgeEvent, { type: T }>["payload"],
): BridgeEvent {
  const secs = String(sequence % 60).padStart(2, "0");
  const mins = String(Math.floor(sequence / 60) % 60).padStart(2, "0");
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId: "run-evidence-test",
    sequence,
    timestamp: `2026-12-29T14:${mins}:${secs}.000Z`,
    type,
    payload,
  } as BridgeEvent;
}

function makeReport(sequence: number, payload: WorkflowReportPayload): BridgeEvent {
  return makeEvent(sequence, "workflow_report", payload);
}

function makeArtifact(
  sequence: number,
  path: string,
  kind: WorkflowArtifactSnapshot["kind"],
  content: string | null,
  extra: Partial<WorkflowArtifactSnapshot> = {},
): BridgeEvent {
  return makeEvent(sequence, "workflow_artifact", {
    path,
    kind,
    revision: `rev-${sequence}`,
    sha256: "a".repeat(64),
    bytes: content?.length ?? 4_000_000,
    truncated: content === null,
    binary: false,
    source: "observed",
    content,
    contentChars: content?.length ?? 0,
    contentLimit: 24_000,
    observedAt: `2026-12-29T14:${String(Math.floor(sequence / 60) % 60).padStart(2, "0")}:${String(sequence % 60).padStart(2, "0")}.000Z`,
    ...extra,
  });
}

describe("WorkflowEvidenceLog", () => {
  it("produces identical workflow projections and factory evaluations despite high-volume tool_update and assistant_delta traffic", () => {
    const log = new WorkflowEvidenceLog();
    const fullHistory: BridgeEvent[] = [];
    let seq = 1;
    const push = (event: BridgeEvent): void => {
      fullHistory.push(event);
      log.record(event);
    };

    push(makeEvent(seq++, "command_ack", { commandId: "bootstrap:start:r1", commandType: "start" }));
    push(makeEvent(seq++, "command_ack", { commandId: "bootstrap:prompt:r1", commandType: "prompt" }));
    push(
      makeReport(seq++, {
        reportType: "phase",
        source: "reported",
        toolCallId: "tc-brainstorm",
        phase: "brainstorming",
        phaseStatus: "active",
        summary: "Clarifying requirements",
      }),
    );
    push(makeArtifact(seq++, "docs/superpowers/specs/design.md", "spec", "# Design\n"));
    push(
      makeReport(seq++, {
        reportType: "approval",
        source: "reported",
        toolCallId: "tc-design",
        approvalId: "approval:tc-design",
        approvalKind: "design",
        summary: "Approve design",
        choices: [
          { label: "Approve design", approved: true },
          { label: "Revise", approved: false },
        ],
        expectedDialog: "select",
        outcome: null,
        selectedChoice: null,
        approved: null,
      }),
    );
    push(
      makeEvent(seq++, "extension_ui_request", {
        requestId: "dlg-design",
        method: "select",
        title: "Design approval",
        options: ["Approve design", "Revise"],
      }),
    );
    push(makeEvent(seq++, "dialog_resolved", { requestId: "dlg-design", resolution: "answered" }));
    push(
      makeReport(seq++, {
        reportType: "approval",
        source: "reported",
        toolCallId: "tc-design",
        approvalId: "approval:tc-design",
        approvalKind: "design",
        summary: "Approve design",
        choices: [
          { label: "Approve design", approved: true },
          { label: "Revise", approved: false },
        ],
        expectedDialog: "select",
        outcome: "approved",
        selectedChoice: "Approve design",
        approved: true,
      }),
    );
    push(
      makeReport(seq++, {
        reportType: "phase",
        source: "reported",
        toolCallId: "tc-plan-phase",
        phase: "planning",
        phaseStatus: "completed",
        summary: "Plan written",
      }),
    );
    push(
      makeArtifact(
        seq++,
        "docs/superpowers/plans/plan.md",
        "plan",
        "# Plan\n## Task 1\n- [ ] Implement change\n",
      ),
    );
    push(
      makeReport(seq++, {
        reportType: "approval",
        source: "reported",
        toolCallId: "tc-plan",
        approvalId: "approval:tc-plan",
        approvalKind: "plan",
        summary: "Approve plan",
        choices: [{ label: "Approve plan", approved: true }],
        expectedDialog: "select",
        outcome: null,
        selectedChoice: null,
        approved: null,
      }),
    );
    push(
      makeEvent(seq++, "extension_ui_request", {
        requestId: "dlg-plan",
        method: "select",
        title: "Plan approval",
        options: ["Approve plan"],
      }),
    );
    push(makeEvent(seq++, "dialog_resolved", { requestId: "dlg-plan", resolution: "answered" }));
    push(
      makeReport(seq++, {
        reportType: "approval",
        source: "reported",
        toolCallId: "tc-plan",
        approvalId: "approval:tc-plan",
        approvalKind: "plan",
        summary: "Approve plan",
        choices: [{ label: "Approve plan", approved: true }],
        expectedDialog: "select",
        outcome: "approved",
        selectedChoice: "Approve plan",
        approved: true,
      }),
    );

    // Flood with >2,500 high-volume events (mirroring subagent tool_update + thinking deltas).
    push(makeEvent(seq++, "tool_start", { toolCallId: "tc-sub-1", toolName: "subagent", args: {} }));
    const bigChunk = "x".repeat(10_000);
    for (let i = 0; i < 1_500; i += 1) {
      push(
        makeEvent(seq++, "tool_update", {
          toolCallId: "tc-sub-1",
          toolName: "subagent",
          partialResult: bigChunk,
        }),
      );
      push(
        makeEvent(seq++, "assistant_delta", {
          messageId: "m1",
          contentIndex: 0,
          delta: "token ",
          kind: "thinking",
        }),
      );
      if (i % 100 === 0) {
        push(
          makeEvent(seq++, "extension_ui_request", {
            requestId: `status-${i}`,
            method: "setStatus",
            statusKey: "subagent",
            statusText: `running ${i}`,
          }),
        );
      }
    }

    // Multiple diff updates and todo_write updates only keep the latest snapshot.
    push(
      makeArtifact(seq++, ".agent-actions-console/git-diff.patch", "diff", "diff --git a/a b/a", {
        synthetic: true,
        gitRef: { branch: "feature/test", commit: "1111111111111111111111111111111111111111" },
      }),
    );
    push(
      makeReport(seq++, {
        reportType: "tasks",
        source: "reported",
        toolCallId: "tc-todo-1",
        tasks: [{ id: "1", title: "Implement change", status: "in_progress" }],
      }),
    );
    push(
      makeReport(seq++, {
        reportType: "tasks",
        source: "reported",
        toolCallId: "tc-todo-2",
        tasks: [{ id: "1", title: "Implement change", status: "completed" }],
      }),
    );
    push(
      makeArtifact(seq++, ".agent-actions-console/git-diff.patch", "diff", "diff --git a/b b/b", {
        synthetic: true,
        gitRef: { branch: "feature/test", commit: "2222222222222222222222222222222222222222" },
      }),
    );
    push(
      makeReport(seq++, {
        reportType: "phase",
        source: "reported",
        toolCallId: "tc-exec-done",
        phase: "execution",
        phaseStatus: "completed",
        summary: "Execution done",
      }),
    );
    push(
      makeReport(seq++, {
        reportType: "phase",
        source: "reported",
        toolCallId: "tc-review-done",
        phase: "review",
        phaseStatus: "completed",
        summary: "Review done",
      }),
    );
    push(
      makeReport(seq++, {
        reportType: "verification",
        source: "observed",
        toolCallId: "tc-test",
        command: "pnpm test",
        suite: null,
        outcome: "passed",
        evidence: "isError=false",
        independentlyVerified: true,
      }),
    );
    push(
      makeReport(seq++, {
        reportType: "approval",
        source: "reported",
        toolCallId: "tc-finish",
        approvalId: "approval:tc-finish",
        approvalKind: "finish",
        summary: "Approve finish",
        choices: [
          { label: "Push branch and create pull request", approved: true },
          { label: "Keep branch (no push)", approved: false },
        ],
        expectedDialog: "select",
        outcome: null,
        selectedChoice: null,
        approved: null,
      }),
    );
    push(
      makeEvent(seq++, "extension_ui_request", {
        requestId: "dlg-finish",
        method: "select",
        title: "Finish approval",
        options: ["Push branch and create pull request", "Keep branch (no push)"],
      }),
    );
    push(makeEvent(seq++, "dialog_resolved", { requestId: "dlg-finish", resolution: "answered" }));
    push(
      makeReport(seq++, {
        reportType: "approval",
        source: "reported",
        toolCallId: "tc-finish",
        approvalId: "approval:tc-finish",
        approvalKind: "finish",
        summary: "Approve finish",
        choices: [
          { label: "Push branch and create pull request", approved: true },
          { label: "Keep branch (no push)", approved: false },
        ],
        expectedDialog: "select",
        outcome: "answered",
        selectedChoice: "Keep branch (no push)",
        approved: false,
      }),
    );
    push(
      makeReport(seq++, {
        reportType: "phase",
        source: "reported",
        toolCallId: "tc-complete",
        phase: "complete",
        phaseStatus: "completed",
        summary: "All done",
      }),
    );

    const retained = log.allEvents();
    // Retained set stays tiny compared to the 3,000+ event full history.
    expect(retained.length).toBeLessThan(30);

    const fromRetained = buildWorkflowProjection(retained, caps());
    const fromFull = buildWorkflowProjection(fullHistory, caps());
    expect(fromRetained).toEqual(fromFull);

    for (const phase of [
      "brainstorming",
      "design_review",
      "planning",
      "plan_review",
      "execution",
      "review",
      "finishing",
      "complete",
    ] as const) {
      expect(fromRetained.phases.find((entry) => entry.phase === phase)?.status).not.toBe(
        "unknown",
      );
    }

    const policyFromRetained = evaluateFactoryCompletion(retained, { startMode: "automatic" });
    const policyFromFull = evaluateFactoryCompletion(fullHistory, { startMode: "automatic" });
    expect(policyFromRetained).toEqual(policyFromFull);
    expect(policyFromRetained.allowed).toBe(true);
    expect(policyFromRetained.finishOption).toBe("keep_branch");
  });

  it("compacts bounded buckets without dropping early distinct phases, conflicts, or correlated approvals", () => {
    const log = new WorkflowEvidenceLog({
      maxPhaseReports: 16,
      maxApprovalDialogEvents: 20,
      maxVerificationReports: 16,
      maxArtifactPaths: ARTIFACT_LIMITS.maxArtifacts,
    });
    let seq = 1;

    log.record(
      makeReport(seq++, {
        reportType: "phase",
        source: "reported",
        toolCallId: "p-brainstorm",
        phase: "brainstorming",
        phaseStatus: "completed",
        summary: "Brainstorming complete",
      }),
    );
    log.record(
      makeReport(seq++, {
        reportType: "phase",
        source: "reported",
        toolCallId: "p-design",
        phase: "design_review",
        phaseStatus: "completed",
        summary: "Design approved",
      }),
    );
    // Spam 40 execution phase updates to force compaction.
    for (let i = 0; i < 40; i += 1) {
      log.record(
        makeReport(seq++, {
          reportType: "phase",
          source: "reported",
          toolCallId: `p-exec-${i}`,
          phase: "execution",
          phaseStatus: i === 20 ? "completed" : "active",
          summary: `Execution step ${i}`,
        }),
      );
    }

    // Record design approval early, then flood with standalone dialogs.
    log.record(
      makeReport(seq++, {
        reportType: "approval",
        source: "reported",
        toolCallId: "a-design",
        approvalId: "approval:a-design",
        approvalKind: "design",
        summary: "Approve design",
        choices: [{ label: "Approve", approved: true }],
        expectedDialog: "select",
        outcome: null,
        selectedChoice: null,
        approved: null,
      }),
    );
    log.record(
      makeEvent(seq++, "extension_ui_request", {
        requestId: "dlg-a-design",
        method: "select",
        title: "Design approval",
        options: ["Approve"],
      }),
    );
    log.record(makeEvent(seq++, "dialog_resolved", { requestId: "dlg-a-design", resolution: "answered" }));
    log.record(
      makeReport(seq++, {
        reportType: "approval",
        source: "reported",
        toolCallId: "a-design",
        approvalId: "approval:a-design",
        approvalKind: "design",
        summary: "Approve design",
        choices: [{ label: "Approve", approved: true }],
        expectedDialog: "select",
        outcome: "approved",
        selectedChoice: "Approve",
        approved: true,
      }),
    );
    for (let i = 0; i < 30; i += 1) {
      log.record(
        makeEvent(seq++, "extension_ui_request", {
          requestId: `standalone-${i}`,
          method: "select",
          title: `Question ${i}`,
          options: ["A", "B"],
        }),
      );
      log.record(
        makeEvent(seq++, "dialog_resolved", {
          requestId: `standalone-${i}`,
          resolution: "answered",
        }),
      );
    }

    // Record a spec artifact that later becomes oversized (content=null).
    log.record(makeArtifact(seq++, "docs/superpowers/specs/d.md", "spec", "# Spec"));
    log.record(makeArtifact(seq++, "docs/superpowers/specs/d.md", "spec", null, { limitReason: "oversized" }));

    const projection = buildWorkflowProjection(log.allEvents(), caps());
    expect(projection.phases.find((p) => p.phase === "brainstorming")).toMatchObject({
      status: "completed",
      source: "reported",
    });
    expect(projection.phases.find((p) => p.phase === "design_review")).toMatchObject({
      status: "completed",
      source: "reported",
    });
    // Completed -> active conflict on execution survived compaction.
    expect(projection.conflicts.some((c) => c.summary.includes("Conflicting phase reports for execution"))).toBe(
      true,
    );
    // Design approval survived standalone dialog flood with intact dialog correlation.
    expect(projection.approvals.find((a) => a.kind === "design")).toMatchObject({
      status: "approved",
      approved: true,
      dialogRequestId: "dlg-a-design",
    });
  });

  it("caps projected artifacts to ARTIFACT_LIMITS.maxArtifacts while keeping core artifacts schema-valid", () => {
    const events: BridgeEvent[] = [];
    let seq = 1;
    events.push(makeArtifact(seq++, "docs/superpowers/specs/design.md", "spec", "# Spec"));
    events.push(makeArtifact(seq++, "docs/superpowers/plans/plan.md", "plan", "# Plan"));
    events.push(makeArtifact(seq++, ".superpowers/sdd/p/progress.md", "ledger", "# Ledger"));
    events.push(
      makeArtifact(seq++, ".agent-actions-console/git-diff.patch", "diff", "diff --git a/x b/x", {
        synthetic: true,
        gitRef: { branch: "feat", commit: "a".repeat(40) },
      }),
    );
    for (let i = 1; i <= 40; i += 1) {
      events.push(
        makeArtifact(
          seq++,
          `.superpowers/sdd/p/task-${String(i).padStart(2, "0")}-report.md`,
          "other",
          `report ${i}`,
        ),
      );
    }

    const projection = buildWorkflowProjection(events, caps());
    expect(WorkflowProjectionSnapshotSchema.safeParse(projection).success).toBe(true);
    expect(projection.artifacts).toHaveLength(ARTIFACT_LIMITS.maxArtifacts);
    const paths = projection.artifacts.map((artifact) => artifact.path);
    expect(paths).toContain("docs/superpowers/specs/design.md");
    expect(paths).toContain("docs/superpowers/plans/plan.md");
    expect(paths).toContain(".superpowers/sdd/p/progress.md");
    expect(paths).toContain(".agent-actions-console/git-diff.patch");
    expect(projection.artifactLimit).toEqual({
      discovered: 44,
      omitted: 44 - ARTIFACT_LIMITS.maxArtifacts,
      limit: ARTIFACT_LIMITS.maxArtifacts,
    });
  });
});
