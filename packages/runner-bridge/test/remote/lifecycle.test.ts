import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BridgeEvent,
  type BridgeEventFor,
} from "@agent-actions-console/protocol";
import { createBridgeConfig, type BridgeConfig } from "../../src/config.js";
import { LifecycleController, classifyNormalOutcome } from "../../src/lifecycle.js";
import { LocalRun } from "../../src/run.js";
import type { DenialListener } from "../../src/sandbox/proxy.js";

const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const fakePi = join(ROOT, "tests/fixtures/fake-pi.ts");
const targetRepo = join(ROOT, "tests/fixtures/target-repo");
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

interface LifecycleHarness {
  run: LocalRun;
  lifecycle: LifecycleController;
  targetDir: string;
  artifactDir: string;
  finalized: Array<BridgeEventFor<"run_finalized">>;
  waitForFinalized: (timeoutMs?: number) => Promise<BridgeEventFor<"run_finalized">>;
  config: BridgeConfig;
  errors: string[];
  cleanup: () => Promise<void>;
}

function createHarness(options: {
  sandbox?: BridgeConfig["sandbox"];
  inactivityTimeoutMs?: number;
  settleTimeoutMs?: number;
  cancelSnapshotTimeoutMs?: number;
  startMode?: "manual" | "automatic";
  supervisionPolicy?: "legacy" | "factory_v1";
  replayBufferEvents?: number;
  replayBufferBytes?: number;
} = {}): LifecycleHarness {
  const tempDir = mkdtempSync(join(tmpdir(), "aac-lifecycle-"));
  const targetDir = join(tempDir, "target");
  cpSync(targetRepo, targetDir, { recursive: true });
  const artifactDir = join(tempDir, "artifacts");
  const config = createBridgeConfig(
    {
      cwd: targetDir,
      piBin: fakePi,
      sessionDir: join(tempDir, "sessions"),
      port: 0,
      shutdownGraceMs: 100,
      shutdownTermMs: 200,
      shutdownKillMs: 200,
      requestTimeoutMs: 2_000,
      startupTimeoutMs: 2_000,
      ...(options.replayBufferEvents !== undefined
        ? { replayBufferEvents: options.replayBufferEvents }
        : {}),
      ...(options.replayBufferBytes !== undefined
        ? { replayBufferBytes: options.replayBufferBytes }
        : {}),
    },
    process.cwd(),
  );
  config.sandbox = options.sandbox;

  const finalized: Array<BridgeEventFor<"run_finalized">> = [];
  const waiters: Array<(event: BridgeEventFor<"run_finalized">) => void> = [];
  const errors: string[] = [];
  const lifecycleRef: { current: LifecycleController | null } = { current: null };
  const run = new LocalRun({
    config,
    env: {},
    beforeShutdown: async (active) => {
      await lifecycleRef.current?.prepareNormalShutdown(active);
    },
  });
  const lifecycle = new LifecycleController({
    run,
    artifactDir,
    inactivityTimeoutMs: options.inactivityTimeoutMs ?? 0,
    settleTimeoutMs: options.settleTimeoutMs ?? 2_000,
    ...(options.cancelSnapshotTimeoutMs !== undefined
      ? { cancelSnapshotTimeoutMs: options.cancelSnapshotTimeoutMs }
      : {}),
    ...(options.startMode !== undefined ? { startMode: options.startMode } : {}),
    ...(options.supervisionPolicy !== undefined
      ? { supervisionPolicy: options.supervisionPolicy }
      : {}),
    env: {},
    onFinalized: (event) => {
      finalized.push(event);
      for (const waiter of waiters.splice(0)) waiter(event);
    },
    onError: (message) => errors.push(message),
  });
  lifecycleRef.current = lifecycle;
  lifecycle.start();

  const waitForFinalized = (timeoutMs = 3_000): Promise<BridgeEventFor<"run_finalized">> => {
    const existing = finalized[0];
    if (existing) return Promise.resolve(existing);
    return new Promise((resolveFinal, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for run_finalized")),
        timeoutMs,
      );
      waiters.push((event) => {
        clearTimeout(timer);
        resolveFinal(event);
      });
    });
  };

  const cleanup = async (): Promise<void> => {
    lifecycle.dispose();
    await run.shutdownDirect().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);
  return {
    run,
    lifecycle,
    targetDir,
    artifactDir,
    finalized,
    waitForFinalized,
    config,
    errors,
    cleanup,
  };
}

function waitForRunEvent(
  run: LocalRun,
  predicate: (event: BridgeEvent) => boolean,
  action: () => Promise<unknown>,
  timeoutMs = 3_000,
): Promise<BridgeEvent> {
  return new Promise<BridgeEvent>((resolveEvent, reject) => {
    let unsubscribe = (): void => undefined;
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error("Timed out waiting for LocalRun event"));
    }, timeoutMs);
    unsubscribe = run.subscribe((event) => {
      if (!predicate(event)) return;
      clearTimeout(timer);
      unsubscribe();
      resolveEvent(event);
    });
    void action().catch((error: unknown) => {
      clearTimeout(timer);
      unsubscribe();
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

describe("runner lifecycle finalization", () => {
  it("classifies normal completion, provider errors, and settle timeouts", () => {
    const baseSnapshot = {
      state: {
        status: "stopped" as const,
        agentActive: false,
        sessionId: "s",
        sessionFile: null,
        model: "fake",
        cwd: "/tmp",
        queue: { steering: [], followUp: [] },
        pendingDialogIds: [],
        lastError: null,
      },
      sessionId: "s",
      messageCount: 1,
      lastAssistant: { text: "done", stopReason: "stop", errorMessage: null },
      messages: [],
    };
    expect(classifyNormalOutcome(baseSnapshot, false)).toMatchObject({
      status: "completed",
      reason: "normal_completion",
      summary: "done",
      error: null,
    });
    expect(
      classifyNormalOutcome(
        {
          ...baseSnapshot,
          lastAssistant: { text: "", stopReason: "error", errorMessage: "Provider exploded" },
        },
        false,
      ),
    ).toMatchObject({ status: "failed", reason: "provider_error", error: "Provider exploded" });
    expect(classifyNormalOutcome(baseSnapshot, true)).toMatchObject({
      status: "failed",
      reason: "settle_timeout",
    });
  });

  it("completes normally after agent_settled, writes redacted artifacts, and preserves untracked files", async () => {
    const harness = createHarness();
    const untrackedPath = join(harness.targetDir, "untracked-fixture.txt");
    writeFileSync(untrackedPath, "keep me");
    const greetingBefore = readFileSync(join(harness.targetDir, "greeting.mjs"), "utf8");

    await harness.run.start();
    const settled = waitForRunEvent(
      harness.run,
      (event) => event.type === "agent_settled",
      () => harness.run.prompt("hello normal"),
    );
    expect((await settled).type).toBe("agent_settled");
    await harness.run.shutdown();
    const event = await harness.lifecycle.finalizeAfterShutdown();
    expect(event?.payload).toMatchObject({
      status: "completed",
      reason: "normal_completion",
    });
    expect(event?.payload.summary).toContain("Hello from fake Pi");
    expect(event?.payload.artifacts.map((artifact) => artifact.path)).toEqual([
      "events.jsonl",
      "run-summary.json",
    ]);
    expect(harness.finalized).toHaveLength(1);
    expect(harness.run.pid).toBeUndefined();
    expect(existsSync(untrackedPath)).toBe(true);
    expect(readFileSync(untrackedPath, "utf8")).toBe("keep me");
    expect(readFileSync(join(harness.targetDir, "greeting.mjs"), "utf8")).toBe(greetingBefore);
    expect(
      existsSync(join(harness.artifactDir, "run-summary.json")),
    ).toBe(true);
  });

  it("reports provider_error on normal shutdown when the last assistant message failed", async () => {
    const harness = createHarness();
    await harness.run.start();
    const settled = waitForRunEvent(
      harness.run,
      (event) => event.type === "agent_settled",
      () => harness.run.prompt("provider-error please"),
    );
    await settled;
    await harness.run.shutdown();
    await harness.lifecycle.finalizeAfterShutdown();
    const event = await harness.waitForFinalized();
    expect(event.payload).toMatchObject({
      status: "failed",
      reason: "provider_error",
      error: "Provider exploded",
    });
    expect(event.payload.artifacts.length).toBeGreaterThan(0);
  });

  it("reports a DNS preflight failure to the console before Pi can start or accept a prompt", async () => {
    let report: DenialListener | undefined;
    const command = vi.fn(() => { throw new Error("unexpected spawn"); });
    const harness = createHarness({
      startMode: "automatic", supervisionPolicy: "factory_v1",
      sandbox: {
        command, close() {}, onDenied(listener) { report = listener; },
        async preflight() {
          report?.("address", "copilot-token: private");
          throw new Error("Sandbox DNS check failed (copilot-token: private)");
        },
      },
    });
    await expect(harness.run.start()).rejects.toThrow("Sandbox DNS check failed");
    expect(command).not.toHaveBeenCalled();
    expect(harness.run.eventsSnapshot()).toContainEqual(expect.objectContaining({
      type: "diagnostic", payload: expect.objectContaining({ message: "Sandbox egress denied (address): copilot-token: private" }),
    }));
    expect((await harness.waitForFinalized()).payload).toMatchObject({
      status: "failed", reason: "provider_error", error: "Sandbox DNS check failed (copilot-token: private)",
    });
    expect(harness.run.pid).toBeUndefined();
    expect(harness.finalized).toHaveLength(1);
  });

  it("finalizes an unexpected Pi exit as failed and leaves no child process", async () => {
    const harness = createHarness();
    await harness.run.start();
    const pid = harness.run.pid;
    expect(pid).toBeDefined();
    await harness.run.prompt("crash now").catch(() => undefined);
    const event = await harness.waitForFinalized(3_000);
    expect(event.payload.status).toBe("failed");
    expect(event.payload.reason).toBe("pi_exit");
    expect(event.payload.error).toContain("Pi process exited unexpectedly");
    expect(harness.run.pid).toBeUndefined();
  });

  it("distinguishes an RPC abort from run finalization and job cancellation", async () => {
    const harness = createHarness();
    await harness.run.start();
    const streaming = waitForRunEvent(
      harness.run,
      (event) => event.type === "assistant_delta",
      () => harness.run.prompt("long stream please"),
    );
    await streaming;
    const settled = waitForRunEvent(
      harness.run,
      (event) => event.type === "agent_settled" && event.payload.aborted === true,
      () => harness.run.abort(true),
    );
    await settled;
    expect(harness.finalized).toHaveLength(0);
    expect(harness.run.getStateSnapshot().status).toBe("ready");
    expect(harness.run.pid).toBeDefined();

    await harness.run.shutdown();
    const event = await harness.lifecycle.finalizeAfterShutdown();
    expect(event?.payload.status).toBe("completed");
    expect(harness.run.pid).toBeUndefined();
  });

  it("fails a clean factory_v1 shutdown with typed workflow_incomplete when gates are unmet", async () => {
    const harness = createHarness({
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
    });
    await harness.run.start();
    const settled = waitForRunEvent(
      harness.run,
      (event) => event.type === "agent_settled",
      () => harness.run.prompt("hello without policy evidence"),
    );
    await settled;
    await harness.run.shutdown();
    const event = await harness.lifecycle.finalizeAfterShutdown();
    expect(event?.payload).toMatchObject({
      status: "failed",
      reason: "workflow_incomplete",
    });
    expect(event?.payload.error).toContain("Factory policy v1 incomplete");
    expect(event?.payload.error).toContain("design_approval");
  });

  it("satisfies factory_v1 completion even after EventLog evicts bootstrap acks and early approvals", async () => {
    const harness = createHarness({
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      replayBufferEvents: 10,
      replayBufferBytes: 4_096,
    });
    const observedAll: BridgeEvent[] = [...harness.run.eventsSnapshot()];
    const handledDialogs = new Set<string>();
    const unsubscribe = harness.run.subscribe((event) => {
      observedAll.push(event);
      if (event.type !== "extension_ui_request" || event.payload.method !== "select") return;
      const requestId = event.payload.requestId;
      if (handledDialogs.has(requestId)) return;
      const title = event.payload.title ?? "";
      if (title.startsWith("Design approval")) {
        handledDialogs.add(requestId);
        void harness.run.dialogResponse(requestId, { value: "Approve design" }).catch(() => undefined);
      } else if (title.startsWith("Plan approval")) {
        handledDialogs.add(requestId);
        void harness.run.dialogResponse(requestId, { value: "Approve plan" }).catch(() => undefined);
      } else if (title.startsWith("Finish approval")) {
        handledDialogs.add(requestId);
        void harness.run
          .dialogResponse(requestId, { value: "Keep branch (no push)" })
          .catch(() => undefined);
      }
    });
    cleanups.push(unsubscribe);

    // Send start and prompt through handleClientMessage so command_ack events are emitted
    // just like automatic bootstrap in production.
    await harness.run.handleClientMessage(
      JSON.stringify({ protocolVersion: 1, commandId: "bootstrap-start", type: "start" }),
    );
    const settled = waitForRunEvent(
      harness.run,
      (event) => event.type === "agent_settled",
      () =>
        harness.run.handleClientMessage(
          JSON.stringify({
            protocolVersion: 1,
            commandId: "bootstrap-prompt",
            type: "prompt",
            message: "factory workflow",
          }),
        ),
      15_000,
    );
    await settled;

    const startAck = observedAll.find(
      (event) => event.type === "command_ack" && event.payload.commandType === "start",
    );
    const designApproval = observedAll.find(
      (event) =>
        event.type === "workflow_report" &&
        event.payload.reportType === "approval" &&
        event.payload.approvalKind === "design",
    );
    expect(startAck).toBeDefined();
    expect(designApproval).toBeDefined();
    expect(harness.run.oldestSequence).not.toBeNull();
    expect(harness.run.oldestSequence!).toBeGreaterThan(designApproval!.sequence);

    await harness.run.shutdown();
    const event = await harness.lifecycle.finalizeAfterShutdown();
    expect(event?.payload).toMatchObject({
      status: "completed",
      reason: "normal_completion",
      finishOption: "keep_branch",
      error: null,
    });
  }, 30_000);

  it("keeps factory_v1 cancellation, provider errors, and timeouts distinct", async () => {
    const providerHarness = createHarness({ supervisionPolicy: "factory_v1" });
    await providerHarness.run.start();
    const providerSettled = waitForRunEvent(
      providerHarness.run,
      (event) => event.type === "agent_settled",
      () => providerHarness.run.prompt("provider-error shutdown"),
    );
    await providerSettled;
    await providerHarness.run.shutdown();
    await providerHarness.lifecycle.finalizeAfterShutdown();
    const providerEvent = await providerHarness.waitForFinalized();
    expect(providerEvent.payload).toMatchObject({
      status: "failed",
      reason: "provider_error",
    });

    const cancelHarness = createHarness({ supervisionPolicy: "factory_v1" });
    await cancelHarness.run.start();
    const streaming = waitForRunEvent(
      cancelHarness.run,
      (event) => event.type === "assistant_delta",
      () => cancelHarness.run.prompt("long stream factory cancel"),
    );
    await streaming;
    const cancelled = await cancelHarness.lifecycle.cancel("SIGTERM");
    expect(cancelled?.payload).toMatchObject({ status: "cancelled", reason: "SIGTERM" });
  });

  it("finalizes inactivity timeouts as failed and shuts Pi down", async () => {
    const harness = createHarness({ inactivityTimeoutMs: 120 });
    await harness.run.start();
    const pid = harness.run.pid;
    expect(pid).toBeDefined();
    const event = await harness.waitForFinalized(3_000);
    expect(event.payload).toMatchObject({
      status: "failed",
      reason: "inactivity_timeout",
    });
    expect(harness.run.pid).toBeUndefined();
  });

  it("cancels an active run with a cancelled outcome and clean Pi shutdown", async () => {
    const harness = createHarness();
    await harness.run.start();
    const streaming = waitForRunEvent(
      harness.run,
      (event) => event.type === "assistant_delta",
      () => harness.run.prompt("long stream cancel"),
    );
    await streaming;
    const event = await harness.lifecycle.cancel("SIGTERM");
    expect(event?.payload).toMatchObject({
      status: "cancelled",
      reason: "SIGTERM",
    });
    expect(harness.run.pid).toBeUndefined();
    const again = await harness.lifecycle.finalizeAfterShutdown();
    expect(again).toBe(event);
    expect(harness.finalized).toHaveLength(1);
  });

  it("bounds snapshot collection during cancellation so slow Pi RPC cannot block finalization", async () => {
    const harness = createHarness({ cancelSnapshotTimeoutMs: 80 });
    await harness.run.start();
    let snapshotCalls = 0;
    harness.run.collectFinalSnapshot = () => {
      snapshotCalls += 1;
      return new Promise(() => {
        // Simulate Pi RPC hanging on SIGINT/SIGTERM during active streaming.
      });
    };
    const startedAt = Date.now();
    const event = await harness.lifecycle.cancel("SIGINT");
    const elapsedMs = Date.now() - startedAt;
    expect(event?.payload).toMatchObject({
      status: "cancelled",
      reason: "SIGINT",
    });
    expect(harness.run.pid).toBeUndefined();
    expect(snapshotCalls).toBe(1);
    expect(elapsedMs).toBeLessThan(1_500);
  });
});
