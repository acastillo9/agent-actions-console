import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  RunSnapshotStateSchema,
  RunStore,
  type RunUiState,
  validateBridgeEvent,
  type BridgeEvent,
  type BrowserCommand,
} from "@agent-actions-console/protocol";
import {
  ControlPlaneServer,
  createControlPlaneConfig,
  eventHash,
  withTransaction,
  type ControlPlaneConfig,
} from "@agent-actions-console/control-plane";
import {
  RemoteRunner,
  createBridgeConfig,
  createRemoteConfig,
  type RemoteRunnerConfig,
} from "@agent-actions-console/runner-bridge";
import { createTestDatabase, type TestDatabase } from "../../apps/control-plane/test/db-helper.js";

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const fakePi = resolve(process.cwd(), "tests/fixtures/fake-pi.ts");
const targetRepo = resolve(process.cwd(), "tests/fixtures/target-repo");
const dialogExtension = resolve(process.cwd(), "tests/fixtures/extensions/rpc-dialogs.ts");
const cliJs = resolve(process.cwd(), "packages/runner-bridge/dist/cli.js");
const OPERATOR_TOKEN = "operator-token-0123456789abcdef";
const RUNNER_TOKEN = "runner-token-0123456789abcdefghij";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

interface Harness {
  db: TestDatabase;
  server: ControlPlaneServer;
  config: ControlPlaneConfig;
  tempDir: string;
  targetDir: string;
  artifactDir: string;
  sessionDir: string;
  argvLog: string;
  untrackedPath: string;
  bridgeConfig: ReturnType<typeof createBridgeConfig>;
  operatorToken: string;
  runnerToken: string;
}

async function createHarness(): Promise<Harness> {
  const db = await createTestDatabase();
  cleanups.push(db.cleanup);
  const config = createControlPlaneConfig(
    {
      databaseUrl: db.url,
      operatorToken: OPERATOR_TOKEN,
      runnerToken: RUNNER_TOKEN,
      host: "127.0.0.1",
      port: 0,
      heartbeatIntervalMs: 5_000,
      runnerOfflineTimeoutMs: 30_000,
      defaultPageLimit: 50,
      maxPageLimit: 100,
    },
    process.cwd(),
  );
  const server = new ControlPlaneServer({ config, pool: db.pool });
  await server.listen();
  cleanups.push(async () => server.close().catch(() => undefined));

  const tempDir = mkdtempSync(join(tmpdir(), "aac-int-cp-"));
  const targetDir = join(tempDir, "target");
  cpSync(targetRepo, targetDir, { recursive: true });
  const artifactDir = join(tempDir, "artifacts");
  const sessionDir = join(tempDir, "sessions");
  const argvLog = join(tempDir, "argv.jsonl");
  const untrackedPath = join(targetDir, "untracked-preserved.txt");
  writeFileSync(untrackedPath, "preserve this untracked file");
  cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));

  const bridgeConfig = createBridgeConfig(
    {
      cwd: targetDir,
      piBin: fakePi,
      sessionDir,
      extensions: [dialogExtension],
      port: 0,
      shutdownGraceMs: 100,
      shutdownTermMs: 200,
      shutdownKillMs: 200,
      requestTimeoutMs: 2_000,
      startupTimeoutMs: 2_000,
    },
    process.cwd(),
  );
  return {
    db,
    server,
    config,
    tempDir,
    targetDir,
    artifactDir,
    sessionDir,
    argvLog,
    untrackedPath,
    bridgeConfig,
    operatorToken: OPERATOR_TOKEN,
    runnerToken: RUNNER_TOKEN,
  };
}

function runnerRemoteConfig(
  harness: Harness,
  overrides: {
    githubRunId?: number;
    inactivityTimeoutMs?: number;
    runnerToken?: string;
  } = {},
): RemoteRunnerConfig {
  return createRemoteConfig(
    {
      controlPlaneUrl: harness.server.url,
      repositoryOwner: "acme",
      repositoryName: "target",
      repositoryId: 42,
      githubRunId: overrides.githubRunId ?? 1000,
      githubRunAttempt: 1,
      ref: "main",
      sha: "a".repeat(40),
      target: harness.targetDir,
      objective: "Make a small safe edit",
      model: "fake-model",
      executionMode: "inline",
      artifactDir: harness.artifactDir,
      inactivityTimeoutMs: overrides.inactivityTimeoutMs ?? 0,
      finalAckTimeoutMs: 2_000,
      settleTimeoutMs: 2_000,
      heartbeatIntervalMs: 5_000,
      reconnectBaseDelayMs: 30,
      reconnectMaxDelayMs: 100,
    },
    {
      CONTROL_PLANE_RUNNER_TOKEN: overrides.runnerToken ?? harness.runnerToken,
    },
    process.cwd(),
  );
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 30_000,
  label = "condition",
): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function fetchJson<T>(
  url: string,
  token: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return (await response.json()) as T;
}

interface RunDetailResponse {
  run: {
    id: string;
    status: string;
    endedAt: string | null;
    latestSequence: number;
    result: {
      status: string;
      reason: string;
      summary: string | null;
      error: string | null;
      artifacts: Array<{ name: string; path: string; bytes: number; sha256: string }>;
    } | null;
    errorSummary: string | null;
    piSessionId: string | null;
  };
}

async function waitForRunByGithubId(
  harness: Harness,
  githubRunId: number,
): Promise<string> {
  let runId: string | null = null;
  await waitFor(async () => {
    const list = await fetchJson<{ runs: Array<{ id: string; githubRunId: number }> }>(
      `${harness.server.url}/api/runs`,
      harness.operatorToken,
    );
    const found = list.runs.find((run) => run.githubRunId === githubRunId);
    if (found) {
      runId = found.id;
      return true;
    }
    return false;
  }, 30_000, `run ${githubRunId} registration`);
  if (!runId) throw new Error("run id not captured");
  return runId;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type CommandInput = DistributiveOmit<BrowserCommand, "protocolVersion" | "commandId">;

interface OperatorEventClient {
  events: BridgeEvent[];
  rawFrames: string[];
  ws: WebSocket;
  send(command: CommandInput, commandId?: string): string;
  waitForEvent(
    predicate: (event: BridgeEvent) => boolean,
    options?: { timeoutMs?: number; after?: number },
  ): Promise<BridgeEvent>;
  close(): Promise<void>;
}

let cmdCounter = 0;
function nextCmdId(): string {
  cmdCounter += 1;
  return `int-cmd-${cmdCounter}`;
}

async function connectOperator(harness: Harness, runId: string, afterSequence = 0): Promise<OperatorEventClient> {
  const ws = new WebSocket(
    `${harness.server.wsUrl}?runId=${encodeURIComponent(runId)}`,
    { headers: { Authorization: `Bearer ${harness.operatorToken}` } },
  );
  const events: BridgeEvent[] = [];
  const rawFrames: string[] = [];
  const waiters = new Set<{
    predicate: (event: BridgeEvent) => boolean;
    after: number;
    resolve: (event: BridgeEvent) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  ws.on("message", (data) => {
    const text = data.toString();
    rawFrames.push(text);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const validated = validateBridgeEvent(parsed);
    if (!validated.ok) return;
    events.push(validated.event);
    for (const waiter of [...waiters]) {
      if (events.length - 1 < waiter.after) continue;
      if (waiter.predicate(validated.event)) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.resolve(validated.event);
      }
    }
  });
  const closed = new Promise<void>((resolveClose) => ws.once("close", () => resolveClose()));
  await new Promise<void>((resolveOpen, reject) => {
    ws.once("open", () => resolveOpen());
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
  const client: OperatorEventClient = {
    events,
    rawFrames,
    ws,
    send(command, commandId = nextCmdId()) {
      const payload = {
        ...command,
        protocolVersion: PROTOCOL_VERSION,
        commandId,
      } as BrowserCommand;
      ws.send(JSON.stringify(payload));
      return commandId;
    },
    waitForEvent(predicate, options = {}) {
      const after = options.after ?? 0;
      const existing = events.slice(after).find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<BridgeEvent>((resolveEvent, reject) => {
        const waiter = {
          predicate,
          after,
          resolve: resolveEvent,
          reject,
          timer: setTimeout(() => {
            waiters.delete(waiter);
            reject(new Error("Timed out waiting for operator event"));
          }, options.timeoutMs ?? 60_000),
        };
        waiters.add(waiter);
      });
    },
    async close() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, "test done");
      }
      await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 300))]);
    },
  };
  await client.waitForEvent((event) => event.type === "connection_state");
  const resumeId = client.send({ type: "resume", runId, afterSequence });
  await client.waitForEvent(
    (event) => event.type === "command_ack" && event.payload.commandId === resumeId,
  );
  return client;
}

async function commandAck(
  client: OperatorEventClient,
  command: CommandInput,
  commandId = nextCmdId(),
): Promise<Extract<BridgeEvent, { type: "command_ack" }>> {
  const after = client.events.length;
  client.send(command, commandId);
  const event = await client.waitForEvent(
    (candidate) =>
      (candidate.type === "command_ack" || candidate.type === "command_error") &&
      candidate.payload.commandId === commandId,
    { after },
  );
  if (event.type === "command_error") {
    throw new Error(`command failed: ${event.payload.code} ${event.payload.message}`);
  }
  if (event.type !== "command_ack") {
    throw new Error(`unexpected command response: ${event.type}`);
  }
  return event;
}

// Materialize the pre-compaction stream in the same PostgreSQL row format.
// Keep every non-preview event, including final results, in both measurements.
async function compareStreamingBytes(harness: Harness, runId: string, events: BridgeEvent[]) {
  const end = events.find((event) => event.type === "tool_end" && event.payload.toolCallId === "tc-stream");
  if (end?.type !== "tool_end" || typeof end.payload.result !== "string") throw new Error("missing stream result");
  const output = end.payload.result;
  expect(output).toHaveLength(140 * 80);
  expect(output).toContain("line 140:");
  const baseline: BridgeEvent[] = [];
  for (const event of events) {
    if (event.type === "tool_update" && event.payload.toolCallId === "tc-stream") continue;
    baseline.push({ ...event, sequence: baseline.length + 1 });
    if (event.type !== "tool_start" || event.payload.toolCallId !== "tc-stream") continue;
    const { toolCallId, toolName } = event.payload;
    for (let length = 80; length <= output.length; length += 80) {
      baseline.push({
        ...event, type: "tool_update", sequence: baseline.length + 1,
        payload: { toolCallId, toolName, partialResult: output.slice(0, length) },
      });
    }
  }
  const [legacy, compact] = await withTransaction(harness.db.pool, async (client) => {
    await client.query("CREATE TEMP TABLE legacy_events (LIKE run_events INCLUDING DEFAULTS) ON COMMIT DROP");
    await client.query(
      `INSERT INTO legacy_events (run_id, sequence, type, timestamp, payload, size_bytes, hash)
       SELECT $1, sequence, type, timestamp, payload, size_bytes, hash
       FROM jsonb_to_recordset($2::jsonb)
         AS e(sequence int, type text, timestamp text, payload jsonb, size_bytes int, hash text)`,
      [runId, JSON.stringify(baseline.map((event) => ({
        ...event, size_bytes: Buffer.byteLength(JSON.stringify(event)), hash: eventHash(event),
      })))],
    );
    const measure = async (table: "legacy_events" | "run_events") => {
      const result = await client.query<{ rows: number; stored: number; logical: number }>(
        `SELECT count(*)::int AS rows, sum(pg_column_size(e))::int AS stored, sum(size_bytes)::int AS logical
         FROM ${table} e WHERE run_id = $1`, [runId],
      );
      return result.rows[0]!;
    };
    return [await measure("legacy_events"), await measure("run_events")] as const;
  });
  console.info("AAC-14 streaming event bytes", { legacy, compact });
  expect(legacy.rows).toBe(baseline.length);
  expect(compact.rows).toBe(events.length);
  expect(compact.stored * 4).toBeLessThanOrEqual(legacy.stored);
  expect(compact.logical * 4).toBeLessThanOrEqual(legacy.logical);
}

describe("control plane + remote runner integration", () => {
  it("saves at least 75% of streaming event bytes with byte-identical snapshot and WS hydration", async () => {
    const harness = await createHarness();
    const runner = new RemoteRunner({
      bridgeConfig: harness.bridgeConfig, remoteConfig: runnerRemoteConfig(harness), env: {},
    });
    cleanups.push(async () => { await runner.cancel("test-cleanup").catch(() => undefined); });
    runner.start();
    const id = await waitForRunByGithubId(harness, 1000);
    const operator = await connectOperator(harness, id);
    cleanups.push(() => operator.close());
    await commandAck(operator, { type: "start" });
    await operator.waitForEvent((event) => event.type === "run_state" && event.payload.status === "ready");
    const snapshot = () => fetchJson<{ state: RunUiState; atSequence: number }>(
      `${harness.server.url}/api/runs/${id}/snapshot`, harness.operatorToken,
    );
    const initial = await snapshot();
    const restored = new RunStore();
    restored.hydrate(initial.state);
    const replayed = new RunStore();
    for (const event of await harness.server.events.allEvents(id, initial.atSequence)) replayed.applyEvent(event);
    expect(JSON.stringify(initial.state)).toBe(JSON.stringify(replayed.getSnapshot()));

    // Work committed after HTTP but before resume must be replayed, then the
    // same socket must receive the live finalization with no duplicates.
    await commandAck(operator, { type: "prompt", message: "cumulative-tool-stream" });
    await operator.waitForEvent((event) => event.type === "agent_settled");
    const tail = await connectOperator(harness, id, initial.atSequence);
    cleanups.push(() => tail.close());
    await commandAck(operator, { type: "shutdown" });
    const final = await tail.waitForEvent((event) => event.type === "run_finalized");
    expect((await runner.stopped).exitCode).toBe(0);
    const durable = await harness.server.events.allEvents(id);
    await compareStreamingBytes(harness, id, durable);
    const updates = durable.filter((event) => event.type === "tool_update");
    expect(updates.filter((event) => event.payload.partialResult !== null)).toHaveLength(1);
    const delivered = tail.events.filter((event) => event.sequence > 0);
    expect(delivered.map((event) => event.sequence)).toEqual(
      Array.from({ length: final.sequence - initial.atSequence }, (_, i) => initial.atSequence + i + 1),
    );
    for (const event of delivered) restored.applyEvent(event);
    for (const event of durable.slice(initial.atSequence)) replayed.applyEvent(event);
    const complete = await snapshot();
    expect(complete.atSequence).toBe(final.sequence);
    expect(RunSnapshotStateSchema.safeParse(complete.state).success).toBe(true);
    expect(complete.state.tools[0]?.updates).toHaveLength(1);
    expect(complete.state.tools[0]?.result).toEqual(restored.getSnapshot().tools[0]?.result);
    const expected = JSON.stringify(replayed.getSnapshot());
    expect(JSON.stringify(complete.state)).toBe(expected);
    expect(JSON.stringify(restored.getSnapshot())).toBe(expected);
  });

  it("runs fake Pi through the relay, preserves dialogs/replay, and finalizes durable output", async () => {
    const harness = await createHarness();
    const logs: string[] = [];
    const secret = "integration-secret-value-0123456789";
    const runner = new RemoteRunner({
      bridgeConfig: harness.bridgeConfig,
      remoteConfig: runnerRemoteConfig(harness),
      env: {
        FAKE_PI_ARGV_LOG: harness.argvLog,
        TEST_API_TOKEN: secret,
      },
      onLog: (line) => logs.push(line),
    });
    cleanups.push(async () => {
      await runner.cancel("test-cleanup").catch(() => undefined);
    });
    runner.start();
    const runId = await waitForRunByGithubId(harness, 1000);
    const operator = await connectOperator(harness, runId);
    cleanups.push(() => operator.close());

    await commandAck(operator, { type: "start" });
    await operator.waitForEvent(
      (event) => event.type === "run_state" && event.payload.status === "ready",
    );

    // Prompt with a secret value to confirm bridge/artifact redaction.
    const promptAfter = operator.events.length;
    await commandAck(operator, { type: "prompt", message: `e2e greeting ${secret}` });
    const dialogRequest = await operator.waitForEvent(
      (event) =>
        event.type === "extension_ui_request" &&
        event.payload.method === "confirm" &&
        event.payload.title === "Proceed with plan?",
      { after: promptAfter },
    );
    if (dialogRequest.type !== "extension_ui_request") throw new Error("missing dialog");
    await commandAck(operator, {
      type: "dialog_response",
      requestId: dialogRequest.payload.requestId,
      response: { confirmed: true },
    });
    await operator.waitForEvent(
      (event) =>
        event.type === "message_completed" &&
        event.payload.role === "assistant" &&
        event.payload.text.includes("Confirmed: proceeding."),
      { after: promptAfter },
    );
    await operator.waitForEvent(
      (event) => event.type === "agent_settled" && event.payload.aborted === false,
      { after: promptAfter },
    );
    const userMessage = operator.events.find(
      (event) =>
        event.type === "message_completed" &&
        event.payload.role === "user" &&
        event.payload.text.includes("e2e greeting"),
    );
    expect(userMessage?.type).toBe("message_completed");
    if (userMessage?.type === "message_completed") {
      expect(userMessage.payload.text).not.toContain(secret);
      expect(userMessage.payload.text).toContain("[REDACTED]");
    }
    expect(operator.rawFrames.join("")).not.toContain(secret);

    // Streaming + steer/follow-up/clear-queue abort preserves the Pi session.
    const longAfter = operator.events.length;
    await commandAck(operator, { type: "prompt", message: "long running stream" });
    await operator.waitForEvent(
      (event) => event.type === "assistant_delta" && event.payload.delta.includes("tick"),
      { after: longAfter },
    );
    const pidLine = readFileSync(harness.argvLog, "utf8").trim().split("\n")[0];
    const piPid = (JSON.parse(pidLine ?? "{}") as { pid?: number }).pid;
    expect(piPid).toBeDefined();
    expect(pidExists(piPid ?? 0)).toBe(true);

    // HTTP hydration pages are bounded and contiguous while streaming.
    const hydrated: BridgeEvent[] = [];
    let after = 0;
    for (;;) {
      const page = await fetchJson<{
        events: BridgeEvent[];
        hasMore: boolean;
      }>(
        `${harness.server.url}/api/runs/${runId}/events?after=${after}&limit=7`,
        harness.operatorToken,
      );
      hydrated.push(...page.events);
      if (!page.hasMore) break;
      after = page.events.at(-1)?.sequence ?? after;
    }
    const hydratedSequences = hydrated.map((event) => event.sequence);
    expect(new Set(hydratedSequences).size).toBe(hydratedSequences.length);
    expect(hydratedSequences[0]).toBe(1);
    for (let i = 1; i < hydratedSequences.length; i += 1) {
      expect(hydratedSequences[i]).toBe((hydratedSequences[i - 1] ?? 0) + 1);
    }
    expect(hydrated.some((event) => event.type === "extension_ui_request")).toBe(true);

    await commandAck(operator, { type: "steer", message: "change plan" });
    await operator.waitForEvent(
      (event) => event.type === "queue_update" && event.payload.steering.includes("change plan"),
      { after: longAfter },
    );
    await commandAck(operator, { type: "follow_up", message: "after finish" });
    await operator.waitForEvent(
      (event) => event.type === "queue_update" && event.payload.followUp.includes("after finish"),
      { after: longAfter },
    );
    const abortAfter = operator.events.length;
    const abortAck = await commandAck(operator, { type: "abort", clearQueue: true });
    expect(abortAck.payload.data).toMatchObject({
      cleared: { steering: ["change plan"], followUp: ["after finish"] },
    });
    await operator.waitForEvent(
      (event) => event.type === "agent_settled" && event.payload.aborted === true,
      { after: abortAfter },
    );
    expect(pidExists(piPid ?? 0)).toBe(true);

    // Finish run: normal completion emits run_finalized, waits for durability, and closes Pi.
    const finishAfter = operator.events.length;
    const finishAck = await commandAck(operator, { type: "shutdown" });
    expect(finishAck.type).toBe("command_ack");
    const finalized = await operator.waitForEvent(
      (event) => event.type === "run_finalized",
      { after: finishAfter, timeoutMs: 60_000 },
    );
    expect(finalized.type).toBe("run_finalized");
    if (finalized.type === "run_finalized") {
      expect(finalized.payload.status).toBe("completed");
      expect(finalized.payload.reason).toBe("normal_completion");
      expect(finalized.payload.artifacts.map((artifact) => artifact.path)).toEqual([
        "events.jsonl",
        "run-summary.json",
      ]);
    }
    const runnerResult = await runner.stopped;
    expect(runnerResult.exitCode).toBe(0);
    await waitFor(() => !pidExists(piPid ?? 0), 2_000, "Pi process cleanup");

    // Durable history and result survive runner exit and operator refresh.
    const detail = await fetchJson<RunDetailResponse>(
      `${harness.server.url}/api/runs/${runId}`,
      harness.operatorToken,
    );
    expect(detail.run.status).toBe("completed");
    expect(detail.run.endedAt).not.toBeNull();
    expect(detail.run.result?.status).toBe("completed");
    expect(detail.run.result?.artifacts).toHaveLength(2);
    const allEvents: BridgeEvent[] = [];
    let cursor = 0;
    for (;;) {
      const page = await fetchJson<{ events: BridgeEvent[]; hasMore: boolean }>(
        `${harness.server.url}/api/runs/${runId}/events?after=${cursor}&limit=50`,
        harness.operatorToken,
      );
      allEvents.push(...page.events);
      if (!page.hasMore) break;
      cursor = page.events.at(-1)?.sequence ?? cursor;
    }
    expect(allEvents.at(-1)?.type).toBe("run_finalized");
    expect(JSON.stringify(allEvents)).not.toContain(secret);
    const summaryText = readFileSync(join(harness.artifactDir, "run-summary.json"), "utf8");
    const eventsText = readFileSync(join(harness.artifactDir, "events.jsonl"), "utf8");
    expect(summaryText).not.toContain(secret);
    expect(eventsText).not.toContain(secret);
    expect(existsSync(harness.untrackedPath)).toBe(true);
    expect(readFileSync(harness.untrackedPath, "utf8")).toBe("preserve this untracked file");

    const list = await fetchJson<{ runs: Array<Record<string, unknown>> }>(
      `${harness.server.url}/api/runs`,
      harness.operatorToken,
    );
    expect(list.runs[0]?.status).toBe("completed");
    expect(JSON.stringify(list.runs)).not.toContain("payload");

    // Reconnect replay from a mid-history cursor has no gaps or duplicates.
    const replayClient = await connectOperator(harness, runId);
    cleanups.push(() => replayClient.close());
    const replayAfter = 3;
    const replayEvents = replayClient.events.filter((event) => event.sequence > replayAfter);
    const replayedSequences = replayEvents.map((event) => event.sequence);
    expect(replayedSequences[0]).toBe(replayAfter + 1);
    expect(new Set(replayedSequences).size).toBe(replayedSequences.length);
    for (let i = 1; i < replayedSequences.length; i += 1) {
      expect(replayedSequences[i]).toBe((replayedSequences[i - 1] ?? 0) + 1);
    }
    expect(replayedSequences.at(-1)).toBe(allEvents.at(-1)?.sequence);

    // Control-plane restart retains history and result.
    await operator.close();
    await harness.server.close();
    const restartedConfig = createControlPlaneConfig(
      {
        databaseUrl: harness.db.url,
        operatorToken: harness.operatorToken,
        runnerToken: harness.runnerToken,
        host: "127.0.0.1",
        port: 0,
        heartbeatIntervalMs: 5_000,
        runnerOfflineTimeoutMs: 30_000,
      },
      process.cwd(),
    );
    const restarted = new ControlPlaneServer({ config: restartedConfig, pool: harness.db.pool });
    cleanups.push(async () => restarted.close().catch(() => undefined));
    await restarted.listen();
    const restartedDetail = await fetchJson<RunDetailResponse>(
      `${restarted.url}/api/runs/${runId}`,
      harness.operatorToken,
    );
    expect(restartedDetail.run.status).toBe("completed");
    expect(restartedDetail.run.result?.summary).toBe(detail.run.result?.summary);
    const restartedReplay = await fetchJson<{ events: BridgeEvent[] }>(
      `${restarted.url}/api/runs/${runId}/events?after=${allEvents.length - 2}&limit=10`,
      harness.operatorToken,
    );
    expect(restartedReplay.events.at(-1)?.type).toBe("run_finalized");
    expect(logs.join("\n")).not.toContain(secret);
    expect(logs.join("\n")).not.toContain(RUNNER_TOKEN);
  });

  it("rejects invalid runner tokens and insecure configs without printing credentials or listening", async () => {
    const harness = await createHarness();
    const badToken = "wrong-runner-token-0123456789";
    const logs: string[] = [];
    const rejected = new RemoteRunner({
      bridgeConfig: harness.bridgeConfig,
      remoteConfig: runnerRemoteConfig(harness, { runnerToken: badToken }),
      env: { FAKE_PI_ARGV_LOG: harness.argvLog },
      onLog: (line) => logs.push(line),
    });
    rejected.start();
    const result = await rejected.stopped;
    expect(result.exitCode).toBe(1);
    expect(logs.join("\n")).not.toContain(badToken);
    expect(logs.join("\n")).not.toContain(RUNNER_TOKEN);
    const runs = await fetchJson<{ runs: unknown[] }>(
      `${harness.server.url}/api/runs`,
      harness.operatorToken,
    );
    expect(runs.runs).toEqual([]);

    // CLI setup failure: starts no listener and prints no credential value.
    const setupFailure = await runCli(
      ["--remote", "--cwd", harness.targetDir, "--pi-bin", fakePi],
      {
        PATH: process.env.PATH,
        CONTROL_PLANE_URL: "http://console.example.com",
        CONTROL_PLANE_RUNNER_TOKEN: "cli-config-secret-token-0123456789",
      },
    );
    expect(setupFailure.code).toBe(1);
    expect(setupFailure.output).not.toContain("cli-config-secret-token-0123456789");
    expect(setupFailure.output).not.toContain("listening");
  });

  it("handles inactivity timeout without a browser and reaches signal handling for cancellation", async () => {
    const harness = await createHarness();

    // Timeout path with no browser connected.
    const timeoutRunner = new RemoteRunner({
      bridgeConfig: harness.bridgeConfig,
      remoteConfig: runnerRemoteConfig(harness, {
        githubRunId: 3001,
        inactivityTimeoutMs: 150,
      }),
      env: { FAKE_PI_ARGV_LOG: harness.argvLog },
    });
    timeoutRunner.start();
    const timeoutRunId = await waitForRunByGithubId(harness, 3001);
    const timeoutResult = await timeoutRunner.stopped;
    expect(timeoutResult.exitCode).toBe(1);
    const timeoutDetail = await fetchJson<RunDetailResponse>(
      `${harness.server.url}/api/runs/${timeoutRunId}`,
      harness.operatorToken,
    );
    expect(timeoutDetail.run.status).toBe("failed");
    expect(timeoutDetail.run.result).toMatchObject({
      status: "failed",
      reason: "inactivity_timeout",
    });

    // Spawn the real CLI, start Pi, then send SIGTERM (job cancellation).
    expect(existsSync(cliJs)).toBe(true);
    const cliProcess = spawn(
      process.execPath,
      [
        cliJs,
        "--remote",
        "--cwd",
        harness.targetDir,
        "--pi-bin",
        fakePi,
        "--session-dir",
        harness.sessionDir,
        "--artifact-dir",
        join(harness.tempDir, "cli-artifacts"),
        "--repository-owner",
        "acme",
        "--repository-name",
        "target",
        "--repository-id",
        "42",
        "--github-run-id",
        "3002",
        "--github-run-attempt",
        "1",
        "--run-ref",
        "main",
        "--run-sha",
        "a".repeat(40),
        "--model",
        "fake-model",
        "--inactivity-timeout-ms",
        "0",
        "--final-ack-timeout-ms",
        "2000",
        "--heartbeat-interval-ms",
        "5000",
      ],
      {
        // This CLI belongs only to the disposable server. Never inherit the
        // host's workflow registration, objective, or OIDC request settings.
        env: {
          PATH: process.env.PATH,
          CONTROL_PLANE_URL: harness.server.url,
          CONTROL_PLANE_RUNNER_TOKEN: harness.runnerToken,
          RUN_ARTIFACT_DIR: join(harness.tempDir, "cli-artifacts"),
          FAKE_PI_ARGV_LOG: join(harness.tempDir, "cli-argv.jsonl"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let cliOutput = "";
    cliProcess.stdout.on("data", (chunk: Buffer) => {
      cliOutput += chunk.toString();
    });
    cliProcess.stderr.on("data", (chunk: Buffer) => {
      cliOutput += chunk.toString();
    });
    cleanups.push(() => {
      if (cliProcess.exitCode === null) cliProcess.kill("SIGKILL");
    });

    const cliRunId = await waitForRunByGithubId(harness, 3002);
    const operator = await connectOperator(harness, cliRunId);
    cleanups.push(() => operator.close());
    await commandAck(operator, { type: "start" });
    await operator.waitForEvent(
      (event) => event.type === "run_state" && event.payload.status === "ready",
    );
    const cliArgvPath = join(harness.tempDir, "cli-argv.jsonl");
    await waitFor(() => existsSync(cliArgvPath), 30_000, "CLI Pi argv log");
    const cliPid = (
      JSON.parse(readFileSync(cliArgvPath, "utf8").trim().split("\n")[0] ?? "{}") as {
        pid?: number;
      }
    ).pid;
    expect(cliPid).toBeDefined();
    expect(pidExists(cliPid ?? 0)).toBe(true);

    const exitPromise = new Promise<number | null>((resolveExit) => {
      cliProcess.once("exit", (code) => resolveExit(code));
    });
    cliProcess.kill("SIGTERM");
    const exitCode = await exitPromise;
    expect(exitCode).toBe(0);
    await waitFor(() => !pidExists(cliPid ?? 0), 2_000, "cancelled CLI Pi cleanup");
    expect(cliOutput).not.toContain(RUNNER_TOKEN);

    const cancelledDetail = await fetchJson<RunDetailResponse>(
      `${harness.server.url}/api/runs/${cliRunId}`,
      harness.operatorToken,
    );
    expect(cancelledDetail.run.status).toBe("cancelled");
    expect(cancelledDetail.run.result).toMatchObject({
      status: "cancelled",
      reason: "SIGTERM",
    });
  });
});

function runCli(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [cliJs, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.once("error", rejectRun);
    child.once("exit", (code) => resolveRun({ code, output }));
  });
}
