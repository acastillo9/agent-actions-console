import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  type AcceptedFinalOutcome,
  type BridgeEventFor,
  type BrowserCommand,
  type ControlToRunnerFrame,
  type RunnerToControlFrame,
} from "@agent-actions-console/protocol";
import {
  createBridgeConfig,
  createRemoteConfig,
  RemoteRunner,
} from "../../src/index.js";

const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const fakePi = join(ROOT, "tests/fixtures/fake-pi.ts");
const targetRepo = join(ROOT, "tests/fixtures/target-repo");
const TOKEN = "runner-token-0123456789abcdefghij";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await Promise.resolve(cleanup()).catch(() => undefined);
  }
});

function acceptedOutcome(
  runId: string,
  overrides: Partial<AcceptedFinalOutcome> = {},
): AcceptedFinalOutcome {
  return {
    runId,
    status: "completed",
    reason: "normal_completion",
    summary: "accepted by control plane",
    branch: null,
    commit: null,
    pullRequest: null,
    error: null,
    finishOption: "keep_branch",
    publicationReceipt: null,
    ...overrides,
  };
}

type FinalAction =
  | {
      kind: "accepted";
      build: (
        event: BridgeEventFor<"run_finalized">,
        runId: string,
        connection: number,
      ) => AcceptedFinalOutcome;
    }
  | { kind: "missing_outcome" }
  | { kind: "malformed" }
  | { kind: "mismatch_run" }
  | { kind: "mismatch_sequence" }
  | { kind: "no_ack" }
  | { kind: "drop_then_ack_on_retry" };

interface FakeControlPlane {
  url: string;
  finalEvents: BridgeEventFor<"run_finalized">[];
  registrations: Array<{ connection: number; lastAckedSequence?: number }>;
  connections: () => number;
  sendCommand: (command: BrowserCommand) => boolean;
}

async function startFakeControlPlane(options: {
  runId: string;
  action: FinalAction;
  promptMessage?: string;
}): Promise<FakeControlPlane> {
  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    path: "/runner",
  });
  const action = options.action;
  await new Promise<void>((resolveListen, reject) => {
    wss.once("listening", () => resolveListen());
    wss.once("error", reject);
  });
  let connectionCount = 0;
  let latestSocket: WebSocket | null = null;
  let finalSequence: number | null = null;
  let droppedOnce = false;
  const finalEvents: BridgeEventFor<"run_finalized">[] = [];
  const registrations: FakeControlPlane["registrations"] = [];

  const send = (socket: WebSocket, frame: ControlToRunnerFrame): void => {
    if (socket.readyState === 1) {
      socket.send(JSON.stringify(frame));
    }
  };

  wss.on("connection", (socket) => {
    latestSocket = socket;
    connectionCount += 1;
    const connection = connectionCount;
    socket.on("error", () => undefined);
    socket.on("message", (data) => {
      let frame: RunnerToControlFrame;
      try {
        frame = JSON.parse(data.toString()) as RunnerToControlFrame;
      } catch {
        return;
      }
      if (frame.type === "runner_register") {
        registrations.push({
          connection,
          ...(frame.registration.lastAckedSequence !== undefined
            ? { lastAckedSequence: frame.registration.lastAckedSequence }
            : {}),
        });
        const lastPersisted =
          action.kind === "drop_then_ack_on_retry" && connection > 1 && finalSequence !== null
            ? finalSequence
            : 0;
        send(socket, {
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_registered",
          runId: options.runId,
          lastPersistedSequence: lastPersisted,
          heartbeatIntervalMs: 1_000,
        });
        return;
      }
      if (frame.type === "runner_heartbeat") {
        send(socket, { protocolVersion: PROTOCOL_VERSION, type: "runner_heartbeat_ack" });
        return;
      }
      if (frame.type !== "runner_event") return;
      const event = frame.event;
      if (event.type === "run_state" || event.type === "command_ack") {
        send(socket, {
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_event_ack",
          sequence: event.sequence,
        });
      } else if (event.type !== "run_finalized") {
        send(socket, {
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_event_ack",
          sequence: event.sequence,
        });
      }
      if (
        event.type === "command_ack" &&
        event.payload.commandType === "start" &&
        event.payload.commandId === "start-1"
      ) {
        send(socket, {
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_command",
          command: {
            protocolVersion: PROTOCOL_VERSION,
            commandId: "prompt-1",
            type: "prompt",
            message: options.promptMessage ?? "hello",
          },
        });
      }
      if (event.type === "agent_settled" && event.payload.aborted === false) {
        send(socket, {
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_command",
          command: {
            protocolVersion: PROTOCOL_VERSION,
            commandId: "shutdown-1",
            type: "shutdown",
          },
        });
      }
      if (event.type !== "run_finalized") return;
      finalSequence = event.sequence;
      finalEvents.push(event);
      if (action.kind === "no_ack") return;
      if (action.kind === "missing_outcome") {
        send(socket, {
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_event_ack",
          sequence: event.sequence,
        });
        return;
      }
      if (action.kind === "malformed") {
        socket.send(
          JSON.stringify({
            protocolVersion: PROTOCOL_VERSION,
            type: "runner_event_ack",
            sequence: event.sequence,
            acceptedOutcome: { ...acceptedOutcome(options.runId), status: "invalid_status" },
          }),
        );
        return;
      }
      if (action.kind === "mismatch_run") {
        send(socket, {
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_event_ack",
          sequence: event.sequence,
          acceptedOutcome: acceptedOutcome(randomUUID()),
        });
        return;
      }
      if (action.kind === "mismatch_sequence") {
        send(socket, {
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_event_ack",
          sequence: event.sequence + 10,
          acceptedOutcome: acceptedOutcome(options.runId),
        });
        return;
      }
      if (action.kind === "drop_then_ack_on_retry" && !droppedOnce) {
        droppedOnce = true;
        socket.close();
        return;
      }
      if (action.kind !== "accepted" && action.kind !== "drop_then_ack_on_retry") return;
      send(socket, {
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_event_ack",
        sequence: event.sequence,
        acceptedOutcome:
          action.kind === "accepted"
            ? action.build(event, options.runId, connection)
            : acceptedOutcome(options.runId),
      });
    });
  });

  const address = wss.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const close = async (): Promise<void> => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
  };
  cleanups.push(close);
  return {
    url: `ws://127.0.0.1:${port}/runner`,
    finalEvents,
    registrations,
    connections: () => connectionCount,
    sendCommand: (command) => {
      if (latestSocket === null || latestSocket.readyState !== 1) return false;
      send(latestSocket, {
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_command",
        command,
      });
      return true;
    },
  };
}

interface RunnerCaseResult {
  exitCode: number;
  logs: string[];
  summary: Record<string, unknown>;
  eventsText: string;
  fake: FakeControlPlane;
}

async function runFinalizationCase(input: {
  action: FinalAction;
  supervisionPolicy?: "legacy" | "factory_v1";
  finalAckTimeoutMs?: number;
}): Promise<RunnerCaseResult> {
  const tempDir = mkdtempSync(join(tmpdir(), "aac-runner-final-"));
  const targetDir = join(tempDir, "target");
  cpSync(targetRepo, targetDir, { recursive: true });
  const artifactDir = join(tempDir, "artifacts");
  const runId = randomUUID();
  const fake = await startFakeControlPlane({ runId, action: input.action });
  const bridgeConfig = createBridgeConfig(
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
    },
    ROOT,
  );
  const remoteConfig = createRemoteConfig(
    {
      controlPlaneUrl: `http://127.0.0.1:${new URL(fake.url).port}`,
      repositoryOwner: "acme",
      repositoryName: "target",
      repositoryId: 42,
      githubRunId: 6000,
      githubRunAttempt: 1,
      ref: "main",
      sha: "a".repeat(40),
      target: targetDir,
      model: "fake-model",
      executionMode: "inline",
      startMode: "manual",
      supervisionPolicy: input.supervisionPolicy ?? "legacy",
      artifactDir,
      inactivityTimeoutMs: 0,
      finalAckTimeoutMs: input.finalAckTimeoutMs ?? 1_000,
      settleTimeoutMs: 2_000,
      heartbeatIntervalMs: 5_000,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 50,
    },
    { CONTROL_PLANE_RUNNER_TOKEN: TOKEN },
    ROOT,
  );
  const logs: string[] = [];
  const runner = new RemoteRunner({
    bridgeConfig,
    remoteConfig,
    env: {},
    onLog: (line) => logs.push(line),
  });
  cleanups.push(async () => {
    await Promise.race([
      runner.cancel("cleanup").catch(() => undefined),
      new Promise<void>((resolveWait) => setTimeout(resolveWait, 500)),
    ]);
    rmSync(tempDir, { recursive: true, force: true });
  });
  runner.start();
  const deadline = Date.now() + 5_000;
  while (runner.currentRunId !== runId) {
    if (Date.now() > deadline) throw new Error("runner did not register");
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));
  }
  let sent = false;
  while (!sent) {
    if (Date.now() > deadline) throw new Error("runner socket was not ready");
    sent = fake.sendCommand({
      protocolVersion: PROTOCOL_VERSION,
      commandId: "start-1",
      type: "start",
    });
    if (!sent) await new Promise((resolveTick) => setTimeout(resolveTick, 10));
  }
  const result = await Promise.race([
    runner.stopped,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`runner did not stop; logs=${logs.join(" | ")}`)), 12_000),
    ),
  ]);
  const summary = JSON.parse(
    readFileSync(join(artifactDir, "run-summary.json"), "utf8"),
  ) as Record<string, unknown>;
  const eventsText = readFileSync(join(artifactDir, "events.jsonl"), "utf8");
  return { exitCode: result.exitCode, logs, summary, eventsText, fake };
}

describe("runner accepted final outcome acknowledgement", () => {
  it("exits 0 and rewrites summary when a local recoverable failure is accepted as completed", async () => {
    const result = await runFinalizationCase({
      supervisionPolicy: "factory_v1",
      action: {
        kind: "accepted",
        build: (_event, runId) =>
          acceptedOutcome(runId, {
            summary: "accepted completion",
            finishOption: "keep_branch",
          }),
      },
    });
    expect(result.exitCode).toBe(0);
    expect(result.logs.join("\n")).toContain("Run finalized (completed)");
    expect(result.logs.join("\n")).not.toContain("Run finalized (failed)");
    expect(result.summary).toMatchObject({
      status: "completed",
      reason: "normal_completion",
      finishOption: "keep_branch",
      attemptedOutcome: {
        status: "failed",
        reason: "workflow_incomplete",
      },
      acceptedOutcome: {
        status: "completed",
        reason: "normal_completion",
        finishOption: "keep_branch",
      },
    });
    expect(result.eventsText).toContain('"type":"run_finalized"');
    expect(result.eventsText).toContain('"status":"failed"');
    expect(result.fake.finalEvents).toHaveLength(1);
  });

  it("exits 1 and reflects the accepted failed outcome even when the local attempt completed", async () => {
    const result = await runFinalizationCase({
      supervisionPolicy: "legacy",
      action: {
        kind: "accepted",
        build: (_event, runId) =>
          acceptedOutcome(runId, {
            status: "failed",
            reason: "workflow_incomplete",
            error: "durable host gates incomplete",
            finishOption: null,
          }),
      },
    });
    expect(result.exitCode).toBe(1);
    expect(result.logs.join("\n")).toContain("Run finalized (failed)");
    expect(result.summary).toMatchObject({
      status: "failed",
      reason: "workflow_incomplete",
      error: "durable host gates incomplete",
      attemptedOutcome: {
        status: "completed",
        reason: "normal_completion",
      },
      acceptedOutcome: {
        status: "failed",
        reason: "workflow_incomplete",
      },
    });
  });

  it("fails closed with exit 1 for missing, malformed, mismatched, or timed-out acknowledgments", async () => {
    const cases: Array<{ name: string; action: FinalAction; timeoutMs?: number }> = [
      { name: "missing accepted outcome", action: { kind: "missing_outcome" } },
      { name: "malformed accepted outcome", action: { kind: "malformed" } },
      { name: "mismatched run", action: { kind: "mismatch_run" } },
      { name: "mismatched sequence", action: { kind: "mismatch_sequence" } },
      { name: "absent acknowledgment timeout", action: { kind: "no_ack" }, timeoutMs: 150 },
    ];
    for (const testCase of cases) {
      const result = await runFinalizationCase({
        supervisionPolicy: "legacy",
        action: testCase.action,
        finalAckTimeoutMs: testCase.timeoutMs ?? 1_000,
      });
      expect(result.exitCode, testCase.name).toBe(1);
      expect(result.logs.join("\n"), testCase.name).not.toContain("Run finalized (completed)");
      expect(result.summary.status, testCase.name).toBe("completed");
      expect(result.summary.acceptedOutcome, testCase.name).toBeUndefined();
    }
  });

  it("reconnects after an uncertain final acknowledgment and exits from the canonical outcome", async () => {
    const result = await runFinalizationCase({
      supervisionPolicy: "factory_v1",
      action: { kind: "drop_then_ack_on_retry" },
    });
    expect(result.exitCode).toBe(0);
    expect(result.logs.join("\n")).toContain("Run finalized (completed)");
    expect(result.fake.connections()).toBeGreaterThanOrEqual(2);
    expect(result.fake.finalEvents).toHaveLength(2);
    expect(result.fake.finalEvents[0]?.sequence).toBe(result.fake.finalEvents[1]?.sequence);
    expect(result.fake.registrations[1]?.lastAckedSequence).toBe(
      (result.fake.finalEvents[0]?.sequence ?? 0) - 1,
    );
    expect(result.summary).toMatchObject({
      status: "completed",
      acceptedOutcome: {
        status: "completed",
        reason: "normal_completion",
      },
    });
  });
});
