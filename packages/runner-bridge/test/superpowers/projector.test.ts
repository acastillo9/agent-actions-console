import { describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  WorkflowProjectionSnapshotSchema,
  deriveFactoryPolicyEvidenceFromProjection,
  type ApprovalReportRecord,
  type BridgeEvent,
  type WorkflowArtifactSnapshot,
  type WorkflowCapabilities,
  type WorkflowReportPayload,
} from "@agent-actions-console/protocol";
import {
  detectObservedVerification,
  parseCompanionToolEnd,
  parseCompanionToolStart,
} from "../../src/superpowers/companion.js";
import {
  buildWorkflowProjection,
  defaultWorkflowCapabilities,
  inferFinishOptionId,
  WORKFLOW_EPOCH,
} from "../../src/superpowers/projector.js";

let seq = 0;
let clock = 1_700_000_000_000;

function withBase<T extends Record<string, unknown>>(event: T): T & {
  protocolVersion: typeof PROTOCOL_VERSION;
  runId: string;
  sequence: number;
  timestamp: string;
} {
  seq += 1;
  clock += 1_000;
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId: "run-1",
    sequence: seq,
    timestamp: new Date(clock).toISOString(),
    ...event,
  } as T & {
    protocolVersion: typeof PROTOCOL_VERSION;
    runId: string;
    sequence: number;
    timestamp: string;
  };
}

function report(payload: WorkflowReportPayload): BridgeEvent {
  return withBase({ type: "workflow_report", payload }) as BridgeEvent;
}

function artifact(snapshot: Partial<WorkflowArtifactSnapshot> & { path: string }): BridgeEvent {
  return withBase({
    type: "workflow_artifact",
    payload: {
      kind: "other",
      revision: "a".repeat(64),
      sha256: "a".repeat(64),
      bytes: 10,
      truncated: false,
      binary: false,
      source: "observed",
      content: "content",
      contentChars: 7,
      contentLimit: 24_000,
      observedAt: new Date(clock).toISOString(),
      ...snapshot,
    },
  }) as BridgeEvent;
}

function dialogRequest(requestId: string, method: string): BridgeEvent {
  return withBase({
    type: "extension_ui_request",
    payload: {
      requestId,
      method,
      title: "Approval",
      ...(method === "select" ? { options: ["Approve", "Request changes"] } : {}),
      ...(method === "confirm" ? { message: "Proceed?" } : {}),
    },
  }) as BridgeEvent;
}

function dialogResolved(requestId: string, resolution: "answered" | "cancelled" | "expired"): BridgeEvent {
  return withBase({
    type: "dialog_resolved",
    payload: { requestId, resolution },
  }) as BridgeEvent;
}

function caps(overrides: Partial<WorkflowCapabilities> = {}): WorkflowCapabilities {
  return defaultWorkflowCapabilities(overrides);
}

function phaseOf(projection: ReturnType<typeof buildWorkflowProjection>, phase: string) {
  return projection.phases.find((entry) => entry.phase === phase);
}

describe("workflow projector", () => {
  it("starts with every phase unknown and keeps phases separate from run states", () => {
    const projection = buildWorkflowProjection([], caps());
    expect(projection.currentPhase).toBe("unknown");
    expect(projection.currentPhaseSource).toBe("unknown");
    expect(projection.phases.every((entry) => entry.source === "unknown")).toBe(true);
    expect(projection.phases.every((entry) => entry.status === "unknown")).toBe(true);
    expect(projection.updatedAt).toBe(WORKFLOW_EPOCH);
    expect(WorkflowProjectionSnapshotSchema.safeParse(projection).success).toBe(true);
    expect(projection.execution.selectedMode).toBe("inline");
    expect(projection.execution.subagentAvailable).toBe(false);
  });

  it("records explicit reported phases with source, artifact path, tool id, and event sequence", () => {
    const first = report({
      reportType: "phase",
      source: "reported",
      toolCallId: "tool-1",
      phase: "brainstorming",
      phaseStatus: "active",
      summary: "Clarifying requirements",
    });
    const second = report({
      reportType: "phase",
      source: "reported",
      toolCallId: "tool-2",
      phase: "design_review",
      phaseStatus: "active",
      summary: "Design ready",
      artifactPath: "docs/superpowers/specs/d.md",
    });
    const projection = buildWorkflowProjection([first, second], caps());
    expect(phaseOf(projection, "brainstorming")).toMatchObject({
      status: "active",
      source: "reported",
      summary: "Clarifying requirements",
      sourceToolCallId: "tool-1",
      sourceEventSequence: first.sequence,
    });
    expect(phaseOf(projection, "design_review")).toMatchObject({
      status: "active",
      source: "reported",
      artifactPath: "docs/superpowers/specs/d.md",
      sourceToolCallId: "tool-2",
    });
    expect(projection.currentPhase).toBe("design_review");
    expect(projection.currentPhaseSource).toBe("reported");
  });

  it("never treats plan/spec artifact creation or checkboxes as approval", () => {
    const spec = artifact({
      path: "docs/superpowers/specs/d.md",
      kind: "spec",
      content: "# Design\n",
      bytes: 9,
    });
    const plan = artifact({
      path: "docs/superpowers/plans/p.md",
      kind: "plan",
      content: "### Task 1\n- [x] Done\n- [ ] Pending\n- [q] malformed\n",
      bytes: 48,
    });
    const projection = buildWorkflowProjection([spec, plan], caps());
    expect(projection.approvals).toEqual([]);
    expect(projection.finish.approved).toBeNull();
    expect(projection.tasks).toHaveLength(2);
    expect(projection.tasks[0]).toMatchObject({
      taskNumber: 1,
      title: "Done",
      status: "completed",
      source: "inferred",
      artifactPath: "docs/superpowers/plans/p.md",
    });
    expect(projection.tasks[1]).toMatchObject({ title: "Pending", status: "pending", source: "inferred" });
    expect(phaseOf(projection, "design_review")).toMatchObject({
      status: "active",
      source: "inferred",
    });
    expect(phaseOf(projection, "plan_review")).toMatchObject({
      status: "active",
      source: "inferred",
    });
    // Report still absent: no phase claimed completed/approved.
    expect(projection.phases.some((entry) => entry.status === "completed")).toBe(false);
    expect(projection.notes.some((note) => note.includes("malformed checkbox"))).toBe(true);
  });

  it("is deterministic on rebuild and records conflicting reports without rewriting history", () => {
    seq = 0;
    clock = 1_700_000_000_000;
    const events = [
      report({
        reportType: "phase",
        source: "reported",
        toolCallId: "t1",
        phase: "design_review",
        phaseStatus: "completed",
        summary: "Done",
      }),
      report({
        reportType: "phase",
        source: "reported",
        toolCallId: "t2",
        phase: "design_review",
        phaseStatus: "active",
        summary: "Actually not done",
      }),
    ];
    const first = buildWorkflowProjection(events, caps());
    const second = buildWorkflowProjection([...events], caps());
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(phaseOf(first, "design_review")).toMatchObject({
      status: "active",
      summary: "Actually not done",
      source: "reported",
    });
    expect(first.conflicts).toHaveLength(1);
    expect(first.conflicts[0]?.summary).toContain("Conflicting phase reports");
    expect(first.conflicts[0]?.sourceSequences).toEqual([events[0]!.sequence, events[1]!.sequence]);
  });

  it("keeps unknown/inferred evidence through JSON serialization", () => {
    const events = [
      artifact({
        path: "docs/superpowers/specs/d.md",
        kind: "spec",
        content: "# Design",
      }),
    ];
    const projection = buildWorkflowProjection(events, caps());
    const roundTrip = JSON.parse(JSON.stringify(projection)) as typeof projection;
    expect(roundTrip.phases.find((entry) => entry.phase === "design_review")?.source).toBe("inferred");
    expect(roundTrip.phases.find((entry) => entry.phase === "planning")?.source).toBe("unknown");
    expect(WorkflowProjectionSnapshotSchema.safeParse(roundTrip).success).toBe(true);
  });

  it("requires an observed answered dialog and explicit report approval for every dialog method", () => {
    for (const method of ["select", "confirm", "input", "editor"] as const) {
      seq = 0;
      clock = 1_700_000_000_000;
      const choices = [{ label: "Approve", approved: true }];
      const pending: ApprovalReportRecord = {
        reportType: "approval",
        source: "reported",
        toolCallId: `tool-${method}`,
        approvalId: `approval:tool-${method}`,
        approvalKind: "design",
        summary: "Approve design",
        choices,
        expectedDialog: method,
        outcome: null,
        selectedChoice: null,
        approved: null,
      };
      const events = [
        report(pending),
        dialogRequest(`req-${method}`, method),
        dialogResolved(`req-${method}`, "answered"),
        report({
          ...pending,
          outcome: "approved",
          selectedChoice: "Approve",
          approved: true,
        }),
      ];
      const projection = buildWorkflowProjection(events, caps());
      const approval = projection.approvals[0];
      expect(approval).toMatchObject({
        id: `approval:tool-${method}`,
        status: "approved",
        approved: true,
        selectedChoice: "Approve",
        dialogRequestId: `req-${method}`,
        source: "reported",
      });
      expect(phaseOf(projection, "design_review")?.status).toBe("completed");
    }
  });

  it("treats cancellation and timeout as non-approval even if a late report claims approved", () => {
    for (const resolution of ["cancelled", "expired"] as const) {
      seq = 0;
      clock = 1_700_000_000_000;
      const base: ApprovalReportRecord = {
        reportType: "approval",
        source: "reported",
        toolCallId: `tool-${resolution}`,
        approvalId: `approval:tool-${resolution}`,
        approvalKind: "plan",
        summary: "Approve plan",
        choices: [{ label: "Approve", approved: true }],
        expectedDialog: "select",
        outcome: null,
        selectedChoice: null,
        approved: null,
      };
      const events = [
        report(base),
        dialogRequest(`req-${resolution}`, "select"),
        dialogResolved(`req-${resolution}`, resolution),
        report({
          ...base,
          outcome: "approved",
          selectedChoice: "Approve",
          approved: true,
        }),
      ];
      const projection = buildWorkflowProjection(events, caps());
      expect(projection.approvals[0]).toMatchObject({
        status: resolution,
        approved: false,
        selectedChoice: null,
      });
      expect(projection.conflicts.some((conflict) => conflict.summary.includes("after"))).toBe(true);
    }
  });

  it("does not approve a report lacking an observed answered dialog (no auto-approval)", () => {
    const base: ApprovalReportRecord = {
      reportType: "approval",
      source: "reported",
      toolCallId: "tool-1",
      approvalId: "approval:tool-1",
      approvalKind: "security_sensitive",
      summary: "Allow publish",
      choices: [{ label: "Approve", approved: true }],
      expectedDialog: "confirm",
      outcome: "approved",
      selectedChoice: "Approve",
      approved: true,
    };
    const projection = buildWorkflowProjection([report(base)], caps());
    expect(projection.approvals[0]).toMatchObject({ status: "unknown", approved: false });
    expect(
      projection.conflicts.some((conflict) => conflict.summary.includes("without an observed answered dialog")),
    ).toBe(true);
  });

  it("keeps reported vs observed verification separate and failed tests never become green from unrelated success", () => {
    const events = [
      report({
        reportType: "verification",
        source: "reported",
        toolCallId: "t-report",
        command: "node --test",
        suite: "unit",
        outcome: "passed",
        evidence: "agent says passed",
        independentlyVerified: false,
      }),
      report({
        reportType: "verification",
        source: "observed",
        toolCallId: "t-obs-1",
        command: "pnpm test",
        suite: null,
        outcome: "failed",
        evidence: "Pi bash isError=true",
        independentlyVerified: true,
      }),
      report({
        reportType: "verification",
        source: "observed",
        toolCallId: "t-obs-2",
        command: "git status",
        suite: null,
        outcome: "passed",
        evidence: "unrelated success",
        independentlyVerified: true,
      }),
    ];
    const projection = buildWorkflowProjection(events, caps());
    const reported = projection.verifications.find((record) => record.source === "reported");
    const observedFailed = projection.verifications.find((record) => record.command === "pnpm test");
    expect(reported).toMatchObject({ outcome: "passed", independentlyVerified: false });
    expect(observedFailed).toMatchObject({ outcome: "failed", source: "observed", independentlyVerified: true });

    // Same command contradictory sources retained with a conflict, not hidden.
    const conflictProjection = buildWorkflowProjection(
      [
        report({
          reportType: "verification",
          source: "reported",
          toolCallId: "r1",
          command: "node --test",
          suite: null,
          outcome: "passed",
          evidence: "agent summary",
          independentlyVerified: false,
        }),
        report({
          reportType: "verification",
          source: "observed",
          toolCallId: "o1",
          command: "node --test",
          suite: null,
          outcome: "failed",
          evidence: "tool result failed",
          independentlyVerified: true,
        }),
      ],
      caps(),
    );
    expect(conflictProjection.verifications.map((record) => record.outcome).sort()).toEqual([
      "failed",
      "passed",
    ]);
    expect(conflictProjection.conflicts.some((conflict) => conflict.summary.includes("disagree"))).toBe(true);
  });

  it("observes a database-configured test retry without recording the connection string", () => {
    const command = "TEST_DATABASE_URL='postgres://localhost/test' pnpm test -- tests/ops";
    expect(detectObservedVerification("bash", { command })).toEqual({ command: "pnpm test -- tests/ops" });
    expect(detectObservedVerification("bash", { command: "TEST_SHARD=2 pnpm test" })).toBeNull();
    expect(detectObservedVerification("bash", { command: `${command} || true` })).toBeNull();
    expect(detectObservedVerification("bash", { command: `echo ${command}` })).toBeNull();
    expect(detectObservedVerification("read", { command })).toBeNull();
  });

  it("preserves execution order across sources within one millisecond and retains unresolved failures", () => {
    const check = {
      reportType: "verification",
      command: "pnpm test",
      suite: null,
      source: "observed",
      outcome: "failed",
      toolCallId: "obs",
      evidence: "test result",
      independentlyVerified: true,
    } as const;
    const passed = report({
      ...check, toolCallId: "reported", source: "reported", independentlyVerified: false, outcome: "passed",
    });
    const failed = { ...report(check), timestamp: passed.timestamp };
    const unknown = report({ ...check, toolCallId: "unknown", outcome: "unknown" });
    for (const history of [[passed, failed], [passed, failed, unknown]]) {
      const snapshot = buildWorkflowProjection(history, caps());
      expect(deriveFactoryPolicyEvidenceFromProjection(snapshot).verification).toEqual({
        state: "failed", unresolvedFailures: ["pnpm test"],
      });
    }
  });

  it("projects ledger completions, rulings, parked, and deferred findings as inferred evidence", () => {
    const ledger = artifact({
      path: ".superpowers/sdd/demo/progress.md",
      kind: "ledger",
      content: [
        "# SDD ledger — plan: docs/superpowers/plans/p.md",
        "Task 1: complete (commits a..b, tests: node --test p.test.mjs → exit 0 — 1 passed)",
        "Task 1: Ruling: changed API — spec allows",
        "Task 1: parked — Minor naming nit — Ruling: keep name",
        "Final: minor (deferred): Add examples",
        "Task 2: malformed row",
      ].join("\n"),
    });
    const projection = buildWorkflowProjection([ledger], caps());
    expect(projection.tasks[0]).toMatchObject({
      taskNumber: 1,
      status: "completed",
      source: "inferred",
    });
    expect(projection.findings.map((finding) => finding.status)).toEqual([
      "ruled",
      "parked",
      "deferred",
    ]);
    expect(projection.finish.parked).toEqual(["Minor naming nit — Ruling: keep name"]);
    expect(projection.finish.deferred).toEqual(["Add examples"]);
    expect(projection.verifications[0]).toMatchObject({
      source: "inferred",
      outcome: "passed",
      independentlyVerified: false,
    });
    expect(projection.notes.some((note) => note.includes("malformed ledger"))).toBe(true);
    expect(phaseOf(projection, "execution")).toMatchObject({ status: "active", source: "inferred" });
  });

  it("reports missing subagent/task capabilities honestly and falls back to inline", () => {
    const requested = buildWorkflowProjection([], caps({ executionMode: "subagent", companionConfigured: true }));
    expect(requested.execution).toMatchObject({
      selectedMode: "inline",
      subagentAvailable: false,
      taskToolAvailable: false,
    });
    expect(requested.execution.notes.some((note) => note.includes("Requested subagent"))).toBe(true);
    expect(requested.execution.notes.some((note) => note.includes("No task/todo tool"))).toBe(true);

    const observed = buildWorkflowProjection(
      [
        withBase({
          type: "tool_start",
          payload: { toolCallId: "t1", toolName: "subagent", args: "{}" },
        }) as BridgeEvent,
        withBase({
          type: "tool_start",
          payload: { toolCallId: "t2", toolName: "todo_write", args: "{}" },
        }) as BridgeEvent,
      ],
      caps({ executionMode: "subagent" }),
    );
    expect(observed.execution).toMatchObject({
      selectedMode: "subagent",
      subagentAvailable: true,
      taskToolAvailable: true,
    });
    expect(observed.capabilities.subagentAvailable).toBe(true);
    expect(observed.capabilities.taskToolAvailable).toBe(true);
  });

  it("projects in-memory todo_write task reports cleanly without plan files and updates on newer calls", () => {
    const events: BridgeEvent[] = [
      report({
        reportType: "tasks",
        source: "reported",
        toolCallId: "todo-1",
        tasks: [
          { id: "t1", title: "Create tokens.css", status: "in_progress" },
          { id: "t2", title: "Add ThemeToggle", status: "pending" },
        ],
      }),
      report({
        reportType: "tasks",
        source: "reported",
        toolCallId: "todo-2",
        tasks: [
          {
            id: "t1",
            title: "Create tokens.css",
            status: "completed",
            evidence: "light + dark tokens added",
            artifactPath: "apps/web/src/styles/tokens.css",
          },
          { id: "t2", title: "Add ThemeToggle", status: "in_progress" },
        ],
      }),
    ];
    const projection = buildWorkflowProjection(events, caps({ companionConfigured: true }));
    expect(projection.execution.taskToolAvailable).toBe(true);
    expect(projection.capabilities.taskToolAvailable).toBe(true);
    expect(projection.execution.notes.some((note) => note.includes("No task/todo tool"))).toBe(false);
    expect(projection.tasks).toEqual([
      {
        id: "todo:t1",
        taskNumber: 1,
        title: "Create tokens.css",
        status: "completed",
        source: "reported",
        checked: true,
        artifactPath: "apps/web/src/styles/tokens.css",
        evidence: "light + dark tokens added",
      },
      {
        id: "todo:t2",
        taskNumber: 2,
        title: "Add ThemeToggle",
        status: "in_progress",
        source: "reported",
        checked: false,
      },
    ]);
    // Reported tasks never synthesize approvals or verifications.
    expect(projection.approvals).toEqual([]);
    expect(projection.verifications).toEqual([]);
  });

  it("parses companion todo_write start/end results and ignores failed calls", () => {
    const pending = parseCompanionToolStart("todo_write", "call-todo-1", {
      tasks: [{ id: "1", title: "Wire todo_write", status: "in_progress" }],
    });
    expect(pending).not.toBeNull();
    expect(parseCompanionToolEnd(pending!, { details: {} }, true)).toBeNull();
    const fromDetails = parseCompanionToolEnd(
      pending!,
      {
        details: {
          kind: "tasks_report",
          acknowledged: true,
          report: {
            tasks: [
              {
                id: "1",
                title: "Wire todo_write",
                status: "completed",
                evidence: "all tests green",
              },
            ],
          },
        },
      },
      false,
    );
    expect(fromDetails).toEqual({
      reportType: "tasks",
      source: "reported",
      toolCallId: "call-todo-1",
      tasks: [
        {
          id: "1",
          title: "Wire todo_write",
          status: "completed",
          evidence: "all tests green",
        },
      ],
    });
    const fallback = parseCompanionToolEnd(pending!, { content: [] }, false);
    expect(fallback).toEqual({
      reportType: "tasks",
      source: "reported",
      toolCallId: "call-todo-1",
      tasks: [{ id: "1", title: "Wire todo_write", status: "in_progress" }],
    });
  });

  it("matches finish options to local vs detached CI environments", () => {
    const detached = buildWorkflowProjection([], caps({ detachedCi: true, finishPublishEnabled: false }));
    expect(detached.finish.environment).toBe("detached_ci");
    expect(detached.finish.options.find((option) => option.id === "merge_local")).toMatchObject({
      available: false,
    });
    expect(detached.finish.options.find((option) => option.id === "push_pr")).toMatchObject({
      available: false,
    });
    expect(detached.finish.options.find((option) => option.id === "keep_branch")).toMatchObject({
      available: true,
    });
    const detachedPublish = buildWorkflowProjection(
      [],
      caps({ detachedCi: true, finishPublishEnabled: true }),
    );
    expect(detachedPublish.finish.options.find((option) => option.id === "push_pr")?.available).toBe(true);
    expect(detachedPublish.finish.options.find((option) => option.id === "merge_local")?.available).toBe(false);

    const local = buildWorkflowProjection([], caps({ detachedCi: false }));
    expect(local.finish.environment).toBe("local");
    expect(local.finish.options.find((option) => option.id === "merge_local")?.available).toBe(true);
    expect(inferFinishOptionId("Push branch and create pull request")).toBe("push_pr");
    expect(inferFinishOptionId("Keep branch (no push)")).toBe("keep_branch");
    expect(inferFinishOptionId("Merge locally")).toBe("merge_local");
  });

  it("records selected finish choices, branch/commit from diff events, parked/deferred, and HTTPS PR URL", () => {
    const pending: ApprovalReportRecord = {
      reportType: "approval",
      source: "reported",
      toolCallId: "finish-1",
      approvalId: "approval:finish-1",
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
    };
    const events = [
      artifact({
        path: ".agent-actions-console/git-diff.patch",
        kind: "diff",
        synthetic: true,
        content: "diff --git a/x b/x\n",
        gitRef: { branch: "agent/demo", commit: "a".repeat(40) },
      }),
      report(pending),
      dialogRequest("finish-req", "select"),
      dialogResolved("finish-req", "answered"),
      report({
        ...pending,
        outcome: "approved",
        selectedChoice: "Push branch and create pull request",
        approved: true,
      }),
      report({
        reportType: "phase",
        source: "reported",
        toolCallId: "phase-done",
        phase: "complete",
        phaseStatus: "completed",
        summary: "Done",
        pullRequestUrl: "https://github.com/acme/target/pull/9",
      }),
      artifact({
        path: ".superpowers/sdd/demo/progress.md",
        kind: "ledger",
        content: [
          "# SDD ledger — plan: p.md",
          "Task 1: parked — Minor nit — Ruling: keep",
          "Final: minor (deferred): Later",
        ].join("\n"),
      }),
    ];
    const projection = buildWorkflowProjection(events, caps({ detachedCi: true, finishPublishEnabled: true }));
    expect(projection.finish).toMatchObject({
      environment: "detached_ci",
      selectedOption: "push_pr",
      selectedChoice: "Push branch and create pull request",
      approved: true,
      branch: "agent/demo",
      commit: "a".repeat(40),
      pullRequest: { url: "https://github.com/acme/target/pull/9" },
      parked: ["Minor nit — Ruling: keep"],
      deferred: ["Later"],
    });
    expect(phaseOf(projection, "complete")).toMatchObject({
      status: "completed",
      source: "reported",
    });
  });

  it("refuses an unavailable finish selection (Disabled publish in detached CI) and keeps cancellation non-approved", () => {
    const pending: ApprovalReportRecord = {
      reportType: "approval",
      source: "reported",
      toolCallId: "finish-2",
      approvalId: "approval:finish-2",
      approvalKind: "finish",
      summary: "Approve finish",
      choices: [{ label: "Push branch and create pull request", approved: true }],
      expectedDialog: "select",
      outcome: null,
      selectedChoice: null,
      approved: null,
    };
    const approvedButDisabled = buildWorkflowProjection(
      [
        report(pending),
        dialogRequest("req-1", "select"),
        dialogResolved("req-1", "answered"),
        report({
          ...pending,
          outcome: "approved",
          selectedChoice: "Push branch and create pull request",
          approved: true,
        }),
      ],
      caps({ detachedCi: true, finishPublishEnabled: false }),
    );
    expect(approvedButDisabled.finish.approved).toBe(false);
    expect(approvedButDisabled.conflicts.some((conflict) => conflict.summary.includes("unavailable"))).toBe(true);

    const cancelled = buildWorkflowProjection(
      [
        report(pending),
        dialogRequest("req-2", "select"),
        dialogResolved("req-2", "cancelled"),
        report({
          ...pending,
          outcome: "cancelled",
          selectedChoice: null,
          approved: false,
        }),
      ],
      caps({ detachedCi: true, finishPublishEnabled: true }),
    );
    expect(cancelled.finish).toMatchObject({
      selectedOption: null,
      selectedChoice: null,
      approved: false,
    });
    expect(cancelled.finish.pullRequest).toBeNull();
  });
});
