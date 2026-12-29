import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  WorkflowProjectionSnapshotSchema,
  type BridgeEvent,
  type RunStatePayload,
} from "@agent-actions-console/protocol";
import { LocalRun } from "../../src/run.js";
import { createBridgeConfig } from "../../src/config.js";
import { buildWorkflowProjection } from "../../src/superpowers/projector.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const fakePi = join(ROOT, "tests/fixtures/fake-pi.ts");
const companionExtension = join(ROOT, "packages/pi-extension/src/index.ts");
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function git(cwd: string, args: string[]): void {
  execFileSync("git", ["-C", cwd, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: "ignore",
  });
}

function createRuntime(
  options: {
    finishPublishEnabled?: boolean;
    detachedCi?: boolean;
    replayBufferEvents?: number;
    replayBufferBytes?: number;
  } = {},
) {
  const tempDir = mkdtempSync(join(tmpdir(), "aac-workflow-runtime-"));
  const targetDir = join(tempDir, "target");
  execFileSync("mkdir", ["-p", targetDir]);
  git(targetDir, ["init", "--quiet", "--initial-branch=main"]);
  writeFileSync(join(targetDir, "README.md"), "target\n");
  git(targetDir, ["add", "README.md"]);
  git(targetDir, ["commit", "--quiet", "-m", "initial"]);
  const config = createBridgeConfig(
    {
      cwd: targetDir,
      piBin: fakePi,
      sessionDir: join(tempDir, "sessions"),
      extensions: [companionExtension],
      port: 0,
      shutdownGraceMs: 100,
      shutdownTermMs: 200,
      shutdownKillMs: 200,
      requestTimeoutMs: 10_000,
      startupTimeoutMs: 10_000,
      ...(options.replayBufferEvents !== undefined
        ? { replayBufferEvents: options.replayBufferEvents }
        : {}),
      ...(options.replayBufferBytes !== undefined
        ? { replayBufferBytes: options.replayBufferBytes }
        : {}),
    },
    ROOT,
  );
  const run = new LocalRun({
    config,
    env: {},
    workflow: {
      detachedCi: options.detachedCi ?? false,
      finishPublishEnabled: options.finishPublishEnabled ?? true,
      executionMode: "inline",
      companionConfigured: true,
    },
  });
  cleanups.push(async () => {
    await run.shutdownDirect().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  });
  return { run, targetDir, tempDir, config };
}

async function waitForEvent(
  run: LocalRun,
  predicate: (event: BridgeEvent) => boolean,
  timeoutMs = 15_000,
): Promise<BridgeEvent> {
  const existing = run.eventsSnapshot().find(predicate);
  if (existing) return existing;
  return new Promise<BridgeEvent>((resolveEvent, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error("Timed out waiting for workflow runtime event"));
    }, timeoutMs);
    const unsubscribe = run.subscribe((event) => {
      if (!predicate(event)) return;
      clearTimeout(timer);
      unsubscribe();
      resolveEvent(event);
    });
  });
}

async function driveScenario(
  run: LocalRun,
  finishChoice: string | null,
  timeoutFinish = false,
): Promise<void> {
  const handled = new Set<string>();
  const unsubscribe = run.subscribe((event) => {
    if (event.type !== "extension_ui_request") return;
    if (event.payload.method !== "select") return;
    const requestId = event.payload.requestId;
    if (handled.has(requestId)) return;
    const title = event.payload.title ?? "";
    if (
      title.startsWith("Design approval") ||
      title.startsWith("Plan approval") ||
      title.startsWith("Finish approval")
    ) {
      handled.add(requestId);
      if (title.startsWith("Finish approval") && timeoutFinish) return;
      const value =
        title.startsWith("Design approval")
          ? "Approve design"
          : title.startsWith("Plan approval")
            ? "Approve plan"
            : finishChoice;
      void run
        .dialogResponse(requestId, value === null ? { cancelled: true } : { value })
        .catch(() => undefined);
    } else if (title === "Choose execution mode") {
      handled.add(requestId);
      void run.dialogResponse(requestId, { value: "Execute inline" }).catch(() => undefined);
    }
  });
  cleanups.push(unsubscribe);
  // Trigger prompt; response is accepted before dialogs resolve.
  await run.prompt(timeoutFinish ? "phase3-timeout workflow" : "phase3 workflow");
  await waitForEvent(run, (event) => event.type === "agent_settled", 30_000);
}

function lastProjectionEvent(events: BridgeEvent[]) {
  return [...events].reverse().find((event) => event.type === "workflow_projection");
}

describe("LocalRun workflow runtime (fake Pi end-to-end)", () => {
  it("emits deterministic workflow reports/artifacts/projections through design approve -> plan -> tasks -> review -> verification -> finish push/PR", async () => {
    const { run } = createRuntime({ finishPublishEnabled: true });
    await run.start();
    await driveScenario(run, "Push branch and create pull request");
    await new Promise((resolveWait) => setTimeout(resolveWait, 60));

    const events = run.eventsSnapshot();
    expect(events.some((event) => event.type === "workflow_artifact")).toBe(true);
    expect(events.some((event) => event.type === "workflow_report")).toBe(true);
    expect(events.some((event) => event.type === "workflow_projection")).toBe(true);

    const projected = run.getWorkflowProjection();
    expect(WorkflowProjectionSnapshotSchema.safeParse(projected).success).toBe(true);
    const last = lastProjectionEvent(events);
    expect(last?.type).toBe("workflow_projection");
    if (last?.type === "workflow_projection") {
      expect(last.payload).toEqual(projected);
    }
    // Deterministic rebuild from durable events matches the emitted projection.
    const rebuild = buildWorkflowProjection(events, {
      detachedCi: false,
      finishPublishEnabled: true,
      executionMode: "inline",
      companionConfigured: true,
      subagentAvailable: false,
      taskToolAvailable: false,
    });
    expect(rebuild).toEqual(projected);

    expect(projected.currentPhase).toBe("complete");
    expect(projected.phases.find((phase) => phase.phase === "design_review")).toMatchObject({
      status: "completed",
      source: "reported",
    });
    expect(projected.phases.find((phase) => phase.phase === "plan_review")).toMatchObject({
      status: "completed",
      source: "reported",
    });
    expect(projected.phases.find((phase) => phase.phase === "review")).toMatchObject({
      status: "active",
      source: "reported",
    });
    expect(projected.tasks.map((task) => task.status)).toContain("completed");
    expect(projected.findings.map((finding) => finding.status)).toEqual(["parked", "deferred"]);
    expect(projected.finish).toMatchObject({
      selectedOption: "push_pr",
      approved: true,
      pullRequest: { url: "https://github.com/acme/target/pull/7" },
      branch: "main",
    });
    expect(projected.finish.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(projected.finish.parked).toHaveLength(1);
    expect(projected.finish.deferred).toHaveLength(1);
    expect(projected.approvals.map((approval) => [approval.kind, approval.status])).toEqual([
      ["design", "approved"],
      ["plan", "approved"],
      ["finish", "approved"],
    ]);
    expect(projected.verifications.map((record) => [record.command, record.outcome, record.source])).toEqual(
      expect.arrayContaining([
        ["node --test greeting.test.mjs", "passed", "reported"],
        ["node --test greeting.test.mjs", "passed", "observed"],
      ]),
    );
    const artifacts = projected.artifacts.map((artifact) => `${artifact.kind}:${artifact.path}`);
    expect(artifacts).toEqual(
      expect.arrayContaining([
        "spec:docs/superpowers/specs/2026-12-20-demo-design.md",
        "plan:docs/superpowers/plans/2026-12-20-demo-plan.md",
        "ledger:.superpowers/sdd/demo-plan/progress.md",
        "diff:.agent-actions-console/git-diff.patch",
      ]),
    );
    // Artifact revisions are not re-emitted unchanged across refresh boundaries.
    const specEvents = events.filter(
      (event) =>
        event.type === "workflow_artifact" &&
        event.payload.path === "docs/superpowers/specs/2026-12-20-demo-design.md",
    );
    expect(specEvents).toHaveLength(1);

    // Finish metadata feeds run_finalized (branch/commit observed, PR reported https).
    expect(run.getFinishMetadata()).toMatchObject({
      branch: "main",
      pullRequest: { url: "https://github.com/acme/target/pull/7" },
    });
    // No command or event claims a merge or workspace cleanup.
    expect(events.some((event) => event.type === "run_finalized")).toBe(false);
    expect(
      events.some(
        (event) =>
          event.type === "workflow_report" &&
          event.payload.reportType === "phase" &&
          typeof event.payload.summary === "string" &&
          /merge/i.test(event.payload.summary),
      ),
    ).toBe(false);

    // Cost usage observed from Pi stream is bounded and serialized as optional state.
    const state = run.getStateSnapshot() as RunStatePayload;
    expect(state.costUsd).toBeCloseTo(0.0123);
    await run.shutdownDirect();
  }, 90_000);

  it("does not approve or record PR when the finish dialog is cancelled or times out", async () => {
    for (const mode of ["cancel", "timeout"] as const) {
      const { run } = createRuntime({ finishPublishEnabled: true });
      await run.start();
      await driveScenario(run, mode === "cancel" ? null : "cancelled", mode === "timeout");
      await new Promise((resolveWait) => setTimeout(resolveWait, 160));
      const projected = run.getWorkflowProjection();
      expect(projected.finish.approved).toBe(false);
      expect(projected.finish.pullRequest).toBeNull();
      const finishApproval = projected.approvals.find((approval) => approval.kind === "finish");
      expect(finishApproval?.status).not.toBe("approved");
      expect(["cancelled", "expired"]).toContain(finishApproval?.status);
      expect(projected.phases.find((phase) => phase.phase === "complete")?.status).not.toBe(
        "completed",
      );
      await run.shutdownDirect();
    }
  }, 120_000);

  it("leaves phases unknown when no companion reports are emitted", async () => {
    const { run } = createRuntime();
    await run.start();
    await run.prompt("hello plain");
    await waitForEvent(run, (event) => event.type === "agent_settled");
    const events = run.eventsSnapshot();
    expect(events.some((event) => event.type === "workflow_report")).toBe(false);
    const projection = buildWorkflowProjection(events, {
      detachedCi: false,
      finishPublishEnabled: true,
      executionMode: "inline",
      companionConfigured: true,
      subagentAvailable: false,
      taskToolAvailable: false,
    });
    expect(projection.currentPhase).toBe("unknown");
    expect(projection.phases.every((phase) => phase.source === "unknown")).toBe(true);
    expect(projection.tasks).toEqual([]);
    expect(projection.approvals).toEqual([]);
    await run.shutdownDirect();
  }, 60_000);

  it("preserves early workflow phases, approvals, artifacts, and plan tasks after EventLog replay eviction", async () => {
    const { run } = createRuntime({
      finishPublishEnabled: true,
      replayBufferEvents: 15,
      replayBufferBytes: 8_192,
    });
    const observedAll: BridgeEvent[] = [...run.eventsSnapshot()];
    const unsubAll = run.subscribe((event) => {
      observedAll.push(event);
    });
    cleanups.push(unsubAll);

    await run.start();
    await driveScenario(run, "Push branch and create pull request");
    await new Promise((resolveWait) => setTimeout(resolveWait, 60));

    // Confirm EventLog genuinely evicted early phase/approval/artifact events.
    const brainstormingEvent = observedAll.find(
      (event) =>
        event.type === "workflow_report" &&
        event.payload.reportType === "phase" &&
        event.payload.phase === "brainstorming",
    );
    const designApprovalEvent = observedAll.find(
      (event) =>
        event.type === "workflow_report" &&
        event.payload.reportType === "approval" &&
        event.payload.approvalKind === "design",
    );
    expect(brainstormingEvent).toBeDefined();
    expect(designApprovalEvent).toBeDefined();
    expect(run.oldestSequence).not.toBeNull();
    expect(run.oldestSequence!).toBeGreaterThan(designApprovalEvent!.sequence);

    const projected = run.getWorkflowProjection();
    expect(WorkflowProjectionSnapshotSchema.safeParse(projected).success).toBe(true);
    const lastEmitted = lastProjectionEvent(observedAll);
    expect(lastEmitted?.type).toBe("workflow_projection");
    if (lastEmitted?.type === "workflow_projection") {
      expect(lastEmitted.payload).toEqual(projected);
    }

    // Rebuilding from the full unbounded event stream matches the runner's projection.
    const rebuildFromFull = buildWorkflowProjection(observedAll, {
      detachedCi: false,
      finishPublishEnabled: true,
      executionMode: "inline",
      companionConfigured: true,
      subagentAvailable: false,
      taskToolAvailable: false,
    });
    expect(projected).toEqual(rebuildFromFull);

    // None of the early reported phases reverted to unknown after eviction.
    expect(projected.phases.find((phase) => phase.phase === "brainstorming")).toMatchObject({
      status: "active",
      source: "reported",
    });
    expect(projected.phases.find((phase) => phase.phase === "design_review")).toMatchObject({
      status: "completed",
      source: "reported",
    });
    expect(projected.phases.find((phase) => phase.phase === "plan_review")).toMatchObject({
      status: "completed",
      source: "reported",
    });
    expect(projected.phases.find((phase) => phase.phase === "review")).toMatchObject({
      status: "active",
      source: "reported",
    });
    expect(projected.currentPhase).toBe("complete");
    expect(projected.approvals.map((approval) => [approval.kind, approval.status])).toEqual([
      ["design", "approved"],
      ["plan", "approved"],
      ["finish", "approved"],
    ]);
    expect(projected.artifacts.map((artifact) => `${artifact.kind}:${artifact.path}`)).toEqual(
      expect.arrayContaining([
        "spec:docs/superpowers/specs/2026-12-20-demo-design.md",
        "plan:docs/superpowers/plans/2026-12-20-demo-plan.md",
        "ledger:.superpowers/sdd/demo-plan/progress.md",
        "diff:.agent-actions-console/git-diff.patch",
      ]),
    );
    expect(projected.tasks.map((task) => task.status)).toContain("completed");

    await run.shutdownDirect();
  }, 90_000);
});
