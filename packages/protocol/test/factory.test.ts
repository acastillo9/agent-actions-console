import { describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  WorkflowProjectionSnapshotSchema,
  deriveFactoryPolicyEvidence,
  deriveFactoryPolicyEvidenceFromProjection,
  evaluateFactoryCompletion,
  evaluateFactoryGates,
  evaluateFactoryPolicy,
  factoryBootstrapEvidence,
  factoryGatesFromEvidence,
  missingFactoryPrerequisites,
  type BridgeEvent,
  type VerificationReportRecord,
  type WorkflowProjectionSnapshot,
} from "../src/index.js";

const RUN_ID = "11111111-1111-4111-8111-111111111111";

function ev<T extends BridgeEvent["type"]>(
  sequence: number,
  type: T,
  payload: Extract<BridgeEvent, { type: T }>["payload"],
): Extract<BridgeEvent, { type: T }> {
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId: RUN_ID,
    sequence,
    timestamp: new Date(1_700_000_000_000 + sequence * 1000).toISOString(),
    type,
    payload,
  } as Extract<BridgeEvent, { type: T }>;
}

function approvalEvents(
  start: number,
  input: {
    toolCallId: string;
    kind: "design" | "plan" | "finish" | "security_sensitive";
    summary: string;
    choices: Array<{ label: string; approved: boolean }>;
    dialogMethod?: "select" | "confirm" | "input" | "editor";
    resolution?: "answered" | "cancelled" | "expired";
    outcome:
      | "approved"
      | "declined"
      | "answered"
      | "cancelled"
      | "expired"
      | "error"
      | "unknown";
    approved: boolean;
    selectedChoice: string | null;
    timedOut?: boolean;
  },
): { events: BridgeEvent[]; next: number } {
  const method = input.dialogMethod ?? "select";
  const approvalId = `approval:${input.toolCallId}`;
  const requestId = `dialog-${input.toolCallId}`;
  let seq = start;
  const events: BridgeEvent[] = [];
  events.push(
    ev(seq++, "workflow_report", {
      reportType: "approval",
      source: "reported",
      toolCallId: input.toolCallId,
      approvalId,
      approvalKind: input.kind,
      summary: input.summary,
      choices: input.choices,
      expectedDialog: method,
      outcome: null,
      selectedChoice: null,
      approved: null,
    }),
  );
  events.push(
    ev(seq++, "extension_ui_request", {
      requestId,
      method,
      title: input.summary,
      ...(method === "select" ? { options: input.choices.map((c) => c.label) } : {}),
    }),
  );
  if (input.resolution !== undefined) {
    events.push(ev(seq++, "dialog_resolved", { requestId, resolution: input.resolution }));
  }
  events.push(
    ev(seq++, "workflow_report", {
      reportType: "approval",
      source: "reported",
      toolCallId: input.toolCallId,
      approvalId,
      approvalKind: input.kind,
      summary: input.summary,
      choices: input.choices,
      expectedDialog: method,
      outcome: input.outcome,
      selectedChoice: input.selectedChoice,
      approved: input.approved,
      ...(input.timedOut !== undefined ? { timedOut: input.timedOut } : {}),
    }),
  );
  return { events, next: seq };
}

function successEvents(options: { keepBranch?: boolean } = {}): BridgeEvent[] {
  let seq = 1;
  const events: BridgeEvent[] = [];
  events.push(ev(seq++, "command_ack", { commandId: "bootstrap:start", commandType: "start" }));
  events.push(
    ev(seq++, "command_ack", {
      commandId: "bootstrap:prompt",
      commandType: "prompt",
      data: { disposition: "started" },
    }),
  );
  const design = approvalEvents(seq, {
    toolCallId: "tc-design",
    kind: "design",
    summary: "Approve design",
    choices: [
      { label: "Approve design", approved: true },
      { label: "Request changes", approved: false },
    ],
    resolution: "answered",
    outcome: "approved",
    approved: true,
    selectedChoice: "Approve design",
  });
  events.push(...design.events);
  seq = design.next;
  const plan = approvalEvents(seq, {
    toolCallId: "tc-plan",
    kind: "plan",
    summary: "Approve plan",
    choices: [
      { label: "Approve plan", approved: true },
      { label: "Request changes", approved: false },
    ],
    resolution: "answered",
    outcome: "approved",
    approved: true,
    selectedChoice: "Approve plan",
  });
  events.push(...plan.events);
  seq = plan.next;
  events.push(
    ev(seq++, "workflow_report", {
      reportType: "phase",
      source: "reported",
      toolCallId: "tc-exec",
      phase: "execution",
      phaseStatus: "completed",
      summary: "executed",
    }),
  );
  events.push(
    ev(seq++, "workflow_report", {
      reportType: "phase",
      source: "reported",
      toolCallId: "tc-review",
      phase: "review",
      phaseStatus: "completed",
      summary: "reviewed",
    }),
  );
  events.push(
    ev(seq++, "workflow_report", {
      reportType: "verification",
      source: "reported",
      toolCallId: "tc-verify",
      command: "node --test",
      suite: null,
      outcome: "passed",
      evidence: "1 passed",
      independentlyVerified: false,
    }),
  );
  const finishChoices = [
    { label: "Push branch and create pull request", approved: true },
    { label: "Keep branch (no push)", approved: false },
  ];
  const finish = approvalEvents(seq, {
    toolCallId: "tc-finish",
    kind: "finish",
    summary: "Approve finish",
    choices: finishChoices,
    resolution: "answered",
    outcome: options.keepBranch ? "answered" : "approved",
    approved: !options.keepBranch,
    selectedChoice: options.keepBranch
      ? "Keep branch (no push)"
      : "Push branch and create pull request",
  });
  events.push(...finish.events);
  return events;
}

function minimalProjection(
  overrides: Partial<WorkflowProjectionSnapshot> = {},
): WorkflowProjectionSnapshot {
  const projection: WorkflowProjectionSnapshot = {
    schemaVersion: 1,
    currentPhase: "complete",
    currentPhaseSource: "reported",
    phases: [
      {
        phase: "execution",
        status: "completed",
        summary: "done",
        source: "reported",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
      {
        phase: "review",
        status: "completed",
        summary: "done",
        source: "reported",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
    ],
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
      options: [],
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
    ...overrides,
  };
  expect(WorkflowProjectionSnapshotSchema.safeParse(projection).success).toBe(true);
  return projection;
}

describe("follow-up gates and binding", () => {
  const policy = "factory_pr_followup_v1";
  const gates = {
    bootstrap: "satisfied", designApproval: "none", planApproval: "none",
    execution: "completed", review: "completed", verification: "passed",
    finish: "none", finishOption: null, publication: "not_required",
  } as const;

  it("skips only design and plan, never bootstrap or verification", () => {
    expect(missingFactoryPrerequisites(gates, policy)).toEqual([]);
    expect(missingFactoryPrerequisites(gates, "factory_v1")).toEqual(["design_approval", "plan_approval"]);
    expect(missingFactoryPrerequisites(gates)).toEqual(["design_approval", "plan_approval"]);
    for (const bootstrap of ["not_required", "skipped_resume", "pending", "failed"] as const) {
      expect(missingFactoryPrerequisites({ ...gates, bootstrap }, policy)).toEqual(["bootstrap"]);
    }
    for (const verification of ["none", "failed", "exception"] as const) {
      expect(missingFactoryPrerequisites({ ...gates, verification }, policy)).toEqual(["verification"]);
    }
    expect(missingFactoryPrerequisites({ ...gates, execution: "pending", review: "none" }, policy))
      .toEqual(["execution", "review"]);
  });

  it("blocks unresolved follow-up failures at both finish readiness and completion", () => {
    const evidence = deriveFactoryPolicyEvidence(successEvents({ keepBranch: true }), { startMode: "automatic" });
    evidence.verification.unresolvedFailures.push("pnpm test");
    const options = { supervisionPolicy: policy } as const;
    const followupGates = factoryGatesFromEvidence(evidence, policy);
    expect(missingFactoryPrerequisites(followupGates, policy)).toEqual(["verification"]);
    const result = evaluateFactoryPolicy(evidence, options);
    expect(result).toMatchObject({ allowed: false, verificationState: "failed", unmetGates: ["verification"] });
    expect(evaluateFactoryGates(followupGates, options)).toEqual(result);

    expect(factoryGatesFromEvidence(evidence).verification).toBe("passed");
    expect(factoryGatesFromEvidence(evidence, "factory_v1").verification).toBe("passed");
    expect(evaluateFactoryPolicy(evidence, { supervisionPolicy: "factory_v1" }).allowed).toBe(true);
  });

  it("requires a fresh decision and a verified publication for an update", () => {
    const options = { supervisionPolicy: policy, requirePublicationForPushPr: true } as const;
    expect(evaluateFactoryGates(gates, options).unmetGates).toEqual(["finish"]);
    const push = { ...gates, finishOption: "push_pr", finish: "approved" } as const;
    expect(evaluateFactoryGates(push, options).unmetGates).toEqual(["publication"]);
    expect(evaluateFactoryGates(push, { supervisionPolicy: policy }).unmetGates).toEqual(["publication"]);
    expect(evaluateFactoryGates(push, { ...options, requirePublicationForPushPr: false }).allowed).toBe(true);
    expect(evaluateFactoryGates({ ...push, publication: "verified" }, options).allowed).toBe(true);
    expect(evaluateFactoryGates({ ...push, finishOption: "merge_local" }, options).allowed).toBe(false);
    const keep = { ...gates, finishOption: "keep_branch", finish: "selected" } as const;
    expect(evaluateFactoryGates(keep, options).allowed).toBe(true);
    expect(evaluateFactoryCompletion(successEvents({ keepBranch: true }), {
      startMode: "automatic", verificationException: true,
    }, options).unmetGates).toEqual(["verification"]);
  });
});

describe("factory_v1 policy evaluation", () => {
  it("skips only bootstrap on automatic checkpoint restores, keeping all other gates closed", () => {
    const restored = deriveFactoryPolicyEvidence([], factoryBootstrapEvidence({
      startMode: "automatic", bootstrapState: "skipped_resume",
    }));
    expect(evaluateFactoryPolicy(restored).unmetGates).toEqual([
      "design_approval", "plan_approval", "execution", "review", "verification", "finish",
    ]);
    const pending = deriveFactoryPolicyEvidence([], factoryBootstrapEvidence({
      startMode: "automatic", bootstrapState: "prompt_sent",
    }));
    expect(evaluateFactoryPolicy(pending).unmetGates).toContain("bootstrap");
  });

  it("checks the same prerequisites before a finish request and at shutdown", () => {
    const events = successEvents().filter(
      (event) => event.type !== "workflow_report" || event.payload.reportType !== "approval" ||
        event.payload.approvalKind !== "finish",
    );
    const gates = factoryGatesFromEvidence(deriveFactoryPolicyEvidence(events, { startMode: "automatic" }));
    expect(missingFactoryPrerequisites(gates)).toEqual([]);
    expect(evaluateFactoryGates(gates).unmetGates).toEqual(["finish"]);
    const approved = { ...gates, finish: "approved", finishOption: "push_pr", publication: "pending" } as const;
    expect(missingFactoryPrerequisites(approved)).toEqual([]);
    expect(evaluateFactoryGates(approved, { requirePublicationForPushPr: true }).unmetGates).toEqual(["publication"]);
    expect(missingFactoryPrerequisites({ ...gates, verification: "exception" })).toEqual([]);
    expect(missingFactoryPrerequisites({ ...gates, verification: "failed" })).toEqual(["verification"]);
    expect(missingFactoryPrerequisites({ ...gates, bootstrap: "pending", designApproval: "none",
      planApproval: "not_approved", execution: "pending", review: "none", verification: "none" }))
      .toEqual(["bootstrap", "design_approval", "plan_approval", "execution", "review", "verification"]);
  });

  it("keeps execution open even when review, overall completion and publication are recorded", () => {
    const events = successEvents();
    for (const phase of ["execution", "complete"] as const) {
      events.push(ev(events.length + 1, "workflow_report", {
        reportType: "phase", source: "reported", toolCallId: `tc-${phase}`,
        phase, phaseStatus: phase === "execution" ? "active" : "completed", summary: null,
      }));
    }
    const evidence = deriveFactoryPolicyEvidence(events, { publication: "verified" });
    const gates = factoryGatesFromEvidence(evidence);
    expect(missingFactoryPrerequisites(gates)).toEqual(["execution"]);
    expect(evaluateFactoryGates(gates).unmetGates).toEqual(["execution"]);
    expect(evaluateFactoryGates(gates)).toEqual(evaluateFactoryPolicy(evidence, { requirePublicationForPushPr: true }));
  });

  it("accepts a complete automatic factory run with push_pr or keep_branch finish", () => {
    const push = evaluateFactoryCompletion(successEvents(), { startMode: "automatic" });
    expect(push).toMatchObject({
      allowed: true,
      unmetGates: [],
      finishOption: "push_pr",
      verificationState: "passed",
    });
    const keep = evaluateFactoryCompletion(successEvents({ keepBranch: true }), {
      startMode: "automatic",
    });
    expect(keep).toMatchObject({
      allowed: true,
      finishOption: "keep_branch",
    });
  });

  it("requires bootstrap, design, plan, execution, review, verification, and finish evidence", () => {
    const missingBootstrap = evaluateFactoryCompletion(successEvents(), {
      startMode: "automatic",
      bootstrapSucceeded: false,
    });
    expect(missingBootstrap.allowed).toBe(false);
    expect(missingBootstrap.unmetGates).toContain("bootstrap");

    const events = successEvents().filter(
      (event) =>
        !(
          event.type === "workflow_report" &&
          event.payload.reportType === "approval" &&
          (event.payload.approvalKind === "design" || event.payload.approvalKind === "finish")
        ) &&
        !(
          event.type === "workflow_report" &&
          event.payload.reportType === "phase" &&
          event.payload.phase === "review"
        ) &&
        !(event.type === "workflow_report" && event.payload.reportType === "verification"),
    );
    const evaluation = evaluateFactoryCompletion(events, { startMode: "automatic" });
    expect(evaluation.allowed).toBe(false);
    expect(evaluation.unmetGates).toEqual(
      expect.arrayContaining(["design_approval", "review", "verification", "finish"]),
    );
  });

  it("never treats cancellation, decline, timeout, or free text as approval", () => {
    for (const method of ["select", "confirm", "input", "editor"] as const) {
      let seq = 1;
      const design = approvalEvents(seq, {
        toolCallId: "tc-design",
        kind: "design",
        summary: "Approve design",
        choices: [{ label: "Approve design", approved: true }],
        dialogMethod: method,
        resolution: "answered",
        outcome: "answered",
        approved: false,
        selectedChoice: "free text approval",
      });
      seq = design.next;
      const events = [
        ...design.events,
        ...approvalEvents(seq, {
          toolCallId: "tc-plan",
          kind: "plan",
          summary: "Approve plan",
          choices: [{ label: "Approve plan", approved: true }],
          dialogMethod: "select",
          resolution: "cancelled",
          outcome: "cancelled",
          approved: false,
          selectedChoice: null,
        }).events,
      ];
      const evidence = deriveFactoryPolicyEvidence(events, { startMode: "automatic" });
      expect(evidence.designApproval).not.toBe("approved");
      expect(evidence.planApproval).not.toBe("approved");
    }

    const finishCases: Array<{
      resolution: "answered" | "cancelled" | "expired";
      outcome: "answered" | "cancelled" | "expired" | "declined";
      dialogMethod?: "select" | "confirm" | "input" | "editor";
      selectedChoice: string | null;
      timedOut?: boolean;
    }> = [
      {
        resolution: "answered",
        outcome: "answered",
        dialogMethod: "input",
        selectedChoice: "Approve finish",
      },
      {
        resolution: "answered",
        outcome: "answered",
        dialogMethod: "editor",
        selectedChoice: "Approve finish",
      },
      {
        resolution: "answered",
        outcome: "answered",
        dialogMethod: "input",
        selectedChoice: "Keep branch (no push)",
      },
      {
        resolution: "answered",
        outcome: "answered",
        dialogMethod: "editor",
        selectedChoice: "Keep branch (no push)",
      },
      {
        resolution: "cancelled",
        outcome: "cancelled",
        selectedChoice: null,
      },
      {
        resolution: "expired",
        outcome: "expired",
        selectedChoice: null,
        timedOut: true,
      },
      {
        resolution: "answered",
        outcome: "declined",
        dialogMethod: "confirm",
        selectedChoice: null,
      },
    ];
    for (const finishCase of finishCases) {
      const finish = approvalEvents(1, {
        toolCallId: "tc-finish-bad",
        kind: "finish",
        summary: "Approve finish",
        choices: [{ label: "Approve finish", approved: true }],
        ...(finishCase.dialogMethod !== undefined
          ? { dialogMethod: finishCase.dialogMethod }
          : {}),
        resolution: finishCase.resolution,
        outcome: finishCase.outcome,
        approved: false,
        selectedChoice: finishCase.selectedChoice,
        ...(finishCase.timedOut !== undefined ? { timedOut: finishCase.timedOut } : {}),
      });
      const evidence = deriveFactoryPolicyEvidence(finish.events, { startMode: "automatic" });
      expect(evidence.finish).not.toBe("approved");
      expect(evidence.finishOption).toBeNull();
    }
  });

  it("does not let an unrelated passing command hide an unresolved failed verification", () => {
    let seq = 1;
    const events = successEvents().filter(
      (event) => !(event.type === "workflow_report" && event.payload.reportType === "verification"),
    );
    const filtered = events.map((event) => ({ ...event, sequence: seq++ }));
    filtered.push(
      ev(seq++, "workflow_report", {
        reportType: "verification",
        source: "reported",
        toolCallId: "tc-fail",
        command: "node --test failing.test.ts",
        suite: null,
        outcome: "failed",
        evidence: "1 failed",
        independentlyVerified: false,
      }),
      ev(seq++, "workflow_report", {
        reportType: "verification",
        source: "reported",
        toolCallId: "tc-pass",
        command: "node --test other.test.ts",
        suite: null,
        outcome: "passed",
        evidence: "1 passed",
        independentlyVerified: true,
      }),
    );
    for (let index = 0; index < filtered.length; index += 1) {
      filtered[index] = { ...filtered[index]!, sequence: index + 1 } as BridgeEvent;
    }
    const evidence = deriveFactoryPolicyEvidence(filtered, { startMode: "automatic" });
    expect(evidence.verification.state).toBe("failed");
    expect(evidence.verification.unresolvedFailures).toContain("node --test failing.test.ts");
    const evaluation = evaluateFactoryPolicy(evidence);
    expect(evaluation.allowed).toBe(false);
    expect(evaluation.unmetGates).toContain("verification");
  });

  describe("verification retries in runner history and control-plane projections", () => {
    const failed = {
      command: "pnpm test",
      suite: null,
      outcome: "failed",
      source: "observed",
    } as const;
    const retry = {
      command: "TEST_DATABASE_URL=postgres://127.0.0.1:5432/postgres pnpm test",
      suite: "unit-and-ops-tests",
      outcome: "passed",
      source: "reported",
    } as const;
    type Check = Pick<VerificationReportRecord, "command" | "suite" | "outcome" | "source">;

    function verify(checks: Check[]) {
      const events = checks.map((check, i) => ev(i + 1, "workflow_report", {
        ...check,
        reportType: "verification",
        toolCallId: `test-${i}`,
        evidence: check.outcome,
        independentlyVerified: check.source === "observed",
      }));
      const projection = minimalProjection({
        verifications: checks.map((check, i) => ({
          ...check,
          id: `test-${i}`,
          timestamp: events[i]!.timestamp,
          evidence: check.outcome,
          independentlyVerified: check.source === "observed",
        })).reverse(),
      });
      const runner = deriveFactoryPolicyEvidence([...events].reverse()).verification;
      expect(deriveFactoryPolicyEvidenceFromProjection(projection).verification).toEqual(runner);
      return runner;
    }

    it("accepts a later database-configured run of the same command with a suite label", () => {
      expect(verify([failed, retry])).toEqual({ state: "passed", unresolvedFailures: [] });
      const observed = {
        ...failed, command: 'TEST_DATABASE_URL="$TEST_DATABASE_URL" pnpm test', outcome: "passed",
      } as const;
      expect(verify([failed, observed]).state).toBe("passed");
      const socketRetry = {
        ...retry, command: 'TEST_DATABASE_URL="postgres:///postgres?host=/tmp/aac-pg&user=runner" pnpm test',
      };
      expect(verify([failed, socketRetry]).state).toBe("passed");
      expect(verify([retry, failed])).toEqual({ state: "failed", unresolvedFailures: ["pnpm test"] });
    });

    it("keeps different file names separate even if they differ only in case", () => {
      const result = verify([
        { ...failed, command: "node --test A.test.js" },
        { ...retry, command: "node --test a.test.js", suite: null },
      ]);
      expect(result.unresolvedFailures).toEqual(["node --test A.test.js"]);
    });

    it("keeps named failures separate and requires a passing retry of each failed suite", () => {
      const unit = { ...failed, suite: "unit", source: "reported" } as const;
      expect(verify([failed, unit, retry, { ...retry, suite: null }])).toEqual({
        state: "failed", unresolvedFailures: ["pnpm test (unit)"],
      });
      expect(verify([unit, { ...retry, suite: "unit" }]).state).toBe("passed");
    });

    it.each([
      "pnpm test:integration",
      "pnpm test -- tests/ops",
      "TEST_DATABASE_URL=postgres://localhost/test pnpm test --filter web",
      "TEST_DATABASE_URL=postgres://localhost/test pnpm test || true",
      "TEST_DATABASE_URL=postgres://localhost/test; pnpm test",
      "TEST_SHARD=1 pnpm test",
    ])("keeps an unrelated success separate: %s", (command) => {
      expect(verify([failed, { ...retry, command }]).unresolvedFailures).toEqual(["pnpm test"]);
    });

    it("does not clear failures with uncertain or inferred results even alongside other passes", () => {
      expect(verify([retry, { ...retry, outcome: "unknown" }]).state).toBe("none");
      for (const result of [
        { ...failed, outcome: "unknown" },
        { ...failed, source: "inferred", outcome: "passed" },
        { ...failed, source: "unknown", outcome: "passed" },
      ] as const) {
        expect(verify([failed, result, { ...retry, command: "pnpm lint" }]).state).toBe("failed");
      }
    });
  });

  it("keeps an authorized verification exception visibly distinct from green reports", () => {
    let seq = 1;
    const events = successEvents()
      .filter(
        (event) => !(event.type === "workflow_report" && event.payload.reportType === "verification"),
      )
      .map((event) => {
        const next = { ...event, sequence: seq++ } as BridgeEvent;
        return next;
      });
    events.push(
      ev(seq++, "workflow_report", {
        reportType: "verification",
        source: "reported",
        toolCallId: "tc-fail",
        command: "node --test",
        suite: null,
        outcome: "failed",
        evidence: "1 failed",
        independentlyVerified: false,
      }),
    );
    const withoutException = deriveFactoryPolicyEvidence(events, { startMode: "automatic" });
    expect(withoutException.verification.state).toBe("failed");
    const withException = deriveFactoryPolicyEvidence(events, {
      startMode: "automatic",
      verificationException: true,
    });
    expect(withException.verification.state).toBe("exception");
    const evaluation = evaluateFactoryPolicy(withException);
    expect(evaluation.allowed).toBe(true);
    expect(evaluation.verificationState).toBe("exception");
  });

  it("reserves the publication gate extension point for Plan 2", () => {
    const evidence = deriveFactoryPolicyEvidence(successEvents(), { startMode: "automatic" });
    expect(evaluateFactoryPolicy(evidence).allowed).toBe(true);
    const withPublication = evaluateFactoryPolicy(evidence, {
      requirePublicationForPushPr: true,
    });
    expect(withPublication.allowed).toBe(false);
    expect(withPublication.unmetGates).toEqual(["publication"]);
    expect(
      evaluateFactoryPolicy(
        { ...evidence, publication: "verified" },
        { requirePublicationForPushPr: true },
      ).allowed,
    ).toBe(true);
  });

  it("derives policy evidence from projections and durable approval records", () => {
    const approvals = deriveFactoryPolicyEvidence(successEvents(), {
      startMode: "automatic",
      durableApprovals: [],
    });
    expect(approvals.finish).not.toBe("none");
    const projection = minimalProjection({
      approvals: [
        {
          id: "approval:design",
          kind: "design",
          status: "approved",
          summary: "Approve design",
          source: "reported",
          choices: [{ label: "Approve design", approved: true }],
          selectedChoice: "Approve design",
          approved: true,
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
        {
          id: "approval:plan",
          kind: "plan",
          status: "approved",
          summary: "Approve plan",
          source: "reported",
          choices: [{ label: "Approve plan", approved: true }],
          selectedChoice: "Approve plan",
          approved: true,
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
        {
          id: "approval:finish",
          kind: "finish",
          status: "answered",
          summary: "Choose finish",
          source: "reported",
          choices: [{ label: "Keep branch (no push)", approved: false }],
          selectedChoice: "Keep branch (no push)",
          approved: false,
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      verifications: [
        {
          id: "v1",
          command: "node --test",
          suite: null,
          outcome: "passed",
          evidence: "ok",
          source: "observed",
          independentlyVerified: true,
          timestamp: "2026-12-20T00:00:00.000Z",
        },
      ],
    });
    const evidence = deriveFactoryPolicyEvidenceFromProjection(projection, {
      startMode: "automatic",
      bootstrapSucceeded: true,
    });
    expect(evaluateFactoryPolicy(evidence)).toMatchObject({
      allowed: true,
      finishOption: "keep_branch",
    });
  });
});
