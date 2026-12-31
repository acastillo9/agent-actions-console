import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  RunStore,
  type RunUiState,
  validateBridgeEvent,
  type BridgeEvent,
  type BrowserCommand,
  type ControlToRunnerFrame,
  type EventPayloads,
  type EventType,
  type RunnerRegistration,
  type RunnerToControlFrame,
} from "@agent-actions-console/protocol";
import {
  CommandsRepository,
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

interface ServerContext {
  server: ControlPlaneServer;
  db: TestDatabase;
  url: string;
  wsUrl: string;
  runnerWsUrl: string;
  webDir: string;
}

async function startServer(
  overrides: Partial<ControlPlaneConfigInput> = {},
  options: { withWeb?: boolean; cancelledOfflineGraceMs?: number } = {},
): Promise<ServerContext> {
  const db = await createTestDatabase();
  cleanups.push(db.cleanup);
  const webDir = mkdtempSync(join(tmpdir(), "aac-cp-web-"));
  mkdirSync(webDir, { recursive: true });
  writeFileSync(join(webDir, "index.html"), "<!doctype html><title>Console E2E Marker</title>");
  cleanups.push(async () => rmSync(webDir, { recursive: true, force: true }));
  const config = createControlPlaneConfig(
    {
      databaseUrl: db.url,
      operatorToken: OPERATOR_TOKEN,
      runnerToken: RUNNER_TOKEN,
      host: "127.0.0.1",
      port: 0,
      heartbeatIntervalMs: 5_000,
      runnerOfflineTimeoutMs: 5_000,
      maxPageLimit: 50,
      defaultPageLimit: 20,
      ...(options.withWeb === true ? { webDir } : {}),
      ...overrides,
    },
    process.cwd(),
  );
  const server = new ControlPlaneServer({
    config,
    pool: db.pool,
    ...(options.cancelledOfflineGraceMs !== undefined
      ? { cancelledOfflineGraceMs: options.cancelledOfflineGraceMs }
      : {}),
  });
  cleanups.push(async () => {
    await server.close().catch(() => undefined);
  });
  await server.listen();
  return {
    server,
    db,
    url: server.url,
    wsUrl: server.wsUrl,
    runnerWsUrl: server.runnerWsUrl,
    webDir,
  };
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

function registration(overrides: Partial<RunnerRegistration> = {}): RunnerRegistration {
  return {
    repository: { owner: "acme", name: "target", id: 42 },
    githubRunId: 1000,
    githubRunAttempt: 1,
    ref: "main",
    sha: "a".repeat(40),
    target: "/tmp/target",
    objective: "Make a safe edit",
    model: "fake-model",
    executionMode: "inline",
    ...overrides,
  };
}

interface Waiter<T> {
  predicate: (value: T) => boolean;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class CollectingSocket<T> {
  readonly values: T[] = [];
  readonly rawValues: string[] = [];
  readonly ws: WebSocket;
  private readonly waiters = new Set<Waiter<T>>();
  private readonly closeWaiters: Array<(code: number, reason: string) => void> = [];
  private closeInfo: { code: number; reason: string } | null = null;
  readonly closed: Promise<{ code: number; reason: string }>;

  constructor(ws: WebSocket) {
    this.ws = ws;
    this.closed = new Promise((resolve) => {
      ws.on("close", (code, reason) => {
        const info = { code, reason: reason.toString() };
        this.closeInfo = info;
        resolve(info);
        for (const waiter of this.waiters) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`socket closed (${code}) while waiting`));
        }
        this.waiters.clear();
        for (const resolveClose of this.closeWaiters) resolveClose(info.code, info.reason);
        this.closeWaiters.length = 0;
      });
    });
    ws.on("message", (data) => {
      const text = rawDataToString(data);
      this.rawValues.push(text);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      this.pushValue(parsed as T);
    });
    ws.on("error", () => undefined);
  }

  private pushValue(value: T): void {
    this.values.push(value);
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(value)) {
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        waiter.resolve(value);
      }
    }
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  sendJson(value: unknown): void {
    this.ws.send(JSON.stringify(value));
  }

  waitFor(
    predicate: (value: T) => boolean,
    timeoutMs = 3_000,
    from = 0,
  ): Promise<T> {
    const existing = this.values.slice(from).find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise<T>((resolve, reject) => {
      const waiter: Waiter<T> = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error("Timed out waiting for socket frame"));
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  waitClose(timeoutMs = 3_000): Promise<{ code: number; reason: string }> {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Socket did not close")), timeoutMs);
      this.closeWaiters.push((code, reason) => {
        clearTimeout(timer);
        resolve({ code, reason });
      });
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close(1000, "test complete");
    }
    await Promise.race([
      this.closed,
      new Promise<void>((resolve) => setTimeout(resolve, 300)),
    ]);
  }
}

function rawDataToString(data: WebSocket.RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

function openSocket<T = unknown>(
  url: string,
  headers: Record<string, string>,
  options: { autoPong?: boolean } = {},
): Promise<{ ws: WebSocket; socket: CollectingSocket<T>; responseStatus: number | null }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers,
      ...(options.autoPong !== undefined ? { autoPong: options.autoPong } : {}),
    });
    // Attach message/close listeners before "open" resolves so immediate
    // server-pushed frames (such as operator connection_state) are never missed.
    const socket = new CollectingSocket<T>(ws);
    let settled = false;
    ws.once("open", () => {
      if (settled) return;
      settled = true;
      resolve({ ws, socket, responseStatus: 101 });
    });
    ws.once("unexpected-response", (_request, response) => {
      if (settled) return;
      settled = true;
      const status = response.statusCode ?? 0;
      response.resume();
      ws.terminate();
      resolve({ ws, socket, responseStatus: status });
    });
    ws.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

interface RunnerClient extends CollectingSocket<ControlToRunnerFrame> {
  runId: string;
  nextSequence: number;
}

async function connectRunner(
  ctx: ServerContext,
  reg: RunnerRegistration = registration(),
): Promise<RunnerClient> {
  const opened = await openSocket<ControlToRunnerFrame>(ctx.runnerWsUrl, {
    Authorization: `Bearer ${RUNNER_TOKEN}`,
  });
  expect(opened.responseStatus).toBe(101);
  const client = opened.socket as RunnerClient;
  client.runId = "";
  client.nextSequence = 1;
  client.sendJson({
    protocolVersion: PROTOCOL_VERSION,
    type: "runner_register",
    registration: reg,
  } satisfies RunnerToControlFrame);
  const registered = await client.waitFor((frame) => frame.type === "runner_registered");
  if (registered.type !== "runner_registered") throw new Error("expected registered");
  client.runId = registered.runId;
  return client;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type CommandInput = DistributiveOmit<BrowserCommand, "protocolVersion" | "commandId">;

interface OperatorClient extends CollectingSocket<BridgeEvent> {
  sendCommand(command: CommandInput, commandId?: string): string;
  resume(afterSequence: number, runId?: string): Promise<BridgeEvent>;
}

let commandCounter = 0;
function nextCommandId(): string {
  commandCounter += 1;
  return `test-cmd-${commandCounter}`;
}

async function connectOperator(
  ctx: ServerContext,
  runId: string,
  options: { resume?: boolean; token?: string } = {},
): Promise<OperatorClient> {
  const opened = await openSocket<BridgeEvent>(`${ctx.wsUrl}?runId=${encodeURIComponent(runId)}`, {
    Authorization: `Bearer ${options.token ?? OPERATOR_TOKEN}`,
  });
  expect(opened.responseStatus).toBe(101);
  const client = opened.socket as OperatorClient;
  client.sendCommand = (command, commandId = nextCommandId()) => {
    client.sendJson({
      ...command,
      protocolVersion: PROTOCOL_VERSION,
      commandId,
    });
    return commandId;
  };
  client.resume = async (afterSequence, requestedRunId) => {
    const commandId = client.sendCommand({
      type: "resume",
      afterSequence,
      ...(requestedRunId !== undefined ? { runId: requestedRunId } : {}),
    });
    return client.waitFor(
      (event) =>
        event.type === "command_ack" && event.payload.commandId === commandId,
      3_000,
    );
  };
  if (options.resume !== false) {
    await client.waitFor(
      (event) => event.type === "connection_state",
    );
    await client.resume(0);
  }
  return client;
}

async function sendRunnerEvent(
  runner: RunnerClient,
  event: BridgeEvent,
): Promise<void> {
  const ackCountBefore = runner.values.filter((f) => f.type === "runner_event_ack").length;
  runner.sendJson({
    protocolVersion: PROTOCOL_VERSION,
    type: "runner_event",
    event,
  } satisfies RunnerToControlFrame);
  await waitForCondition(
    () =>
      runner.values.filter((f) => f.type === "runner_event_ack").length > ackCountBefore &&
      runner.values.some(
        (frame) =>
          frame.type === "runner_event_ack" && frame.sequence === event.sequence,
      ),
    3_000,
    `ack for sequence ${event.sequence}`,
  );
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
  label = "condition",
): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function fetchJson<T>(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: T; response: Response }> {
  const response = await fetch(url, { headers });
  const text = await response.text();
  let body: T;
  try {
    body = JSON.parse(text) as T;
  } catch {
    body = text as unknown as T;
  }
  return { status: response.status, body, response };
}

describe("control plane HTTP, auth, and WebSocket relay", () => {
  it("enforces auth, hides secrets, serves SPA fallback, and has no CORS headers", async () => {
    const ctx = await startServer({}, { withWeb: true });

    const health = await fetchJson<Record<string, unknown>>(`${ctx.url}/healthz`);
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ ok: true, protocolVersion: PROTOCOL_VERSION });
    const healthText = JSON.stringify(health.body);
    expect(healthText).not.toContain(OPERATOR_TOKEN);
    expect(healthText).not.toContain(RUNNER_TOKEN);
    expect(healthText).not.toContain("postgres");

    const ready = await fetchJson<{ ready: boolean }>(`${ctx.url}/readyz`);
    expect(ready.status).toBe(200);
    expect(ready.body.ready).toBe(true);

    // Unauthenticated and wrong-token API access is rejected.
    expect((await fetchJson(`${ctx.url}/api/runs`)).status).toBe(401);
    expect(
      (await fetchJson(`${ctx.url}/api/runs`, { Authorization: `Bearer ${RUNNER_TOKEN}` })).status,
    ).toBe(401);
    const withBearer = await fetchJson<{ runs: unknown[] }>(`${ctx.url}/api/runs`, {
      Authorization: `Bearer ${OPERATOR_TOKEN}`,
    });
    expect(withBearer.status).toBe(200);
    expect(withBearer.body.runs).toEqual([]);

    // Login exchanges the token for an HttpOnly cookie; tokens never echo.
    const wrongLogin = await fetch(`${ctx.url}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "wrong-token-0123456789" }),
    });
    expect(wrongLogin.status).toBe(401);
    expect(await wrongLogin.text()).not.toContain(OPERATOR_TOKEN);

    const login = await fetch(`${ctx.url}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: OPERATOR_TOKEN }),
    });
    expect(login.status).toBe(200);
    const setCookie = login.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(await login.text()).not.toContain(OPERATOR_TOKEN);
    const cookie = setCookie.split(";")[0] ?? "";

    const session = await fetchJson<{ authenticated: boolean }>(`${ctx.url}/api/session`, {
      Cookie: cookie,
    });
    expect(session.body.authenticated).toBe(true);
    const runsWithCookie = await fetchJson<{ runs: unknown[] }>(`${ctx.url}/api/runs`, {
      Cookie: cookie,
    });
    expect(runsWithCookie.status).toBe(200);
    expect(runsWithCookie.response.headers.get("access-control-allow-origin")).toBeNull();

    // Tokens in query parameters are rejected even with valid auth.
    expect(
      (
        await fetchJson(`${ctx.url}/api/runs?token=${OPERATOR_TOKEN}`, {
          Cookie: cookie,
        })
      ).status,
    ).toBe(400);

    // Same-origin static web build and SPA fallback for /runs/:id.
    const root = await fetch(`${ctx.url}/`, { headers: { Accept: "text/html" } });
    expect(root.status).toBe(200);
    expect(await root.text()).toContain("Console E2E Marker");
    const spa = await fetch(
      `${ctx.url}/runs/00000000-0000-4000-8000-000000000000`,
      { headers: { Accept: "text/html" } },
    );
    expect(spa.status).toBe(200);
    expect(await spa.text()).toContain("Console E2E Marker");
    const apiNotFound = await fetchJson(`${ctx.url}/api/unknown`, {
      Authorization: `Bearer ${OPERATOR_TOKEN}`,
    });
    expect(apiNotFound.status).toBe(404);
    expect(apiNotFound.body).toEqual({ error: "NOT_FOUND" });

    // WebSocket handshakes reject invalid tokens, query tokens, and bad origins.
    const noToken = await openSocket(ctx.runnerWsUrl, {});
    expect(noToken.responseStatus).toBe(401);
    noToken.ws.terminate();
    const queryToken = await openSocket(`${ctx.runnerWsUrl}?runner_token=${RUNNER_TOKEN}`, {
      Authorization: `Bearer ${RUNNER_TOKEN}`,
    });
    expect(queryToken.responseStatus).toBe(400);
    queryToken.ws.terminate();
    const badOrigin = await openSocket(ctx.runnerWsUrl, {
      Authorization: `Bearer ${RUNNER_TOKEN}`,
      Origin: "https://evil.example.com",
    });
    expect(badOrigin.responseStatus).toBe(403);
    badOrigin.ws.terminate();
    const operatorNoAuth = await openSocket(`${ctx.wsUrl}?runId=00000000-0000-4000-8000-000000000000`, {});
    expect(operatorNoAuth.responseStatus).toBe(401);
    operatorNoAuth.ws.terminate();
  });

  it("requires viewer access and returns full safe run detail with an empty snapshot", async () => {
    const ctx = await startServer();
    const { runId } = await connectRunner(ctx);
    const url = `${ctx.url}/api/runs/${runId}`;
    const headers = { Authorization: `Bearer ${OPERATOR_TOKEN}` };
    expect((await fetchJson(`${url}/snapshot`)).status).toBe(401);
    expect((await fetchJson(`${ctx.url}/api/runs/not-a-uuid/snapshot`, headers)).status).toBe(404);
    expect((await fetchJson(`${ctx.url}/api/runs/11111111-1111-4111-8111-111111111111/snapshot`, headers)).status).toBe(404);
    const detail = await fetchJson<{ run: unknown }>(url, headers);
    const snapshot = await fetchJson(`${url}/snapshot`, headers);
    expect(snapshot.status).toBe(200);
    expect(snapshot.response.headers.get("cache-control")).toBe("no-store");
    expect(snapshot.body).toEqual({ run: detail.body.run, state: new RunStore().getSnapshot(), atSequence: 0 });
    expect(JSON.stringify(snapshot.body)).not.toContain("resumeAnswer\"");
  });

  it("reduces redacted durable history across batches and pins the cursor against concurrent appends", async () => {
    const ctx = await startServer();
    const runner = await connectRunner(ctx);
    const { runId } = runner;
    await sendRunnerEvent(runner, makeEvent(runId, 1, "message_completed", {
      messageId: "user", role: "user", text: `do not leak ${RUNNER_TOKEN}`,
    }));
    await ctx.db.pool.query(
      `INSERT INTO run_events (run_id, sequence, type, timestamp, payload, size_bytes, hash)
       SELECT $1, n, 'assistant_delta', '2026-12-30T00:00:00Z',
              '{"messageId":"answer","contentIndex":0,"kind":"text","delta":"a"}', 220, 'fixture'
       FROM generate_series(2,202) n`, [runId],
    );
    await ctx.db.pool.query("UPDATE runs SET latest_sequence=202 WHERE id=$1", [runId]);
    const store = new RunStore();
    for (const event of await ctx.server.events.allEvents(runId)) store.applyEvent(event);
    // Force a write between loading the run and finishing the HTTP response.
    const checkpoints = ctx.server.checkpoints;
    const original = checkpoints.findLatestBySourceRun.bind(checkpoints);
    checkpoints.findLatestBySourceRun = async (...args) => {
      await sendRunnerEvent(runner, makeEvent(runId, 203, "assistant_delta", {
        messageId: "answer", contentIndex: 0, kind: "text", delta: "b",
      }));
      return original(...args);
    };
    const snapshot = await fetchJson<{ run: { latestSequence: number }; state: RunUiState; atSequence: number }>(
      `${ctx.url}/api/runs/${runId}/snapshot`, { Authorization: `Bearer ${OPERATOR_TOKEN}` },
    );
    expect(snapshot.status).toBe(200);
    const { run, state, atSequence } = snapshot.body;
    expect(atSequence).toBe(202);
    expect(run.latestSequence).toBe(atSequence);
    expect(state.lastSequence).toBe(atSequence);
    expect(state.messages[1]?.text).toBe("a".repeat(201));
    expect(JSON.stringify(state)).toBe(JSON.stringify(store.getSnapshot()));
    expect(JSON.stringify(snapshot.body)).not.toContain(RUNNER_TOKEN);
    expect(state.messages[0]?.text).toContain("[REDACTED]");
    expect(await ctx.server.events.count(runId)).toBe(203);
  });

  it("never serves a partial snapshot for a gapped or over-budget cursor", async () => {
    const ctx = await startServer();
    const { runId } = await connectRunner(ctx);
    const url = `${ctx.url}/api/runs/${runId}/snapshot`;
    const headers = { Authorization: `Bearer ${OPERATOR_TOKEN}` };
    await ctx.db.pool.query("UPDATE runs SET latest_sequence=1 WHERE id=$1", [runId]);
    expect(await fetchJson(url, headers)).toMatchObject({
      status: 409, body: { error: "SNAPSHOT_UNAVAILABLE" },
    });
    await ctx.db.pool.query("UPDATE runs SET latest_sequence=100001 WHERE id=$1", [runId]);
    expect(await fetchJson(url, headers)).toMatchObject({
      status: 413, body: { error: "SNAPSHOT_TOO_LARGE" },
    });
  });

  it("rejects an oversized serialized UI even when its event stream fits the input budget", async () => {
    const ctx = await startServer();
    const { runId } = await connectRunner(ctx);
    // The 8.6 MB in-flight message appears both as text and as an editable block.
    await ctx.db.pool.query(
      `INSERT INTO run_events (run_id, sequence, type, timestamp, payload, size_bytes, hash)
       SELECT $1, n, 'assistant_delta', '2026-12-30T00:00:00Z',
              jsonb_build_object('messageId','m','contentIndex',0,'kind','text','delta',repeat('a',200000)),
              200200, 'fixture' FROM generate_series(1,43) n`, [runId],
    );
    await ctx.db.pool.query("UPDATE runs SET latest_sequence=43 WHERE id=$1", [runId]);
    const snapshot = await fetchJson(`${ctx.url}/api/runs/${runId}/snapshot`, {
      Authorization: `Bearer ${OPERATOR_TOKEN}`,
    });
    expect(snapshot.status).toBe(413);
    expect(snapshot.body).toEqual({ error: "SNAPSHOT_TOO_LARGE" });
  });

  it("falls back before high-cardinality tool histories exhaust the reducer work budget", async () => {
    const ctx = await startServer();
    const { runId } = await connectRunner(ctx);
    await ctx.db.pool.query(
      `INSERT INTO run_events (run_id, sequence, type, timestamp, payload, size_bytes, hash)
       SELECT $1, n, 'tool_start', '2026-12-30T00:00:00Z',
              jsonb_build_object('toolCallId',n::text,'toolName','build','args',''), 200, 'fixture'
       FROM generate_series(1,5000) n`, [runId],
    );
    await ctx.db.pool.query("UPDATE runs SET latest_sequence=5000 WHERE id=$1", [runId]);
    const snapshot = await fetchJson(`${ctx.url}/api/runs/${runId}/snapshot`, {
      Authorization: `Bearer ${OPERATOR_TOKEN}`,
    });
    expect(snapshot.status).toBe(413);
    expect(snapshot.body).toEqual({ error: "SNAPSHOT_TOO_LARGE" });
  });

  it("excludes buffered overlap already covered by an accepted resume cursor", async () => {
    const ctx = await startServer();
    const runner = await connectRunner(ctx);
    const operator = await connectOperator(ctx, runner.runId, { resume: false });
    await operator.waitFor((event) => event.type === "connection_state");
    await sendRunnerEvent(runner, makeEvent(runner.runId, 1, "agent_start", {}));
    await operator.resume(1);
    await sendRunnerEvent(runner, makeEvent(runner.runId, 2, "agent_end", { willRetry: false }));
    await operator.waitFor((event) => event.sequence === 2);
    expect(operator.values.filter((event) => event.sequence > 0).map((event) => event.sequence)).toEqual([2]);
  });

  it("persists relayed events, deduplicates retries, replays after restart, and bounds pagination", async () => {
    const ctx = await startServer();
    const runner = await connectRunner(ctx);
    const runId = runner.runId;
    const operator = await connectOperator(ctx, runId);

    const stateEvent = makeEvent(runId, 1, "run_state", {
      status: "ready",
      agentActive: false,
      sessionId: "sess-1",
      sessionFile: "/tmp/session.jsonl",
      model: "fake-model",
      cwd: "/tmp/target",
      queue: { steering: [], followUp: [] },
      pendingDialogIds: [],
      lastError: null,
    });
    await sendRunnerEvent(runner, stateEvent);
    await operator.waitFor((event) => event.type === "run_state" && event.sequence === 1);

    const detail = await fetchJson<{ run: Record<string, unknown> }>(
      `${ctx.url}/api/runs/${runId}`,
      { Authorization: `Bearer ${OPERATOR_TOKEN}` },
    );
    expect(detail.status).toBe(200);
    expect(detail.body.run).toMatchObject({
      id: runId,
      runId,
      status: "ready",
      latestSequence: 1,
      ref: "main",
      model: "fake-model",
      objective: "Make a safe edit",
    });
    const detailText = JSON.stringify(detail.body);
    expect(detailText).not.toContain(OPERATOR_TOKEN);
    expect(detailText).not.toContain(RUNNER_TOKEN);

    const list = await fetchJson<{ runs: Array<Record<string, unknown>> }>(
      `${ctx.url}/api/runs`,
      { Authorization: `Bearer ${OPERATOR_TOKEN}` },
    );
    expect(list.body.runs).toHaveLength(1);
    expect(list.body.runs[0]).not.toHaveProperty("result");
    expect(list.body.runs[0]).not.toHaveProperty("objective");
    expect(JSON.stringify(list.body)).not.toContain("payload");
    expect(JSON.stringify(list.body)).not.toContain('"events"');

    const second = makeEvent(runId, 2, "message_completed", {
      messageId: "m1",
      role: "assistant",
      text: "Hello durable world",
    });
    await sendRunnerEvent(runner, second);
    await operator.waitFor((event) => event.sequence === 2);

    // Idempotent redelivery is acknowledged but neither duplicated nor rebroadcast.
    const broadcastCountBefore = operator.values.filter((e) => e.sequence === 2).length;
    await sendRunnerEvent(runner, second);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(operator.values.filter((e) => e.sequence === 2)).toHaveLength(broadcastCountBefore);

    const eventsBeforeRestart = await fetchJson<{
      events: BridgeEvent[];
      hasMore: boolean;
      latestSequence: number;
      limit: number;
    }>(`${ctx.url}/api/runs/${runId}/events?after=0&limit=100000`, {
      Authorization: `Bearer ${OPERATOR_TOKEN}`,
    });
    expect(eventsBeforeRestart.status).toBe(200);
    expect(eventsBeforeRestart.body.events.map((e) => e.sequence)).toEqual([1, 2]);
    expect(eventsBeforeRestart.body.limit).toBe(50);
    expect(eventsBeforeRestart.body.hasMore).toBe(false);
    expect(eventsBeforeRestart.body.latestSequence).toBe(2);

    const paged = await fetchJson<{ events: BridgeEvent[]; hasMore: boolean }>(
      `${ctx.url}/api/runs/${runId}/events?after=0&limit=1`,
      { Authorization: `Bearer ${OPERATOR_TOKEN}` },
    );
    expect(paged.body.events.map((e) => e.sequence)).toEqual([1]);
    expect(paged.body.hasMore).toBe(true);
    const badAfter = await fetchJson(`${ctx.url}/api/runs/${runId}/events?after=-1`, {
      Authorization: `Bearer ${OPERATOR_TOKEN}`,
    });
    expect(badAfter.status).toBe(400);
    expect(
      (
        await fetchJson(`${ctx.url}/api/runs/${runId}/events?after=0&limit=nope`, {
          Authorization: `Bearer ${OPERATOR_TOKEN}`,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetchJson(`${ctx.url}/api/runs/not-a-uuid`, {
          Authorization: `Bearer ${OPERATOR_TOKEN}`,
        })
      ).status,
    ).toBe(404);

    // Restart the control plane against the same database and replay durable history.
    await operator.close();
    await runner.close();
    await ctx.server.close();

    const config = createControlPlaneConfig(
      {
        databaseUrl: ctx.db.url,
        operatorToken: OPERATOR_TOKEN,
        runnerToken: RUNNER_TOKEN,
        host: "127.0.0.1",
        port: 0,
        heartbeatIntervalMs: 5_000,
        runnerOfflineTimeoutMs: 5_000,
        maxPageLimit: 50,
        defaultPageLimit: 20,
      },
      process.cwd(),
    );
    const restarted = new ControlPlaneServer({ config, pool: ctx.db.pool });
    cleanups.push(async () => restarted.close().catch(() => undefined));
    await restarted.listen();
    const restartedCtx: ServerContext = {
      ...ctx,
      server: restarted,
      url: restarted.url,
      wsUrl: restarted.wsUrl,
      runnerWsUrl: restarted.runnerWsUrl,
    };

    const replay = await fetchJson<{ events: BridgeEvent[]; latestSequence: number }>(
      `${restartedCtx.url}/api/runs/${runId}/events?after=1&limit=20`,
      { Authorization: `Bearer ${OPERATOR_TOKEN}` },
    );
    expect(replay.body.events.map((e) => e.sequence)).toEqual([2]);
    expect(replay.body.events[0]?.type).toBe("message_completed");

    const operatorAfterRestart = await connectOperator(restartedCtx, runId, { resume: false });
    await operatorAfterRestart.waitFor((event) => event.type === "connection_state");
    const resumeAck = await operatorAfterRestart.resume(1);
    expect(resumeAck.sequence).toBe(0);
    expect(resumeAck.type).toBe("command_ack");
    if (resumeAck.type === "command_ack") {
      expect(resumeAck.payload.data).toMatchObject({ replayed: 1, latestSequence: 2 });
    }
    const replayed = operatorAfterRestart.values
      .filter((event) => event.sequence > 0)
      .map((event) => event.sequence);
    expect(replayed).toEqual([2]);

    // Reconnecting the runner restores history from the durable high-water mark.
    const reconnected = await connectRunner(restartedCtx, registration({ runId }));
    const registeredFrame = reconnected.values.find((f) => f.type === "runner_registered");
    expect(registeredFrame).toMatchObject({ runId, lastPersistedSequence: 2 });
    const third = makeEvent(runId, 3, "diagnostic", {
      level: "info",
      source: "process",
      message: "after restart",
    });
    await sendRunnerEvent(reconnected, third);
    await operatorAfterRestart.waitFor((event) => event.sequence === 3);
  });

  it("routes commands to the matching runner, deduplicates idempotently, and redelivers pending commands on reconnect", async () => {
    const ctx = await startServer();
    const runnerA = await connectRunner(ctx, registration({ githubRunId: 2001 }));
    const runnerB = await connectRunner(
      ctx,
      registration({ githubRunId: 2002, repository: { owner: "acme", name: "other", id: 43 } }),
    );
    const operatorA = await connectOperator(ctx, runnerA.runId);
    const operatorB = await connectOperator(ctx, runnerB.runId);

    // Operator A's command reaches only runner A.
    const commandIdA = operatorA.sendCommand(
      { type: "prompt", message: "run A only" },
      "cmd-run-a",
    );
    const commandFrame = await runnerA.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.commandId === commandIdA,
    );
    expect(commandFrame).toMatchObject({
      type: "runner_command",
      command: { type: "prompt", message: "run A only" },
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(
      runnerB.values.some(
        (frame) => frame.type === "runner_command" && frame.command.commandId === commandIdA,
      ),
    ).toBe(false);
    expect(
      operatorB.values.some(
        (event) => event.type === "command_ack" && event.payload.commandId === commandIdA,
      ),
    ).toBe(false);

    // Runner A acknowledges via a logged event; the command row completes.
    const ackEvent = makeEvent(runnerA.runId, 1, "command_ack", {
      commandId: commandIdA,
      commandType: "prompt",
      data: { disposition: "started" },
    });
    await sendRunnerEvent(runnerA, ackEvent);
    const deliveredAck = await operatorA.waitFor(
      (event) => event.type === "command_ack" && event.payload.commandId === commandIdA,
    );
    expect(deliveredAck.sequence).toBe(1);
    const commands = new CommandsRepository(ctx.db.pool);
    const stored = await commands.find(runnerA.runId, commandIdA);
    expect(stored?.state).toBe("completed");
    expect(stored?.result).toEqual({ disposition: "started" });

    // Duplicate completed command returns transient duplicate ack without touching the runner.
    const runnerACommandsBefore = runnerA.values.filter(
      (frame) => frame.type === "runner_command",
    ).length;
    const dupCommandId = operatorA.sendCommand(
      { type: "prompt", message: "run A only" },
      "cmd-run-a",
    );
    expect(dupCommandId).toBe("cmd-run-a");
    const duplicateAck = await operatorA.waitFor(
      (event) =>
        event.type === "command_ack" &&
        event.payload.commandId === "cmd-run-a" &&
        event.payload.duplicate === true &&
        event.sequence === 0,
    );
    expect(duplicateAck.type).toBe("command_ack");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(
      runnerA.values.filter((frame) => frame.type === "runner_command").length,
    ).toBe(runnerACommandsBefore);

    // Reusing the commandId with a different payload is rejected.
    operatorA.sendCommand({ type: "prompt", message: "different" }, "cmd-run-a");
    const conflictError = await operatorA.waitFor(
      (event) =>
        event.type === "command_error" &&
        event.payload.commandId === "cmd-run-a" &&
        event.payload.code === "DUPLICATE_COMMAND_ID",
    );
    expect(conflictError.sequence).toBe(0);

    // Closing an operator never aborts or disconnects the runner.
    await operatorA.close();
    const operatorA2 = await connectOperator(ctx, runnerA.runId);
    operatorA2.sendCommand({ type: "steer", message: "continue A" }, "cmd-a-2");
    await runnerA.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.commandId === "cmd-a-2",
    );

    // Pending command is redelivered if the runner drops before acknowledging.
    operatorB.sendCommand({ type: "prompt", message: "survive reconnect" }, "cmd-b-pending");
    await runnerB.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.commandId === "cmd-b-pending",
    );
    await runnerB.close();
    const disconnectDeadline = Date.now() + 2_000;
    let isDisconnected = false;
    while (Date.now() < disconnectDeadline) {
      const disconnectedDetail = await fetchJson<{ run: { status: string } }>(
        `${ctx.url}/api/runs/${runnerB.runId}`,
        { Authorization: `Bearer ${OPERATOR_TOKEN}` },
      );
      if (disconnectedDetail.body.run.status === "disconnected") {
        isDisconnected = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(isDisconnected).toBe(true);
    // Commands sent while the runner is disconnected are rejected transiently.
    const opB2 = await connectOperator(ctx, runnerB.runId);
    const rejectedId = opB2.sendCommand(
      { type: "prompt", message: "not while offline" },
      "cmd-b-offline",
    );
    const rejected = await opB2.waitFor(
      (event) =>
        event.type === "command_error" &&
        event.payload.commandId === rejectedId &&
        event.payload.code === "RUNNER_DISCONNECTED",
    );
    expect(rejected.sequence).toBe(0);

    // Reconnect runner B: CP redelivers the pending command and accepts its ack.
    const reconnectedB = await connectRunner(
      ctx,
      registration({
        githubRunId: 2002,
        repository: { owner: "acme", name: "other", id: 43 },
        runId: runnerB.runId,
      }),
    );
    const redelivered = await reconnectedB.waitFor(
      (frame) =>
        frame.type === "runner_command" && frame.command.commandId === "cmd-b-pending",
    );
    expect(redelivered.type).toBe("runner_command");
    const bAck = makeEvent(runnerB.runId, 1, "command_ack", {
      commandId: "cmd-b-pending",
      commandType: "prompt",
      data: { disposition: "started" },
    });
    await sendRunnerEvent(reconnectedB, bAck);
    await opB2.waitFor(
      (event) => event.type === "command_ack" && event.payload.commandId === "cmd-b-pending",
    );

    // Once finalized, commands are rejected and reconnect is refused.
    const finalEvent = makeEvent(runnerA.runId, 2, "run_finalized", {
      status: "completed",
      reason: "normal_completion",
      summary: "Done",
      branch: null,
      pullRequest: null,
      artifacts: [],
      error: null,
    });
    await sendRunnerEvent(runnerA, finalEvent);
    await operatorA2.waitFor((event) => event.type === "run_finalized");
    const terminalCommandId = operatorA2.sendCommand(
      { type: "prompt", message: "too late" },
      "cmd-terminal",
    );
    const terminalError = await operatorA2.waitFor(
      (event) =>
        event.type === "command_error" &&
        event.payload.commandId === terminalCommandId &&
        event.payload.code === "RUN_ALREADY_FINISHED",
    );
    expect(terminalError.sequence).toBe(0);

    const lateRunnerOpen = await openSocket<ControlToRunnerFrame>(ctx.runnerWsUrl, {
      Authorization: `Bearer ${RUNNER_TOKEN}`,
    });
    const lateRunner = lateRunnerOpen.socket;
    lateRunner.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_register",
      registration: registration({ runId: runnerA.runId, githubRunId: 2001 }),
    } satisfies RunnerToControlFrame);
    const lateError = await lateRunner.waitFor((frame) => frame.type === "runner_error");
    expect(lateError).toMatchObject({ type: "runner_error", code: "RUN_ALREADY_FINISHED" });
  });

  it("rejects a second runner writer, wrong identities, invalid frames, and enforces offline timeout", async () => {
    const ctx = await startServer({ runnerOfflineTimeoutMs: 250 });
    const runner = await connectRunner(ctx);
    const runId = runner.runId;

    // No hijack while the first runner is active.
    const second = await openSocket<ControlToRunnerFrame>(ctx.runnerWsUrl, {
      Authorization: `Bearer ${RUNNER_TOKEN}`,
    });
    const hijack = second.socket;
    hijack.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_register",
      registration: registration({ runId }),
    } satisfies RunnerToControlFrame);
    const hijackError = await hijack.waitFor((frame) => frame.type === "runner_error");
    expect(hijackError).toMatchObject({ code: "RUN_ALREADY_CONNECTED", fatal: true });
    await hijack.waitClose();

    // Mismatched identity or unknown run id is rejected.
    const wrongOpen = await openSocket<ControlToRunnerFrame>(ctx.runnerWsUrl, {
      Authorization: `Bearer ${RUNNER_TOKEN}`,
    });
    const wrong = wrongOpen.socket;
    wrong.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_register",
      registration: registration({
        runId,
        repository: { owner: "evil", name: "target", id: 42 },
      }),
    } satisfies RunnerToControlFrame);
    expect(await wrong.waitFor((frame) => frame.type === "runner_error")).toMatchObject({
      code: "INVALID_REGISTRATION",
    });

    // Events before registration are rejected.
    const unregisteredOpen = await openSocket<ControlToRunnerFrame>(ctx.runnerWsUrl, {
      Authorization: `Bearer ${RUNNER_TOKEN}`,
    });
    const unregistered = unregisteredOpen.socket;
    unregistered.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_event",
      event: makeEvent(runId, 1, "agent_start", {}),
    } satisfies RunnerToControlFrame);
    expect(await unregistered.waitFor((frame) => frame.type === "runner_error")).toMatchObject({
      code: "INVALID_REGISTRATION",
    });
    const invalidFrameOpen = await openSocket<ControlToRunnerFrame>(ctx.runnerWsUrl, {
      Authorization: `Bearer ${RUNNER_TOKEN}`,
    });
    const invalidFrame = invalidFrameOpen.socket;
    invalidFrame.sendJson({ protocolVersion: PROTOCOL_VERSION, type: "runner_register" });
    expect(await invalidFrame.waitFor((frame) => frame.type === "runner_error")).toMatchObject({
      code: "INVALID_FRAME",
    });

    // First runner remains active and functional.
    const stateEvent = makeEvent(runId, 1, "run_state", {
      status: "streaming",
      agentActive: true,
      sessionId: "s",
      sessionFile: null,
      model: "fake-model",
      cwd: "/tmp/target",
      queue: { steering: [], followUp: [] },
      pendingDialogIds: [],
      lastError: null,
    });
    await sendRunnerEvent(runner, stateEvent);
    const detail = await fetchJson<{ run: { status: string } }>(`${ctx.url}/api/runs/${runId}`, {
      Authorization: `Bearer ${OPERATOR_TOKEN}`,
    });
    expect(detail.body.run.status).toBe("running");

    // Half-open / silent runner is detected via heartbeat timeout and offline finalization.
    await runner.ws.terminate();
    await waitForCondition(
      () => runner.ws.readyState === WebSocket.CLOSED,
      1_000,
      "runner closed",
    );
    const deadline = Date.now() + 2_000;
    let failed = false;
    while (Date.now() < deadline) {
      const check = await fetchJson<{
        run: { status: string; endedAt: string | null; result: { reason: string } | null };
      }>(`${ctx.url}/api/runs/${runId}`, { Authorization: `Bearer ${OPERATOR_TOKEN}` });
      if (check.body.run.status === "failed" && check.body.run.endedAt !== null) {
        expect(check.body.run.result?.reason).toBe("runner_unreachable");
        failed = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(failed).toBe(true);

    const events = await fetchJson<{ events: BridgeEvent[] }>(
      `${ctx.url}/api/runs/${runId}/events?after=0&limit=20`,
      { Authorization: `Bearer ${OPERATOR_TOKEN}` },
    );
    const finalizedEvents = events.body.events.filter((event) => event.type === "run_finalized");
    expect(finalizedEvents).toHaveLength(1);
    expect(finalizedEvents[0]?.payload).toMatchObject({
      status: "failed",
      reason: "runner_unreachable",
    });

    // A finalized run refuses new runner registration.
    const reopened = await openSocket<ControlToRunnerFrame>(ctx.runnerWsUrl, {
      Authorization: `Bearer ${RUNNER_TOKEN}`,
    });
    const reopenedClient = reopened.socket;
    reopenedClient.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_register",
      registration: registration({ runId }),
    } satisfies RunnerToControlFrame);
    expect(await reopenedClient.waitFor((frame) => frame.type === "runner_error")).toMatchObject({
      code: "RUN_ALREADY_FINISHED",
    });
  });

  it("bounds slow or non-resuming operator buffers without stalling the runner", async () => {
    const ctx = await startServer({
      maxBufferedOperatorEvents: 3,
      runnerOfflineTimeoutMs: 10_000,
    });
    const runner = await connectRunner(ctx);
    const slowOpened = await openSocket<BridgeEvent>(
      `${ctx.wsUrl}?runId=${encodeURIComponent(runner.runId)}`,
      { Authorization: `Bearer ${OPERATOR_TOKEN}` },
    );
    const slow = slowOpened.socket;
    // Do not send resume: live events must be buffered and bounded.

    for (let i = 1; i <= 5; i += 1) {
      const event = makeEvent(runner.runId, i, "diagnostic", {
        level: "info",
        source: "process",
        message: `event ${i}`,
      });
      await sendRunnerEvent(runner, event);
    }
    const closed = await slow.waitClose(2_000);
    expect(closed.code).toBe(1013);
    const stored = await fetchJson<{ events: BridgeEvent[]; latestSequence: number }>(
      `${ctx.url}/api/runs/${runner.runId}/events?after=0&limit=20`,
      { Authorization: `Bearer ${OPERATOR_TOKEN}` },
    );
    expect(stored.body.events.map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(stored.body.latestSequence).toBe(5);
  });

  it("accepts an operator resume sent immediately on socket open without losing events", async () => {
    const ctx = await startServer();
    const runner = await connectRunner(ctx);
    const opened = await openSocket<BridgeEvent>(
      `${ctx.wsUrl}?runId=${encodeURIComponent(runner.runId)}`,
      { Authorization: `Bearer ${OPERATOR_TOKEN}` },
    );
    const operator = opened.socket;
    // Send resume immediately, before the server's initial bounds query finishes.
    operator.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      commandId: "early-resume",
      type: "resume",
      afterSequence: 0,
    });
    await operator.waitFor(
      (event) => event.type === "command_ack" && event.payload.commandId === "early-resume",
    );
    const stateEvent = makeEvent(runner.runId, 1, "run_state", {
      status: "ready",
      agentActive: false,
      sessionId: "s",
      sessionFile: null,
      model: "fake-model",
      cwd: "/tmp/target",
      queue: { steering: [], followUp: [] },
      pendingDialogIds: [],
      lastError: null,
    });
    await sendRunnerEvent(runner, stateEvent);
    const delivered = await operator.waitFor((event) => event.sequence === 1);
    expect(delivered.type).toBe("run_state");
  });

  it("rejects oversized runner events without persisting them", async () => {
    const ctx = await startServer({ maxEventBytes: 1_024 });
    const runner = await connectRunner(ctx);
    runner.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_event",
      event: makeEvent(runner.runId, 1, "diagnostic", {
        level: "info",
        source: "process",
        message: "x".repeat(2_000),
      }),
    } satisfies RunnerToControlFrame);
    const error = await runner.waitFor((frame) => frame.type === "runner_error");
    expect(error).toMatchObject({ code: "FRAME_TOO_LARGE", fatal: true });
    await runner.waitClose();
    const events = await fetchJson<{ events: BridgeEvent[] }>(
      `${ctx.url}/api/runs/${runner.runId}/events?after=0&limit=10`,
      { Authorization: `Bearer ${OPERATOR_TOKEN}` },
    );
    expect(events.body.events).toEqual([]);
  });

  it("closes an active slow operator whose socket buffer exceeds the configured bound", async () => {
    const ctx = await startServer({
      // Keep liveness sweeps out of this slow-consumer test; under host load a
      // short heartbeat can terminate the socket with 1006 before the bounded
      // socket-buffer guard emits the deterministic 1013 slow-consumer close.
      heartbeatIntervalMs: 60_000,
      maxOperatorBufferBytes: 1_024,
      maxBufferedOperatorEvents: 100_000,
      runnerOfflineTimeoutMs: 10_000,
    });
    const runner = await connectRunner(ctx);
    const slow = await connectOperator(ctx, runner.runId);
    const [operator] = ctx.server.registry.allOperators();
    if (!operator || !("socket" in operator)) throw new Error("Missing operator socket");
    const socket = operator.socket as WebSocket & { _socket: Socket };
    const send = (sequence: number) => sendRunnerEvent(runner,
      makeEvent(runner.runId, sequence, "message_completed", {
        messageId: `m-${sequence}`,
        role: "assistant",
        text: "y".repeat(2_048),
      }),
    );
    // Hold a real frame in the server's write queue. Pausing client reads alone
    // can leave bufferedAmount at zero on hosts with large TCP buffers.
    socket._socket.cork();
    try {
      await send(1);
      expect(socket.bufferedAmount).toBeGreaterThan(ctx.server.config.maxOperatorBufferBytes);
      await send(2);
    } finally {
      socket._socket.uncork();
    }
    expect(await slow.waitClose()).toMatchObject({ code: 1013, reason: "slow consumer; reconnect with resume" });
    await send(3);
    const stored = await fetchJson<{ latestSequence: number }>(
      `${ctx.url}/api/runs/${runner.runId}/events?after=0&limit=1`,
      { Authorization: `Bearer ${OPERATOR_TOKEN}` },
    );
    expect(stored.body.latestSequence).toBe(3);
  });

  it("detects silent half-open runner connections and rejects conflicting sequences", async () => {
    const ctx = await startServer({ heartbeatIntervalMs: 60, runnerOfflineTimeoutMs: 5_000 });
    const opened = await openSocket<ControlToRunnerFrame>(
      ctx.runnerWsUrl,
      { Authorization: `Bearer ${RUNNER_TOKEN}` },
      { autoPong: false },
    );
    const runner = opened.socket as RunnerClient;
    runner.runId = "";
    runner.nextSequence = 1;
    runner.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_register",
      registration: registration(),
    } satisfies RunnerToControlFrame);
    const registered = await runner.waitFor((frame) => frame.type === "runner_registered");
    if (registered.type !== "runner_registered") throw new Error("missing registered");
    runner.runId = registered.runId;

    // Send no heartbeats and disable auto-pong; heartbeat sweep terminates it.
    const closePromise = runner.waitClose(2_000);
    const close = await closePromise;
    expect(close.code).not.toBe(1000);
    const statusDeadline = Date.now() + 3_000;
    let detail = await fetchJson<{ run: { status: string } }>(
      `${ctx.url}/api/runs/${runner.runId}`,
      { Authorization: `Bearer ${OPERATOR_TOKEN}` },
    );
    while (detail.body.run.status !== "disconnected" && Date.now() < statusDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      detail = await fetchJson<{ run: { status: string } }>(
        `${ctx.url}/api/runs/${runner.runId}`,
        { Authorization: `Bearer ${OPERATOR_TOKEN}` },
      );
    }
    expect(detail.body.run.status).toBe("disconnected");

    // Reconnect and assert conflicting sequence content is rejected.
    const reconnected = await connectRunner(ctx, registration({ runId: runner.runId }));
    const first = makeEvent(runner.runId, 1, "diagnostic", {
      level: "info",
      source: "process",
      message: "first",
    });
    await sendRunnerEvent(reconnected, first);
    const conflicting = makeEvent(runner.runId, 1, "diagnostic", {
      level: "info",
      source: "process",
      message: "conflict",
    });
    reconnected.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_event",
      event: conflicting,
    } satisfies RunnerToControlFrame);
    const error = await reconnected.waitFor(
      (frame) => frame.type === "runner_error" && frame.code === "SEQUENCE_CONFLICT",
    );
    expect(error).toMatchObject({ fatal: true });
    await reconnected.waitClose();
    expect(validateBridgeEvent(first).ok).toBe(true);
  });

  it("finalizes cancelled disconnected runs within the short cancel grace instead of the full offline timeout", async () => {
    const ctx = await startServer(
      { runnerOfflineTimeoutMs: 60_000, heartbeatIntervalMs: 5_000 },
      { cancelledOfflineGraceMs: 100 },
    );

    // Case 1: cancel requested while connected, then runner hard-killed without run_finalized.
    const runnerA = await connectRunner(ctx, registration({ githubRunId: 4001 }));
    await ctx.server.runs.markCancelRequested(runnerA.runId);
    const disconnectStart = Date.now();
    runnerA.ws.terminate();
    await waitForCondition(async () => {
      const detail = await fetchJson<{
        run: { status: string; endedAt: string | null; result: { reason: string } | null };
      }>(`${ctx.url}/api/runs/${runnerA.runId}`, { Authorization: `Bearer ${OPERATOR_TOKEN}` });
      return detail.body.run.status === "cancelled" && detail.body.run.result?.reason === "cancelled";
    }, 3_000, "cancelled run A finalized promptly");
    expect(Date.now() - disconnectStart).toBeLessThan(3_000);

    // Case 2: runner already disconnected under 60s timeout, then operator cancels.
    const runnerB = await connectRunner(ctx, registration({ githubRunId: 4002 }));
    runnerB.ws.terminate();
    await waitForCondition(async () => {
      const detail = await fetchJson<{ run: { status: string } }>(
        `${ctx.url}/api/runs/${runnerB.runId}`,
        { Authorization: `Bearer ${OPERATOR_TOKEN}` },
      );
      return detail.body.run.status === "disconnected";
    }, 2_000, "run B disconnected");
    await ctx.server.runs.markCancelRequested(runnerB.runId);
    ctx.server.runnerManager.onCancelRequested(runnerB.runId);
    await waitForCondition(async () => {
      const detail = await fetchJson<{
        run: { status: string; endedAt: string | null; result: { reason: string } | null };
      }>(`${ctx.url}/api/runs/${runnerB.runId}`, { Authorization: `Bearer ${OPERATOR_TOKEN}` });
      return detail.body.run.status === "cancelled" && detail.body.run.result?.reason === "cancelled";
    }, 3_000, "already-disconnected cancelled run B finalized promptly");

    // Case 3: stale disconnected cancelled run survives control-plane restart and is swept cleanly.
    const runnerC = await connectRunner(ctx, registration({ githubRunId: 4003 }));
    runnerC.ws.terminate();
    await waitForCondition(async () => {
      const detail = await fetchJson<{ run: { status: string } }>(
        `${ctx.url}/api/runs/${runnerC.runId}`,
        { Authorization: `Bearer ${OPERATOR_TOKEN}` },
      );
      return detail.body.run.status === "disconnected";
    }, 2_000, "run C disconnected");
    await ctx.server.runs.markCancelRequested(runnerC.runId);
    await ctx.server.close();

    // Age timestamps past the 100ms grace and restart a fresh server with no in-memory timers.
    await ctx.db.pool.query(
      `UPDATE runs
       SET runner_disconnected_at = now() - interval '10 seconds',
           cancel_requested_at = now() - interval '10 seconds',
           updated_at = now() - interval '10 seconds'
       WHERE id = $1`,
      [runnerC.runId],
    );
    const restartedConfig = createControlPlaneConfig(
      {
        databaseUrl: ctx.db.url,
        operatorToken: OPERATOR_TOKEN,
        runnerToken: RUNNER_TOKEN,
        host: "127.0.0.1",
        port: 0,
        heartbeatIntervalMs: 5_000,
        runnerOfflineTimeoutMs: 60_000,
      },
      process.cwd(),
    );
    const restarted = new ControlPlaneServer({
      config: restartedConfig,
      pool: ctx.db.pool,
      cancelledOfflineGraceMs: 100,
    });
    cleanups.push(async () => restarted.close().catch(() => undefined));
    await restarted.listen();
    await waitForCondition(async () => {
      const detail = await fetchJson<{
        run: { status: string; endedAt: string | null; result: { reason: string } | null };
      }>(`${restarted.url}/api/runs/${runnerC.runId}`, {
        Authorization: `Bearer ${OPERATOR_TOKEN}`,
      });
      return detail.body.run.status === "cancelled" && detail.body.run.result?.reason === "cancelled";
    }, 3_000, "stale disconnected cancelled run C swept after restart");
  });
});
