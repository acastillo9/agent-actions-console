import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  type BridgeEvent,
  type ControlToRunnerFrame,
  type EventPayloads,
  type EventType,
  type RunnerRegistration,
  type RunnerToControlFrame,
} from "@agent-actions-console/protocol";
import {
  ControlPlaneServer,
  createControlPlaneConfig,
  type ControlPlaneConfigInput,
} from "../src/index.js";
import { createTestDatabase, type TestDatabase } from "./db-helper.js";

const OPERATOR_TOKEN = "operator-token-0123456789abcdef";
const RUNNER_TOKEN = "runner-token-0123456789abcdefghij";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

async function startServer(overrides: Partial<ControlPlaneConfigInput> = {}): Promise<{
  server: ControlPlaneServer;
  db: TestDatabase;
  url: string;
  wsUrl: string;
  runnerWsUrl: string;
}> {
  const db = await createTestDatabase();
  cleanups.push(db.cleanup);
  const config = createControlPlaneConfig(
    {
      databaseUrl: db.url,
      operatorToken: OPERATOR_TOKEN,
      runnerToken: RUNNER_TOKEN,
      host: "127.0.0.1",
      port: 0,
      heartbeatIntervalMs: 100,
      runnerOfflineTimeoutMs: 5_000,
      ...overrides,
    },
    process.cwd(),
  );
  const server = new ControlPlaneServer({ config, pool: db.pool });
  cleanups.push(async () => server.close().catch(() => undefined));
  await server.listen();
  return { server, db, url: server.url, wsUrl: server.wsUrl, runnerWsUrl: server.runnerWsUrl };
}

function makeEvent<T extends EventType>(
  runId: string,
  sequence: number,
  type: T,
  payload: EventPayloads[T],
): Extract<BridgeEvent, { type: T }> {
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId,
    sequence,
    timestamp: new Date(1_700_000_000_000 + sequence * 1000).toISOString(),
    type,
    payload,
  } as Extract<BridgeEvent, { type: T }>;
}

interface Waiter<T> {
  predicate: (value: T) => boolean;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class SocketCollector<T> {
  readonly values: T[] = [];
  readonly ws: WebSocket;
  private readonly waiters = new Set<Waiter<T>>();
  readonly closed: Promise<void>;

  constructor(ws: WebSocket) {
    this.ws = ws;
    this.closed = new Promise<void>((resolve) => ws.on("close", () => resolve()));
    ws.on("message", (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        return;
      }
      const value = parsed as T;
      this.values.push(value);
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(value)) {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
          waiter.resolve(value);
        }
      }
    });
    ws.on("error", () => undefined);
  }

  sendJson(value: unknown): void {
    this.ws.send(JSON.stringify(value));
  }

  waitFor(predicate: (value: T) => boolean, timeoutMs = 5_000): Promise<T> {
    const existing = this.values.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise<T>((resolve, reject) => {
      const waiter: Waiter<T> = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(
            new Error(
              `Timed out waiting for frame. Saw: ${this.values
                .map((value) => JSON.stringify(value).slice(0, 180))
                .join(" | ")}`,
            ),
          );
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
    await Promise.race([this.closed, new Promise<void>((resolve) => setTimeout(resolve, 300))]);
  }
}

async function openSocket(url: string, headers: Record<string, string>): Promise<WebSocket> {
  const ws = new WebSocket(url, { headers });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return ws;
}

function registration(runId: string, overrides: Partial<RunnerRegistration> = {}): RunnerRegistration {
  return {
    repository: { owner: "acme", name: "target", id: 42 },
    githubRunId: 1000,
    githubRunAttempt: 1,
    runId,
    ref: "main",
    sha: "a".repeat(40),
    target: "/tmp/target",
    objective: "Implement factory feature",
    model: "fake-model",
    executionMode: "inline",
    ...overrides,
  };
}

interface RunnerClient extends SocketCollector<ControlToRunnerFrame> {
  runId: string;
}

async function connectRunner(
  ctx: { runnerWsUrl: string },
  reg: RunnerRegistration,
): Promise<RunnerClient> {
  const ws = await openSocket(ctx.runnerWsUrl, { Authorization: `Bearer ${RUNNER_TOKEN}` });
  const client = new SocketCollector<ControlToRunnerFrame>(ws) as RunnerClient;
  client.runId = "";
  client.sendJson({
    protocolVersion: PROTOCOL_VERSION,
    type: "runner_register",
    registration: reg,
  } satisfies RunnerToControlFrame);
  const registered = await client.waitFor((frame) => frame.type === "runner_registered");
  if (registered.type !== "runner_registered") throw new Error("missing runner_registered");
  client.runId = registered.runId;
  return client;
}

async function sendRunnerEvent(
  runner: RunnerClient,
  event: BridgeEvent,
): Promise<void> {
  const before = runner.values.filter(
    (frame) => frame.type === "runner_event_ack" && frame.sequence === event.sequence,
  ).length;
  runner.sendJson({
    protocolVersion: PROTOCOL_VERSION,
    type: "runner_event",
    event,
  } satisfies RunnerToControlFrame);
  await runner.waitFor(
    (frame) =>
      frame.type === "runner_event_ack" &&
      frame.sequence === event.sequence &&
      runner.values.filter(
        (candidate) =>
          candidate.type === "runner_event_ack" && candidate.sequence === event.sequence,
      ).length > before,
  );
}

async function fetchJson<T>(
  url: string,
  token: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body: body as T };
}

async function waitForState(
  url: string,
  runId: string,
  bootstrapState: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const detail = await fetchJson<{ run: { bootstrapState: string } }>(
      `${url}/api/runs/${runId}`,
      OPERATOR_TOKEN,
    );
    if (detail.body.run.bootstrapState === bootstrapState) return;
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for bootstrapState=${bootstrapState}, got ${detail.body.run.bootstrapState}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function createPendingRun(
  ctx: { server: ControlPlaneServer; db: TestDatabase },
  options: {
    startMode: "manual" | "automatic";
    supervisionPolicy: "legacy" | "factory_v1";
    githubRunId?: number;
    objective?: string;
    resumeFromRunId?: string;
  },
): Promise<string> {
  const id = randomUUID();
  const run = await ctx.server.runs.create({
    id,
    repository: { owner: "acme", name: "target", id: 42 },
    githubRunId: options.githubRunId ?? 1000,
    githubRunAttempt: 1,
    ref: "main",
    sha: "a".repeat(40),
    target: "/tmp/target",
    objective: options.objective ?? "Implement factory feature",
    model: "fake-model",
    executionMode: "inline",
    status: "runner_connecting",
    ...(options.resumeFromRunId !== undefined
      ? { resumeFromRunId: options.resumeFromRunId }
      : {}),
  });
  await ctx.server.orchestrationRepo.ensure(run.id, {
    startMode: options.startMode,
    supervisionPolicy: options.supervisionPolicy,
    bootstrapState:
      options.resumeFromRunId !== undefined
        ? "skipped_resume"
        : options.startMode === "automatic"
          ? "pending"
          : "not_required",
  });
  return run.id;
}

describe("automatic factory bootstrap and durable orchestration", () => {
  it("sends start then objective exactly once in order and exposes orchestration state", async () => {
    const ctx = await startServer();
    const runId = await createPendingRun(ctx, {
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
    });
    const runner = await connectRunner(
      ctx,
      registration(runId, { startMode: "automatic", supervisionPolicy: "factory_v1" }),
    );
    cleanups.push(() => runner.close());
    await runner.waitFor((frame) => frame.type === "runner_policy");
    const startFrame = await runner.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.type === "start",
    );
    if (startFrame.type !== "runner_command" || startFrame.command.type !== "start") {
      throw new Error("missing start command");
    }
    const startCommandId = startFrame.command.commandId;
    expect(startCommandId).toBe(`bootstrap:start:${runId}`);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(
      runner.values.some(
        (frame) => frame.type === "runner_command" && frame.command.type === "prompt",
      ),
    ).toBe(false);

    await waitForState(ctx.url, runId, "start_sent");
    let detail = await fetchJson<{
      run: {
        startMode: string;
        supervisionPolicy: string;
        bootstrapState: string;
        factoryState: string;
        orchestration: {
          startMode: string;
          supervisionPolicy: string;
          bootstrapState: string;
          bootstrapStartCommandId: string | null;
          bootstrapPromptCommandId: string | null;
          objectiveHash: string | null;
          factoryState: string;
          gates: { bootstrap: string };
        };
      };
    }>(`${ctx.url}/api/runs/${runId}`, OPERATOR_TOKEN);
    expect(detail.body.run).toMatchObject({
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      bootstrapState: "start_sent",
      factoryState: "bootstrapping",
    });
    expect(detail.body.run.orchestration.bootstrapStartCommandId).toBe(startCommandId);
    expect(detail.body.run.orchestration.objectiveHash).toMatch(/^[0-9a-f]{64}$/);

    await sendRunnerEvent(
      runner,
      makeEvent(runId, 1, "run_state", {
        status: "ready",
        agentActive: false,
        sessionId: "s1",
        sessionFile: "/tmp/s1.jsonl",
        model: "fake-model",
        cwd: "/tmp/target",
        queue: { steering: [], followUp: [] },
        pendingDialogIds: [],
        lastError: null,
      }),
    );
    await sendRunnerEvent(
      runner,
      makeEvent(runId, 2, "command_ack", {
        commandId: startCommandId,
        commandType: "start",
        data: { alreadyStarted: false, status: "ready" },
      }),
    );
    const promptFrame = await runner.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.type === "prompt",
    );
    if (promptFrame.type !== "runner_command" || promptFrame.command.type !== "prompt") {
      throw new Error("missing prompt command");
    }
    expect(promptFrame.command.commandId).toBe(`bootstrap:prompt:${runId}`);
    expect(promptFrame.command.message).toBe("Implement factory feature");
    expect(
      runner.values.filter(
        (frame) => frame.type === "runner_command" && frame.command.type === "start",
      ),
    ).toHaveLength(1);
    expect(
      runner.values.filter(
        (frame) => frame.type === "runner_command" && frame.command.type === "prompt",
      ),
    ).toHaveLength(1);

    await waitForState(ctx.url, runId, "prompt_sent");
    detail = await fetchJson(`${ctx.url}/api/runs/${runId}`, OPERATOR_TOKEN);
    expect(detail.body.run).toMatchObject({
      bootstrapState: "prompt_sent",
      factoryState: "bootstrapping",
    });
    expect(detail.body.run.orchestration.bootstrapPromptCommandId).toBe(
      `bootstrap:prompt:${runId}`,
    );

    await sendRunnerEvent(
      runner,
      makeEvent(runId, 3, "command_ack", {
        commandId: `bootstrap:prompt:${runId}`,
        commandType: "prompt",
        data: { disposition: "started" },
      }),
    );
    await waitForState(ctx.url, runId, "prompt_accepted");
    detail = await fetchJson(`${ctx.url}/api/runs/${runId}`, OPERATOR_TOKEN);
    expect(detail.body.run).toMatchObject({
      bootstrapState: "prompt_accepted",
      factoryState: "waiting_for_human_input",
    });
    expect(detail.body.run.orchestration.gates.bootstrap).toBe("satisfied");

    const list = await fetchJson<{
      runs: Array<Record<string, unknown>>;
    }>(`${ctx.url}/api/runs`, OPERATOR_TOKEN);
    expect(list.body.runs[0]).toMatchObject({
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      bootstrapState: "prompt_accepted",
      factoryState: "waiting_for_human_input",
    });
    const commands = await ctx.db.pool.query<{
      command_id: string;
      state: string;
      sender_type: string;
    }>(
      "SELECT command_id, state, sender_type FROM commands WHERE run_id = $1 ORDER BY created_at ASC, command_id ASC",
      [runId],
    );
    expect(commands.rows).toEqual([
      { command_id: `bootstrap:start:${runId}`, state: "completed", sender_type: "system" },
      { command_id: `bootstrap:prompt:${runId}`, state: "completed", sender_type: "system" },
    ]);
  });

  it("redelivers unfinished bootstrap commands on reconnect and never duplicates acknowledged work", async () => {
    const ctx = await startServer();
    const runId = await createPendingRun(ctx, {
      startMode: "automatic",
      supervisionPolicy: "legacy",
      githubRunId: 1002,
    });
    const first = await connectRunner(
      ctx,
      registration(runId, { githubRunId: 1002, startMode: "automatic" }),
    );
    const start = await first.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.type === "start",
    );
    if (start.type !== "runner_command") throw new Error("missing start");
    await first.close();

    // Reconnect after start delivery but before ack: start is redelivered once, no prompt.
    const second = await connectRunner(
      ctx,
      registration(runId, { githubRunId: 1002, startMode: "automatic" }),
    );
    cleanups.push(() => second.close());
    const redeliveredStart = await second.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.commandId === start.command.commandId,
    );
    expect(redeliveredStart.type).toBe("runner_command");
    expect(
      second.values.filter(
        (frame) => frame.type === "runner_command" && frame.command.type === "prompt",
      ),
    ).toHaveLength(0);

    await sendRunnerEvent(
      second,
      makeEvent(runId, 1, "run_state", {
        status: "ready",
        agentActive: false,
        sessionId: "s1",
        sessionFile: "/tmp/s1.jsonl",
        model: "fake-model",
        cwd: "/tmp/target",
        queue: { steering: [], followUp: [] },
        pendingDialogIds: [],
        lastError: null,
      }),
    );
    await sendRunnerEvent(
      second,
      makeEvent(runId, 2, "command_ack", {
        commandId: start.command.commandId,
        commandType: "start",
      }),
    );
    const prompt = await second.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.type === "prompt",
    );
    if (prompt.type !== "runner_command") throw new Error("missing prompt");
    await second.close();

    // Reconnect after prompt delivery but before ack: only prompt redelivered.
    const third = await connectRunner(
      ctx,
      registration(runId, { githubRunId: 1002, startMode: "automatic" }),
    );
    cleanups.push(() => third.close());
    await third.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.commandId === prompt.command.commandId,
    );
    expect(
      third.values.filter(
        (frame) => frame.type === "runner_command" && frame.command.type === "start",
      ),
    ).toHaveLength(0);
    expect(
      third.values.filter(
        (frame) => frame.type === "runner_command" && frame.command.type === "prompt",
      ),
    ).toHaveLength(1);
    await sendRunnerEvent(
      third,
      makeEvent(runId, 3, "command_ack", {
        commandId: prompt.command.commandId,
        commandType: "prompt",
      }),
    );
    await third.close();

    // Reconnect after prompt acknowledgement: no bootstrap commands at all.
    const fourth = await connectRunner(
      ctx,
      registration(runId, { githubRunId: 1002, startMode: "automatic" }),
    );
    cleanups.push(() => fourth.close());
    await fourth.waitFor((frame) => frame.type === "runner_policy");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fourth.values.some((frame) => frame.type === "runner_command")).toBe(false);
  });

  it("surfaces explicit bootstrap failure on start or prompt rejection without retrying", async () => {
    const ctx = await startServer();
    const startRunId = await createPendingRun(ctx, {
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      githubRunId: 1010,
    });
    const startRunner = await connectRunner(
      ctx,
      registration(startRunId, { githubRunId: 1010, startMode: "automatic", supervisionPolicy: "factory_v1" }),
    );
    cleanups.push(() => startRunner.close());
    const startFrame = await startRunner.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.type === "start",
    );
    if (startFrame.type !== "runner_command") throw new Error("missing start");
    await sendRunnerEvent(
      startRunner,
      makeEvent(startRunId, 1, "command_error", {
        commandId: startFrame.command.commandId,
        commandType: "start",
        code: "PI_UNAVAILABLE",
        message: "Pi failed to start",
      }),
    );
    await waitForState(ctx.url, startRunId, "failed");
    let detail = await fetchJson<{
      run: {
        bootstrapState: string;
        bootstrapError: string | null;
        factoryState: string;
        factoryStateReason: string | null;
        orchestration: {
          bootstrapState: string;
          bootstrapError: string | null;
          factoryState: string;
          factoryStateReason: string | null;
          gates: { bootstrap: string };
        };
      };
    }>(`${ctx.url}/api/runs/${startRunId}`, OPERATOR_TOKEN);
    expect(detail.body.run).toMatchObject({
      bootstrapState: "failed",
      bootstrapError: "Pi failed to start",
      factoryState: "failed",
      factoryStateReason: "bootstrap_failed",
    });
    expect(detail.body.run.orchestration.gates.bootstrap).toBe("failed");

    // A later ready state must not create or retry the prompt.
    await sendRunnerEvent(
      startRunner,
      makeEvent(startRunId, 2, "run_state", {
        status: "ready",
        agentActive: false,
        sessionId: "s1",
        sessionFile: "/tmp/s1.jsonl",
        model: "fake-model",
        cwd: "/tmp/target",
        queue: { steering: [], followUp: [] },
        pendingDialogIds: [],
        lastError: null,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(
      startRunner.values.some(
        (frame) => frame.type === "runner_command" && frame.command.type === "prompt",
      ),
    ).toBe(false);

    const promptRunId = await createPendingRun(ctx, {
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      githubRunId: 1011,
      objective: "reject-prompt objective",
    });
    const promptRunner = await connectRunner(
      ctx,
      registration(promptRunId, {
        githubRunId: 1011,
        startMode: "automatic",
        supervisionPolicy: "factory_v1",
        objective: "reject-prompt objective",
      }),
    );
    cleanups.push(() => promptRunner.close());
    const promptStart = await promptRunner.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.type === "start",
    );
    if (promptStart.type !== "runner_command") throw new Error("missing start");
    await sendRunnerEvent(
      promptRunner,
      makeEvent(promptRunId, 1, "run_state", {
        status: "ready",
        agentActive: false,
        sessionId: "s1",
        sessionFile: "/tmp/s1.jsonl",
        model: "fake-model",
        cwd: "/tmp/target",
        queue: { steering: [], followUp: [] },
        pendingDialogIds: [],
        lastError: null,
      }),
    );
    await sendRunnerEvent(
      promptRunner,
      makeEvent(promptRunId, 2, "command_ack", {
        commandId: promptStart.command.commandId,
        commandType: "start",
      }),
    );
    const prompt = await promptRunner.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.type === "prompt",
    );
    if (prompt.type !== "runner_command") throw new Error("missing prompt");
    await sendRunnerEvent(
      promptRunner,
      makeEvent(promptRunId, 3, "command_error", {
        commandId: prompt.command.commandId,
        commandType: "prompt",
        code: "PI_COMMAND_FAILED",
        message: "Objective prompt rejected",
      }),
    );
    await waitForState(ctx.url, promptRunId, "failed");
    detail = await fetchJson(`${ctx.url}/api/runs/${promptRunId}`, OPERATOR_TOKEN);
    expect(detail.body.run).toMatchObject({
      bootstrapState: "failed",
      bootstrapError: "Objective prompt rejected",
      factoryState: "failed",
      factoryStateReason: "bootstrap_failed",
    });
    const promptCommandsBefore = promptRunner.values.filter(
      (frame) => frame.type === "runner_command",
    ).length;
    await sendRunnerEvent(
      promptRunner,
      makeEvent(promptRunId, 4, "run_state", {
        status: "ready",
        agentActive: false,
        sessionId: "s1",
        sessionFile: "/tmp/s1.jsonl",
        model: "fake-model",
        cwd: "/tmp/target",
        queue: { steering: [], followUp: [] },
        pendingDialogIds: [],
        lastError: null,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(
      promptRunner.values.filter((frame) => frame.type === "runner_command").length,
    ).toBe(promptCommandsBefore);
  });

  it("does not bootstrap manual or externally discovered runs by default, and does not replay resume objectives", async () => {
    const ctx = await startServer();
    const manualRunId = await createPendingRun(ctx, {
      startMode: "manual",
      supervisionPolicy: "legacy",
      githubRunId: 1020,
    });
    const manualRunner = await connectRunner(
      ctx,
      registration(manualRunId, { githubRunId: 1020 }),
    );
    cleanups.push(() => manualRunner.close());
    await manualRunner.waitFor((frame) => frame.type === "runner_policy");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(manualRunner.values.some((frame) => frame.type === "runner_command")).toBe(false);
    let detail = await fetchJson<{ run: Record<string, unknown> }>(
      `${ctx.url}/api/runs/${manualRunId}`,
      OPERATOR_TOKEN,
    );
    expect(detail.body.run).toMatchObject({
      startMode: "manual",
      supervisionPolicy: "legacy",
      bootstrapState: "not_required",
      factoryState: "not_applicable",
    });

    // Externally discovered registration with no policy fields defaults manual.
    const externalRunner = await connectRunner(ctx, {
      repository: { owner: "acme", name: "target", id: 42 },
      githubRunId: 1021,
      githubRunAttempt: 1,
      ref: "main",
      sha: "a".repeat(40),
      target: "/tmp/target",
      objective: "Externally discovered objective",
      model: "fake-model",
      executionMode: "inline",
    });
    cleanups.push(() => externalRunner.close());
    await externalRunner.waitFor((frame) => frame.type === "runner_policy");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(externalRunner.values.some((frame) => frame.type === "runner_command")).toBe(false);
    detail = await fetchJson<{ run: Record<string, unknown> }>(
      `${ctx.url}/api/runs/${externalRunner.runId}`,
      OPERATOR_TOKEN,
    );
    expect(detail.body.run).toMatchObject({
      startMode: "manual",
      supervisionPolicy: "legacy",
      bootstrapState: "not_required",
    });

    // Resume run with automatic policy explicitly set still never bootstraps.
    const resumeRunId = await createPendingRun(ctx, {
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      githubRunId: 1022,
      resumeFromRunId: manualRunId,
    });
    const resumeRunner = await connectRunner(
      ctx,
      registration(resumeRunId, {
        githubRunId: 1022,
        startMode: "automatic",
        supervisionPolicy: "factory_v1",
      }),
    );
    cleanups.push(() => resumeRunner.close());
    await resumeRunner.waitFor((frame) => frame.type === "runner_policy");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(resumeRunner.values.some((frame) => frame.type === "runner_command")).toBe(false);
    detail = await fetchJson<{ run: Record<string, unknown> }>(
      `${ctx.url}/api/runs/${resumeRunId}`,
      OPERATOR_TOKEN,
    );
    expect(detail.body.run).toMatchObject({
      bootstrapState: "skipped_resume",
    });
  });

  it("reconstructs durable bootstrap progress after a control-plane restart", async () => {
    const ctx = await startServer();
    const runId = await createPendingRun(ctx, {
      startMode: "automatic",
      supervisionPolicy: "legacy",
      githubRunId: 1030,
    });
    const runner = await connectRunner(
      ctx,
      registration(runId, { githubRunId: 1030, startMode: "automatic" }),
    );
    const start = await runner.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.type === "start",
    );
    if (start.type !== "runner_command") throw new Error("missing start");
    await sendRunnerEvent(
      runner,
      makeEvent(runId, 1, "run_state", {
        status: "ready",
        agentActive: false,
        sessionId: "s1",
        sessionFile: "/tmp/s1.jsonl",
        model: "fake-model",
        cwd: "/tmp/target",
        queue: { steering: [], followUp: [] },
        pendingDialogIds: [],
        lastError: null,
      }),
    );
    await sendRunnerEvent(
      runner,
      makeEvent(runId, 2, "command_ack", {
        commandId: start.command.commandId,
        commandType: "start",
      }),
    );
    const prompt = await runner.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.type === "prompt",
    );
    if (prompt.type !== "runner_command") throw new Error("missing prompt");
    await runner.close();
    await ctx.server.close();

    const restartedConfig = createControlPlaneConfig(
      {
        databaseUrl: ctx.db.url,
        operatorToken: OPERATOR_TOKEN,
        runnerToken: RUNNER_TOKEN,
        host: "127.0.0.1",
        port: 0,
        heartbeatIntervalMs: 100,
        runnerOfflineTimeoutMs: 5_000,
      },
      process.cwd(),
    );
    const restarted = new ControlPlaneServer({ config: restartedConfig, pool: ctx.db.pool });
    cleanups.push(async () => restarted.close().catch(() => undefined));
    await restarted.listen();
    const restartedCtx = {
      server: restarted,
      db: ctx.db,
      url: restarted.url,
      wsUrl: restarted.wsUrl,
      runnerWsUrl: restarted.runnerWsUrl,
    };
    const reconnected = await connectRunner(
      restartedCtx,
      registration(runId, { githubRunId: 1030, startMode: "automatic" }),
    );
    cleanups.push(() => reconnected.close());
    await reconnected.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.commandId === prompt.command.commandId,
    );
    expect(
      reconnected.values.filter(
        (frame) => frame.type === "runner_command" && frame.command.type === "start",
      ),
    ).toHaveLength(0);
    await sendRunnerEvent(
      reconnected,
      makeEvent(runId, 3, "command_ack", {
        commandId: prompt.command.commandId,
        commandType: "prompt",
      }),
    );
    await waitForState(restartedCtx.url, runId, "prompt_accepted");
    const detail = await fetchJson<{
      run: { bootstrapState: string; orchestration: { bootstrapState: string } };
    }>(`${restartedCtx.url}/api/runs/${runId}`, OPERATOR_TOKEN);
    expect(detail.body.run).toMatchObject({
      bootstrapState: "prompt_accepted",
      orchestration: { bootstrapState: "prompt_accepted" },
    });
  });

  it("normalizes factory finalization against durable gates and records authorized verification exceptions", async () => {
    const ctx = await startServer();
    const runId = await createPendingRun(ctx, {
      startMode: "manual",
      supervisionPolicy: "factory_v1",
      githubRunId: 1040,
    });
    const runner = await connectRunner(
      ctx,
      registration(runId, {
        githubRunId: 1040,
        supervisionPolicy: "factory_v1",
      }),
    );
    cleanups.push(() => runner.close());
    await runner.waitFor((frame) => frame.type === "runner_policy");
    await sendRunnerEvent(
      runner,
      makeEvent(runId, 1, "run_state", {
        status: "ready",
        agentActive: false,
        sessionId: "s1",
        sessionFile: "/tmp/s1.jsonl",
        model: "fake-model",
        cwd: "/tmp/target",
        queue: { steering: [], followUp: [] },
        pendingDialogIds: [],
        lastError: null,
      }),
    );
    const finalized = await (async () => {
      const event = makeEvent(runId, 2, "run_finalized", {
        status: "completed",
        reason: "normal_completion",
        summary: "claimed done",
        branch: null,
        pullRequest: null,
        artifacts: [],
        error: null,
      });
      runner.sendJson({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_event",
        event,
      } satisfies RunnerToControlFrame);
      await runner.waitFor(
        (frame) => frame.type === "runner_event_ack" && frame.sequence === event.sequence,
      );
      return fetchJson<{
        run: {
          status: string;
          result: { status: string; reason: string; error: string | null } | null;
          orchestration: { factoryState: string; gates: { finish: string } };
        };
      }>(`${ctx.url}/api/runs/${runId}`, OPERATOR_TOKEN);
    })();
    expect(finalized.body.run.status).toBe("failed");
    expect(finalized.body.run.result).toMatchObject({
      status: "failed",
      reason: "workflow_incomplete",
    });
    expect(finalized.body.run.result?.error).toContain("Factory policy v1 incomplete");

    const exceptionRunId = await createPendingRun(ctx, {
      startMode: "manual",
      supervisionPolicy: "factory_v1",
      githubRunId: 1041,
    });
    const exceptionRunner = await connectRunner(
      ctx,
      registration(exceptionRunId, {
        githubRunId: 1041,
        supervisionPolicy: "factory_v1",
      }),
    );
    cleanups.push(() => exceptionRunner.close());
    await exceptionRunner.waitFor((frame) => frame.type === "runner_policy");
    const invalid = await fetchJson(`${ctx.url}/api/runs/${exceptionRunId}/verification-exception`, OPERATOR_TOKEN, {
      method: "POST",
      body: JSON.stringify({ reason: "" }),
    });
    expect(invalid.status).toBe(400);
    const recorded = await fetchJson<{
      run: { orchestration: { gates: { verification: string }; verificationException: { reason: string } | null } };
      exception: { reason: string; actorRole: string };
    }>(`${ctx.url}/api/runs/${exceptionRunId}/verification-exception`, OPERATOR_TOKEN, {
      method: "POST",
      body: JSON.stringify({ reason: "Maintainer approved flaky test exception" }),
    });
    expect(recorded.status).toBe(200);
    expect(recorded.body.exception).toMatchObject({
      reason: "Maintainer approved flaky test exception",
      actorRole: "admin",
    });
    expect(recorded.body.run.orchestration.gates.verification).toBe("exception");
    expect(recorded.body.run.orchestration.verificationException?.reason).toBe(
      "Maintainer approved flaky test exception",
    );
    const policy = await exceptionRunner.waitFor(
      (frame) =>
        frame.type === "runner_policy" && frame.policy.verificationException !== null,
    );
    if (policy.type !== "runner_policy") throw new Error("missing policy update");
    expect(policy.policy.verificationException?.reason).toBe(
      "Maintainer approved flaky test exception",
    );
  });
});
