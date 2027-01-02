import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  type BridgeEvent,
  type ControlToRunnerFrame,
  type EventPayloads,
  type EventType,
  type RunFinalizedPayload,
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
    supervisionPolicy: "legacy" | "factory_v1" | "factory_pr_followup_v1";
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
  it("checks the correlated child before binding and sends its target before bootstrap", async () => {
    const app = (appId: string) => ({
      appId, apiBaseUrl: "http://127.0.0.1:1",
      privateKeyPem: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
        .export({ type: "pkcs8", format: "pem" }).toString(),
    });
    const repository = { owner: "acme", name: "target", id: 42 };
    const ctx = await startServer({
      allowedRepositories: [repository], allowedModels: ["fake-model"], heartbeatIntervalMs: 5_000,
      githubApp: app("100"), githubPublisher: app("101"), publishingEnabled: true,
      artifactEncryptionKey: randomBytes(32).toString("base64"),
      githubFeedback: { repositories: [repository], webhookSecret: "dedicated-iteration-test-secret-012345" },
    });
    const { server } = ctx;
    const parent = await server.runs.create({ id: randomUUID(), repository, ref: "main", sha: "a".repeat(40) });
    const base = {
      repository, runId: parent.id, branch: "feature/demo", baseRef: "refs/heads/main", baseSha: parent.sha,
      headSha: "b".repeat(40), candidateHash: "a".repeat(64), idempotencyKey: "b".repeat(64),
    };
    const request = await server.publications.repo.create({ ...base, state: "verified", publishable: true });
    const receipt = await server.publications.repo.insertReceipt({
      ...base, prNumber: 7, prUrl: "https://github.com/acme/target/pull/7", requestId: request.id,
      verifiedAt: new Date().toISOString(), previousReceiptId: null,
    });
    await ctx.db.pool.query("UPDATE runs SET status = 'completed', ended_at = now() WHERE id = $1", [parent.id]);
    const child = await server.runs.create({
      id: randomUUID(), repository, ref: receipt.headSha, sha: receipt.headSha, model: "fake-model",
      executionMode: "inline", objective: "host-built objective", dispatchRequestId: randomUUID(), dispatchState: "dispatched",
    });
    await ctx.db.pool.query(
      `UPDATE runs SET parent_run_id = $2, publication_receipt_id = $3, feedback_trigger = 'manual',
        feedback_source_key = 'manual-1', feedback_actor_id = '123' WHERE id = $1`,
      [child.id, parent.id, receipt.receiptId],
    );
    await server.orchestrationRepo.ensure(child.id, { startMode: "automatic", supervisionPolicy: "factory_pr_followup_v1" });
    const transport = registration(child.id, {
      controlPlaneRunId: child.id, ref: child.ref, sha: child.sha, startMode: "automatic",
      supervisionPolicy: "factory_v1", objective: "placeholder",
    });
    for (const override of [
      { controlPlaneRunId: undefined }, { sha: parent.sha }, { ref: "main" }, { startMode: "manual" }, { supervisionPolicy: "legacy" },
      { model: "other" }, { executionMode: "subagent" }, { supervisionPolicy: "factory_pr_followup_v1" },
    ]) {
      const ws = await openSocket(ctx.runnerWsUrl, { Authorization: `Bearer ${RUNNER_TOKEN}` });
      const rejected = new SocketCollector<ControlToRunnerFrame>(ws);
      rejected.sendJson({ protocolVersion: PROTOCOL_VERSION, type: "runner_register", registration: { ...transport, ...override } });
      await rejected.waitFor((frame) => frame.type === "runner_error");
      await rejected.close();
      expect(await server.runs.findById(child.id)).toMatchObject({ githubRunId: null, sha: receipt.headSha });
    }
    const runner = await connectRunner(ctx, transport);
    cleanups.push(() => runner.close());
    expect(runner.values[0]).toMatchObject({
      type: "runner_registered", publicationPolicy: { hosted: true, followup: {
        parentRunId: parent.id, publicationReceiptId: receipt.receiptId, priorHeadSha: receipt.headSha, branch: base.branch,
      } },
    });
    expect(await runner.waitFor((frame) => frame.type === "runner_policy")).toMatchObject({
      policy: { supervisionPolicy: "factory_pr_followup_v1" },
    });
    expect((await server.runs.findById(child.id))?.objective).toBe("host-built objective");
    const { followup } = await server.publications.policyForRun(child.id);
    if (!followup) throw new Error("missing registered target");
    const candidate = {
      schemaVersion: 1 as const, runId: child.id, repository, baseRef: base.baseRef, baseSha: base.baseSha,
      branch: base.branch, headSha: "c".repeat(40), cleanTree: true, protectedPaths: [],
      diff: {
        files: [{ path: "fix.txt", status: "A" as const, additions: 1, deletions: 0 }],
        fileCount: 1, additions: 1, deletions: 0, preview: "fix", previewTruncated: false,
      },
      capturedAt: new Date().toISOString(),
    };
    for (const invalid of [candidate, { ...candidate, followup: { ...followup, prNumber: 8 } }]) {
      const { snapshot } = await server.publications.createCandidateForRun(child, { candidate: invalid });
      expect(snapshot).toMatchObject({ publishable: false, failure: { code: "candidate_invalid" } });
    }
    const { snapshot } = await server.publications.createCandidateForRun(child, { candidate: { ...candidate, followup } });
    expect(snapshot).toMatchObject({ publishable: true, state: "awaiting_approval", candidate: { followup } });
  });

  it("sends start then objective exactly once in order and exposes orchestration state", async () => {
    const ctx = await startServer();
    const runId = await createPendingRun(ctx, {
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
    });
    let detail = await fetchJson<{
      run: {
        startMode: string;
        supervisionPolicy: string;
        bootstrapState: string;
        factoryState: string;
        factoryStateReason: string | null;
        orchestration: {
          startMode: string;
          supervisionPolicy: string;
          bootstrapState: string;
          bootstrapStartCommandId: string | null;
          bootstrapPromptCommandId: string | null;
          objectiveHash: string | null;
          factoryState: string;
          factoryStateReason: string | null;
          gates: { bootstrap: string };
        };
      };
    }>(`${ctx.url}/api/runs/${runId}`, OPERATOR_TOKEN);
    expect(detail.body.run).toMatchObject({
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      bootstrapState: "pending",
      factoryState: "bootstrapping",
      factoryStateReason: "bootstrap_pending",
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
    detail = await fetchJson(`${ctx.url}/api/runs/${runId}`, OPERATOR_TOKEN);
    expect(detail.body.run).toMatchObject({
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      bootstrapState: "start_sent",
      factoryState: "bootstrapping",
      factoryStateReason: "bootstrap_start_sent",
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
      factoryStateReason: "bootstrap_prompt_sent",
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

  it("persists bootstrapState and factoryState atomically across initial creation and bootstrap transitions", async () => {
    const ctx = await startServer();
    const autoFactoryRunId = await createPendingRun(ctx, {
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      githubRunId: 1001,
    });
    const manualFactoryRunId = await createPendingRun(ctx, {
      startMode: "manual",
      supervisionPolicy: "factory_v1",
      githubRunId: 1002,
    });
    const resumeFactoryRunId = await createPendingRun(ctx, {
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      githubRunId: 1003,
      resumeFromRunId: manualFactoryRunId,
    });
    const autoLegacyRunId = await createPendingRun(ctx, {
      startMode: "automatic",
      supervisionPolicy: "legacy",
      githubRunId: 1004,
    });

    expect(await ctx.server.orchestrationRepo.findByRunId(autoFactoryRunId)).toMatchObject({
      bootstrapState: "pending",
      factoryState: "bootstrapping",
      factoryStateReason: "bootstrap_pending",
    });
    expect(await ctx.server.orchestrationRepo.findByRunId(manualFactoryRunId)).toMatchObject({
      bootstrapState: "not_required",
      factoryState: "active",
      factoryStateReason: null,
    });
    expect(await ctx.server.orchestrationRepo.findByRunId(resumeFactoryRunId)).toMatchObject({
      bootstrapState: "skipped_resume",
      factoryState: "active",
      factoryStateReason: null,
    });
    expect(await ctx.server.orchestrationRepo.findByRunId(autoLegacyRunId)).toMatchObject({
      bootstrapState: "pending",
      factoryState: "not_applicable",
      factoryStateReason: null,
    });

    const persistedSnapshots: Array<{
      bootstrapState: string;
      factoryState: string;
      factoryStateReason: string | null;
    }> = [];
    const originalUpdate = ctx.server.orchestrationRepo.update.bind(ctx.server.orchestrationRepo);
    ctx.server.orchestrationRepo.update = async (id, patch, queryable) => {
      const updated = await originalUpdate(id, patch, queryable);
      if (id === autoFactoryRunId) {
        persistedSnapshots.push({
          bootstrapState: updated.bootstrapState,
          factoryState: updated.factoryState,
          factoryStateReason: updated.factoryStateReason,
        });
      }
      return updated;
    };

    const runner = await connectRunner(
      ctx,
      registration(autoFactoryRunId, {
        githubRunId: 1001,
        startMode: "automatic",
        supervisionPolicy: "factory_v1",
      }),
    );
    cleanups.push(() => runner.close());
    const startFrame = await runner.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.type === "start",
    );
    if (startFrame.type !== "runner_command") throw new Error("missing start");
    await waitForState(ctx.url, autoFactoryRunId, "start_sent");

    await sendRunnerEvent(
      runner,
      makeEvent(autoFactoryRunId, 1, "run_state", {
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
      makeEvent(autoFactoryRunId, 2, "command_ack", {
        commandId: startFrame.command.commandId,
        commandType: "start",
      }),
    );
    const promptFrame = await runner.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.type === "prompt",
    );
    if (promptFrame.type !== "runner_command") throw new Error("missing prompt");
    await waitForState(ctx.url, autoFactoryRunId, "prompt_sent");

    await sendRunnerEvent(
      runner,
      makeEvent(autoFactoryRunId, 3, "command_ack", {
        commandId: promptFrame.command.commandId,
        commandType: "prompt",
      }),
    );
    await waitForState(ctx.url, autoFactoryRunId, "prompt_accepted");

    expect(persistedSnapshots.map((snapshot) => snapshot.bootstrapState)).toEqual(
      expect.arrayContaining(["start_sent", "prompt_sent", "prompt_accepted"]),
    );
    for (const snapshot of persistedSnapshots) {
      if (snapshot.bootstrapState === "prompt_accepted") {
        expect(snapshot.factoryState).toBe("waiting_for_human_input");
      } else {
        expect(snapshot.factoryState).toBe("bootstrapping");
        expect(snapshot.factoryStateReason).toBe(`bootstrap_${snapshot.bootstrapState}`);
      }
    }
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

  it("never duplicates bootstrap start or sends commands before registration completes under concurrent reconciliation", async () => {
    const ctx = await startServer({ heartbeatIntervalMs: 25 });
    for (let i = 0; i < 4; i += 1) {
      const runId = await createPendingRun(ctx, {
        startMode: "automatic",
        supervisionPolicy: "factory_v1",
        githubRunId: 1200 + i,
      });
      const ws = await openSocket(ctx.runnerWsUrl, { Authorization: `Bearer ${RUNNER_TOKEN}` });
      const runner = new SocketCollector<ControlToRunnerFrame>(ws) as RunnerClient;
      runner.runId = "";
      cleanups.push(() => runner.close());

      // Fire aggressive maintenance reconciliations while runner registration is in flight.
      const reconcileBurst = (async () => {
        for (let tick = 0; tick < 10; tick += 1) {
          await ctx.server.orchestration.reconcileActiveAutomaticRuns();
        }
      })();
      runner.sendJson({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_register",
        registration: registration(runId, {
          githubRunId: 1200 + i,
          startMode: "automatic",
          supervisionPolicy: "factory_v1",
        }),
      } satisfies RunnerToControlFrame);

      await runner.waitFor((frame) => frame.type === "runner_registered");
      await runner.waitFor((frame) => frame.type === "runner_policy");
      await runner.waitFor(
        (frame) => frame.type === "runner_command" && frame.command.type === "start",
      );
      await reconcileBurst;
      await new Promise((resolve) => setTimeout(resolve, 80));

      const startCommands = runner.values.filter(
        (frame) => frame.type === "runner_command" && frame.command.type === "start",
      );
      expect(startCommands).toHaveLength(1);
      const registeredIdx = runner.values.findIndex((frame) => frame.type === "runner_registered");
      const policyIdx = runner.values.findIndex((frame) => frame.type === "runner_policy");
      const startIdx = runner.values.findIndex(
        (frame) => frame.type === "runner_command" && frame.command.type === "start",
      );
      expect(registeredIdx).toBeGreaterThanOrEqual(0);
      expect(policyIdx).toBeGreaterThan(registeredIdx);
      expect(startIdx).toBeGreaterThan(policyIdx);
      await runner.close();
    }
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
    const redacted = await fetchJson<{ exception: { reason: string } }>(
      `${ctx.url}/api/runs/${exceptionRunId}/verification-exception`, OPERATOR_TOKEN,
      { method: "POST", body: JSON.stringify({ reason: `Fixture ${OPERATOR_TOKEN}` }) },
    );
    expect(redacted.status).toBe(200);
    expect(redacted.body.exception.reason).not.toContain(OPERATOR_TOKEN);
    expect((await ctx.server.orchestrationRepo.findLatestVerificationException(exceptionRunId))?.reason)
      .toEqual(redacted.body.exception.reason);
    await ctx.server.runs.markCancelRequested(exceptionRunId);
    const rejected = await fetchJson(`${ctx.url}/api/runs/${exceptionRunId}/verification-exception`, OPERATOR_TOKEN, {
      method: "POST", body: JSON.stringify({ reason: "Run is already cancelling" }),
    });
    expect(rejected.status).toBe(409);
    expect((await ctx.server.orchestrationRepo.findLatestVerificationException(exceptionRunId))?.reason)
      .toEqual(redacted.body.exception.reason);
  });
});

describe("accepted final outcome acknowledgments", () => {
  type ServerContext = Awaited<ReturnType<typeof startServer>>;

  function factoryProjection(overrides: {
    execution?: "completed" | "none";
    review?: "completed" | "none";
    verification?: "passed" | "none";
  } = {}) {
    return {
      schemaVersion: 1,
      currentPhase: "complete",
      currentPhaseSource: "reported",
      phases: [
        ...(overrides.execution === "completed"
          ? [
              {
                phase: "execution",
                status: "completed",
                summary: "done",
                source: "reported",
                updatedAt: "2026-12-21T00:00:00.000Z",
              },
            ]
          : []),
        ...(overrides.review === "completed"
          ? [
              {
                phase: "review",
                status: "completed",
                summary: "reviewed",
                source: "reported",
                updatedAt: "2026-12-21T00:00:00.000Z",
              },
            ]
          : []),
      ],
      approvals: [],
      tasks: [],
      findings: [],
      verifications:
        overrides.verification === "passed"
          ? [
              {
                id: "v1",
                command: "node --test",
                suite: null,
                outcome: "passed",
                evidence: "pass",
                source: "reported",
                independentlyVerified: false,
                timestamp: "2026-12-21T00:00:00.000Z",
              },
            ]
          : [],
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
          { id: "keep_branch", label: "Keep branch (no push)", available: true },
        ],
        selectedOption: null,
        selectedChoice: null,
        source: "reported",
        approved: false,
        branch: null,
        commit: null,
        pullRequest: null,
        parked: [],
        deferred: [],
        updatedAt: "2026-12-21T00:00:00.000Z",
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
      updatedAt: "2026-12-21T00:00:00.000Z",
    };
  }

  async function seedProjection(
    ctx: ServerContext,
    runId: string,
    projection: ReturnType<typeof factoryProjection>,
    ready = false,
  ): Promise<void> {
    const client = await ctx.db.pool.connect();
    try {
      await client.query("BEGIN");
      await ctx.server.events.appendInTransaction(
        client,
        runId,
        {
          protocolVersion: PROTOCOL_VERSION,
          runId,
          sequence: 1,
          timestamp: "2026-12-21T00:00:00.000Z",
          type: "workflow_projection",
          payload: projection,
        } as never,
        1_000_000,
      );
      if (ready) {
        const state = makeEvent(runId, 2, "run_state", {
          status: "ready", agentActive: false, sessionId: "s1", sessionFile: "/tmp/s1.jsonl",
          model: "fake-model", cwd: "/tmp/target", queue: { steering: [], followUp: [] },
          pendingDialogIds: [], lastError: null,
        });
        await ctx.server.events.appendInTransaction(client, runId, state, 1_000_000);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function seedApproval(
    ctx: ServerContext,
    runId: string,
    input: {
      kind: "design" | "plan" | "finish";
      outcome: "approved" | "answered";
      approved: boolean;
      selectedChoice: string;
    },
  ): Promise<void> {
    await ctx.server.orchestrationRepo.upsertApproval({
      runId,
      kind: input.kind,
      outcome: input.outcome,
      approved: input.approved,
      selectedChoice: input.selectedChoice,
      structuredApprovalId: `approval-${input.kind}`,
      dialogRequestId: `dialog-${input.kind}`,
      summary: `${input.kind} decision`,
      actorType: "operator",
      actorId: "operator-1",
      actorLogin: "operator",
      actorRole: "admin",
    });
  }

  async function seedAllowedKeepBranchEvidence(
    ctx: ServerContext,
    runId: string,
  ): Promise<void> {
    await seedProjection(ctx, runId, factoryProjection({ execution: "completed", review: "completed" }));
    await seedApproval(ctx, runId, {
      kind: "design",
      outcome: "approved",
      approved: true,
      selectedChoice: "Approve design",
    });
    await seedApproval(ctx, runId, {
      kind: "plan",
      outcome: "approved",
      approved: true,
      selectedChoice: "Approve plan",
    });
    await seedApproval(ctx, runId, {
      kind: "finish",
      outcome: "answered",
      approved: false,
      selectedChoice: "Keep branch (no push)",
    });
    await ctx.server.orchestrationRepo.createVerificationException({
      runId,
      reason: "Authorized durable verification exception",
      actorType: "operator",
      actorId: "operator-1",
      actorLogin: "operator",
      actorRole: "admin",
    });
  }

  function localFailurePayload(overrides: Partial<RunFinalizedPayload> = {}): RunFinalizedPayload {
    return {
      status: "failed",
      reason: "workflow_incomplete",
      summary: "local attempt",
      branch: null,
      commit: null,
      pullRequest: null,
      artifacts: [],
      error: "Factory policy v1 incomplete: missing verification",
      finishOption: "keep_branch",
      publicationReceipt: null,
      ...overrides,
    };
  }

  it("skips only design and plan on iterations, not verification, bootstrap or fresh finish", async () => {
    const ctx = await startServer();
    const { server } = ctx;
    for (const [index, supervisionPolicy] of (["factory_pr_followup_v1", "factory_v1"] as const).entries()) {
      const runId = await createPendingRun(ctx, { startMode: "automatic", supervisionPolicy, githubRunId: 1200 + index });
      const iteration = supervisionPolicy === "factory_pr_followup_v1";
      expect(await server.orchestration.snapshot(runId)).toMatchObject({ supervisionPolicy, factoryState: "bootstrapping" });
      const finish = () => server.orchestration.normalizeFinalizedPayload(runId,
        localFailurePayload({ status: "completed", reason: "normal_completion", error: null }));
      expect((await finish()).error).toContain("bootstrap");
      await server.orchestrationRepo.update(runId, { bootstrapState: "prompt_accepted" });
      const missing = (await finish()).error;
      expect(missing).toContain("execution, review, verification, finish");
      if (iteration) {
        expect(missing).not.toContain("design_approval");
        const response = await fetchJson(`${ctx.url}/api/runs/${runId}/verification-exception`, OPERATOR_TOKEN, {
          method: "POST", body: JSON.stringify({ reason: "skip failing test" }),
        });
        expect(response.status).toBe(409);
        expect(await server.orchestrationRepo.findLatestVerificationException(runId)).toBeNull();
      } else {
        expect(missing).toContain("design_approval, plan_approval");
      }
      const projection = factoryProjection({ execution: "completed", review: "completed", verification: "passed" });
      Object.assign(projection.finish, { selectedChoice: "Keep branch (no push)", selectedOption: "keep_branch" });
      await seedProjection(ctx, runId, projection, true);
      await server.orchestration.refreshRun(runId);
      expect((await server.orchestration.snapshot(runId))?.factoryState === "ready_for_finish").toBe(iteration);
      expect((await finish()).status).toBe("failed");
      await seedApproval(ctx, runId, { kind: "finish", outcome: "answered", approved: false, selectedChoice: "Keep branch (no push)" });
      expect((await finish()).status).toBe(iteration ? "completed" : "failed");
    }
  });

  it.each(["answered", "cancelled", "declined", "approved"] as const)(
    "uses the latest follow-up finish (%s) beyond the 50-record display history",
    async (outcome) => {
      const ctx = await startServer();
      const { orchestration, orchestrationRepo } = ctx.server;
      const runId = await createPendingRun(ctx, {
        startMode: "automatic", supervisionPolicy: "factory_pr_followup_v1",
      });
      await orchestrationRepo.update(runId, { bootstrapState: "prompt_accepted" });
      await seedProjection(ctx, runId, factoryProjection({
        execution: "completed", review: "completed", verification: "passed",
      }), true);
      const keep = outcome === "answered";
      const publish = outcome === "approved";
      const decision = {
        runId, kind: "finish", approved: false, actorType: "operator", actorId: "operator-1", actorRole: "admin",
      } as const;
      if (!keep && !publish) {
        await orchestrationRepo.upsertApproval({
          ...decision, outcome: "answered", selectedChoice: "Keep branch (no push)",
          structuredApprovalId: "first-finish", dialogRequestId: "first-dialog", recordedAt: "2026-12-18T00:00:00Z",
        });
      }
      await ctx.db.pool.query(
        `INSERT INTO run_approval_records (id, run_id, kind, outcome, approved, recorded_at)
         SELECT gen_random_uuid(), $1, 'security_sensitive', 'declined', false, '2026-12-19T00:00:00Z'
         FROM generate_series(1, 50)`,
        [runId],
      );
      const selectedChoice = keep ? "Keep branch (no push)" : publish ? "Update existing pull request" : null;
      await orchestrationRepo.upsertApproval({
        ...decision, outcome, approved: publish, selectedChoice,
        structuredApprovalId: "latest-finish", dialogRequestId: "latest-dialog", recordedAt: "2026-12-20T00:00:00Z",
      });
      if (publish) {
        // The companion's matching report must not replace a durable decision with "unknown".
        await orchestration.onRunnerEvent(runId, makeEvent(runId, 3, "workflow_report", {
          reportType: "approval", source: "reported", toolCallId: "finish-call", approvalId: "latest-finish",
          approvalKind: "finish", summary: "finish", choices: [], outcome, selectedChoice, approved: true,
        }));
      } else {
        await orchestration.refreshRun(runId);
      }
      const snapshot = await orchestration.snapshot(runId);
      expect(snapshot?.approvals).toHaveLength(50);
      expect(snapshot?.approvals.some((entry) => entry.structuredApprovalId === "latest-finish")).toBe(false);
      expect(snapshot?.gates.finishOption).toBe(keep ? "keep_branch" : publish ? "push_pr" : null);
      const result = await orchestration.normalizeFinalizedPayload(runId,
        localFailurePayload({ status: "completed", reason: "normal_completion", error: null }));
      expect(result.status).toBe(keep ? "completed" : "failed");
      if (publish) expect(result.error).toContain("not independently verified");
      else if (!keep) expect(result.error).toContain("missing finish");
    },
  );

  it("returns the canonical accepted outcome for initial and duplicate final acknowledgments without duplicate terminal effects", async () => {
    const ctx = await startServer();
    const runId = await createPendingRun(ctx, {
      startMode: "manual",
      supervisionPolicy: "factory_v1",
      githubRunId: 1100,
    });
    await seedAllowedKeepBranchEvidence(ctx, runId);
    const runner = await connectRunner(
      ctx,
      registration(runId, { githubRunId: 1100, supervisionPolicy: "factory_v1" }),
    );
    cleanups.push(() => runner.close());
    await runner.waitFor((frame) => frame.type === "runner_policy");

    // Ordinary event acknowledgments remain unchanged (no accepted outcome).
    await sendRunnerEvent(
      runner,
      makeEvent(runId, 2, "run_state", {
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
    const ordinaryAck = [...runner.values]
      .reverse()
      .find((frame) => frame.type === "runner_event_ack" && frame.sequence === 2);
    expect(ordinaryAck?.type).toBe("runner_event_ack");
    if (ordinaryAck?.type === "runner_event_ack") {
      expect("acceptedOutcome" in ordinaryAck).toBe(false);
    }

    const canary = "ghp_abcdefghijklmnopqrstuvwxyz012345";
    const finalEvent = makeEvent(
      runId,
      3,
      "run_finalized",
      localFailurePayload({ summary: `local failed attempt ${canary}` }),
    );
    runner.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_event",
      event: finalEvent,
    } satisfies RunnerToControlFrame);
    const firstAck = await runner.waitFor(
      (frame) =>
        frame.type === "runner_event_ack" &&
        frame.sequence === 3 &&
        frame.acceptedOutcome !== undefined,
    );
    if (firstAck.type !== "runner_event_ack") throw new Error("missing ack");
    expect(firstAck.acceptedOutcome).toMatchObject({
      runId,
      status: "completed",
      reason: "normal_completion",
      finishOption: "keep_branch",
      branch: null,
      commit: null,
      pullRequest: null,
      publicationReceipt: null,
      error: null,
    });
    expect(firstAck.acceptedOutcome?.summary).toContain("[REDACTED]");
    const firstAckText = JSON.stringify(firstAck);
    expect(firstAckText).not.toContain(canary);

    // Duplicate/retry of the original runner payload returns the same canonical
    // accepted outcome and never re-runs terminal side effects or adds an event.
    const duplicateAckTarget =
      runner.values.filter(
        (frame) =>
          frame.type === "runner_event_ack" &&
          frame.sequence === 3 &&
          frame.acceptedOutcome !== undefined,
      ).length + 1;
    runner.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_event",
      event: finalEvent,
    } satisfies RunnerToControlFrame);
    const duplicateAck = await runner.waitFor(
      (frame) =>
        frame.type === "runner_event_ack" &&
        frame.sequence === 3 &&
        frame.acceptedOutcome !== undefined &&
        runner.values.filter(
          (candidate) =>
            candidate.type === "runner_event_ack" &&
            candidate.sequence === 3 &&
            candidate.acceptedOutcome !== undefined,
        ).length >= duplicateAckTarget,
    );
    if (duplicateAck.type !== "runner_event_ack") throw new Error("missing duplicate ack");
    expect(duplicateAck.acceptedOutcome).toEqual(firstAck.acceptedOutcome);

    const finalRows = await ctx.db.pool.query<{ payload: unknown }>(
      "SELECT payload FROM run_events WHERE run_id = $1 AND type = 'run_finalized'",
      [runId],
    );
    expect(finalRows.rows).toHaveLength(1);
    expect(finalRows.rows[0]?.payload).toMatchObject({
      status: "completed",
      reason: "normal_completion",
      finishOption: "keep_branch",
    });
    const detail = await fetchJson<{
      run: { status: string; result: { status: string; reason: string } };
    }>(`${ctx.url}/api/runs/${runId}`, OPERATOR_TOKEN);
    expect(detail.body.run.status).toBe("completed");
    expect(detail.body.run.result).toMatchObject({
      status: "completed",
      reason: "normal_completion",
    });
  });

  it("allows a narrow final-event replay reconnect but rejects other late registrations", async () => {
    const ctx = await startServer();
    const runId = await createPendingRun(ctx, {
      startMode: "manual",
      supervisionPolicy: "factory_v1",
      githubRunId: 1110,
    });
    await seedAllowedKeepBranchEvidence(ctx, runId);
    const first = await connectRunner(
      ctx,
      registration(runId, { githubRunId: 1110, supervisionPolicy: "factory_v1" }),
    );
    await first.waitFor((frame) => frame.type === "runner_policy");
    await sendRunnerEvent(
      first,
      makeEvent(runId, 2, "run_state", {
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
    const finalEvent = makeEvent(
      runId,
      3,
      "run_finalized",
      localFailurePayload(),
    );
    first.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_event",
      event: finalEvent,
    } satisfies RunnerToControlFrame);
    // Wait until the event is durably persisted, then drop the socket and
    // simulate the client never receiving the acknowledgment.
    await first.waitFor(
      (frame) =>
        frame.type === "runner_event_ack" &&
        frame.sequence === 3 &&
        frame.acceptedOutcome !== undefined,
    );
    await first.close();
    const persistedRows = await ctx.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM run_events WHERE run_id = $1 AND type = 'run_finalized'",
      [runId],
    );
    expect(persistedRows.rows[0]?.count).toBe("1");
    const cleanupDeadline = Date.now() + 3_000;
    while (ctx.server.registry.getRunner(runId) !== undefined) {
      if (Date.now() > cleanupDeadline) throw new Error("first runner was not cleaned up");
      await new Promise((resolveTick) => setTimeout(resolveTick, 10));
    }

    const replay = await connectRunner(
      ctx,
      registration(runId, {
        githubRunId: 1110,
        supervisionPolicy: "factory_v1",
        lastAckedSequence: 2,
      }),
    );
    cleanups.push(() => replay.close());
    const registered = replay.values.find((frame) => frame.type === "runner_registered");
    expect(registered).toMatchObject({
      type: "runner_registered",
      runId,
      lastPersistedSequence: 3,
    });
    const ackCountBefore = replay.values.filter((frame) => frame.type === "runner_event_ack").length;
    replay.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_event",
      event: finalEvent,
    } satisfies RunnerToControlFrame);
    const ack = await replay.waitFor(
      (frame) =>
        frame.type === "runner_event_ack" &&
        frame.sequence === 3 &&
        frame.acceptedOutcome !== undefined &&
        replay.values.filter((candidate) => candidate.type === "runner_event_ack").length >
          ackCountBefore,
    );
    if (ack.type !== "runner_event_ack") throw new Error("missing replay ack");
    expect(ack.acceptedOutcome).toMatchObject({
      runId,
      status: "completed",
      reason: "normal_completion",
      finishOption: "keep_branch",
    });
    const finalRows = await ctx.db.pool.query(
      "SELECT sequence FROM run_events WHERE run_id = $1 AND type = 'run_finalized'",
      [runId],
    );
    expect(finalRows.rows).toHaveLength(1);

    // A late reconnect without the pending final-sequence binding is rejected.
    const rejectedWs = await openSocket(ctx.runnerWsUrl, {
      Authorization: `Bearer ${RUNNER_TOKEN}`,
    });
    const rejected = new SocketCollector<ControlToRunnerFrame>(rejectedWs);
    cleanups.push(() => rejected.close());
    rejected.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_register",
      registration: registration(runId, {
        githubRunId: 1110,
        supervisionPolicy: "factory_v1",
      }),
    } satisfies RunnerToControlFrame);
    const rejection = await rejected.waitFor((frame) => frame.type === "runner_error");
    expect(rejection).toMatchObject({
      type: "runner_error",
      code: "RUN_ALREADY_FINISHED",
    });
  });

  it("keeps negative factory, failure-class, cancellation, checkpoint, and timeout outcomes fail-closed", async () => {
    const ctx = await startServer();
    const allowedRunId = await createPendingRun(ctx, {
      startMode: "manual",
      supervisionPolicy: "factory_v1",
      githubRunId: 1120,
    });
    await seedAllowedKeepBranchEvidence(ctx, allowedRunId);

    // Recoverable failure classes normalize only when durable evidence allows.
    const recovered = await ctx.server.orchestration.normalizeFinalizedPayload(
      allowedRunId,
      localFailurePayload(),
    );
    expect(recovered).toMatchObject({
      status: "completed",
      reason: "normal_completion",
      finishOption: "keep_branch",
    });

    // Other terminal failure classes and non-failure terminal states are never normalized.
    const untouched: RunFinalizedPayload[] = [
      localFailurePayload({ reason: "provider_error", error: "provider failed" }),
      localFailurePayload({ reason: "pi_exit", error: "Pi process exited unexpectedly" }),
      localFailurePayload({ reason: "settle_timeout" }),
      localFailurePayload({ reason: "inactivity_timeout" }),
      localFailurePayload({ reason: "awaiting_human_timeout" }),
      localFailurePayload({ reason: "checkpoint_unsafe_boundary" }),
      localFailurePayload({ reason: "checkpoint_failed" }),
      localFailurePayload({ reason: "resume_failed" }),
      {
        ...localFailurePayload(),
        status: "cancelled",
        reason: "cancelled",
        error: null,
        finishOption: null,
      },
      {
        ...localFailurePayload(),
        status: "checkpointed",
        reason: "checkpoint_deadline",
        error: null,
        finishOption: null,
      },
    ];
    for (const payload of untouched) {
      const normalized = await ctx.server.orchestration.normalizeFinalizedPayload(
        allowedRunId,
        payload,
      );
      expect(normalized.status, payload.reason).toBe(payload.status);
      expect(normalized.reason, payload.reason).toBe(payload.reason);
    }

    // Missing design/plan/finish approvals fail closed.
    const missingApprovalsRun = await createPendingRun(ctx, {
      startMode: "manual",
      supervisionPolicy: "factory_v1",
      githubRunId: 1121,
    });
    await seedProjection(
      ctx,
      missingApprovalsRun,
      factoryProjection({ execution: "completed", review: "completed", verification: "passed" }),
    );
    const missingApprovals = await ctx.server.orchestration.normalizeFinalizedPayload(
      missingApprovalsRun,
      { ...localFailurePayload(), status: "completed", reason: "normal_completion", error: null },
    );
    expect(missingApprovals).toMatchObject({
      status: "failed",
      reason: "workflow_incomplete",
    });
    expect(missingApprovals.error).toContain("design_approval");
    expect(missingApprovals.error).toContain("plan_approval");
    expect(missingApprovals.error).toContain("finish");

    // Missing execution/review/verification evidence still fails without an exception.
    const missingEvidenceRun = await createPendingRun(ctx, {
      startMode: "manual",
      supervisionPolicy: "factory_v1",
      githubRunId: 1122,
    });
    await seedProjection(ctx, missingEvidenceRun, factoryProjection());
    await seedApproval(ctx, missingEvidenceRun, {
      kind: "design",
      outcome: "approved",
      approved: true,
      selectedChoice: "Approve design",
    });
    await seedApproval(ctx, missingEvidenceRun, {
      kind: "plan",
      outcome: "approved",
      approved: true,
      selectedChoice: "Approve plan",
    });
    await seedApproval(ctx, missingEvidenceRun, {
      kind: "finish",
      outcome: "answered",
      approved: false,
      selectedChoice: "Keep branch (no push)",
    });
    const missingEvidence = await ctx.server.orchestration.normalizeFinalizedPayload(
      missingEvidenceRun,
      { ...localFailurePayload(), status: "completed", reason: "normal_completion", error: null },
    );
    expect(missingEvidence).toMatchObject({
      status: "failed",
      reason: "workflow_incomplete",
    });
    expect(missingEvidence.error).toContain("execution");
    expect(missingEvidence.error).toContain("review");
    expect(missingEvidence.error).toContain("verification");

    // A failed push_pr without a verified receipt stays failed.
    const pushPrRun = await createPendingRun(ctx, {
      startMode: "manual",
      supervisionPolicy: "factory_v1",
      githubRunId: 1123,
    });
    await seedProjection(
      ctx,
      pushPrRun,
      factoryProjection({ execution: "completed", review: "completed", verification: "passed" }),
    );
    await seedApproval(ctx, pushPrRun, {
      kind: "design",
      outcome: "approved",
      approved: true,
      selectedChoice: "Approve design",
    });
    await seedApproval(ctx, pushPrRun, {
      kind: "plan",
      outcome: "approved",
      approved: true,
      selectedChoice: "Approve plan",
    });
    await seedApproval(ctx, pushPrRun, {
      kind: "finish",
      outcome: "approved",
      approved: true,
      selectedChoice: "Push branch and create pull request",
    });
    const failedPushPr = await ctx.server.orchestration.normalizeFinalizedPayload(
      pushPrRun,
      localFailurePayload({
        reason: "publication_failed",
        finishOption: "push_pr",
        pullRequest: { url: "https://github.com/acme/target/pull/9" },
      }),
    );
    expect(failedPushPr).toMatchObject({
      status: "failed",
      reason: "workflow_incomplete",
      finishOption: "push_pr",
      publicationReceipt: null,
    });
    const completedPushPr = await ctx.server.orchestration.normalizeFinalizedPayload(
      pushPrRun,
      {
        ...localFailurePayload(),
        status: "completed",
        reason: "normal_completion",
        error: null,
        finishOption: "push_pr",
        branch: "feature/spoof",
        pullRequest: { url: "https://github.com/acme/target/pull/9" },
      },
    );
    expect(completedPushPr).toMatchObject({
      status: "failed",
      reason: "workflow_incomplete",
      finishOption: "push_pr",
      publicationReceipt: null,
    });
  });
});
