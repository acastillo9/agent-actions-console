import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  type BridgeEvent,
  type RunStatePayload,
} from "@agent-actions-console/protocol";
import {
  CommandsRepository,
  EventsRepository,
  EventTooLargeError,
  RunsRepository,
  SequenceConflictError,
  SequenceGapError,
  applyRunEventInTransaction,
  finalizeOfflineRun,
  mapRunStateToControlStatus,
  runMigrations,
  toRunDetail,
  toRunSummary,
  withTransaction,
} from "../src/index.js";
import { createTestDatabase, type TestDatabase } from "./db-helper.js";

const databases: TestDatabase[] = [];

async function setup(options: { migrate?: boolean } = {}): Promise<TestDatabase> {
  const db = await createTestDatabase(options);
  databases.push(db);
  return db;
}

afterEach(async () => {
  while (databases.length > 0) {
    const db = databases.pop();
    if (db) await db.cleanup();
  }
});

function runInput(overrides: Partial<Parameters<RunsRepository["create"]>[0]> = {}) {
  return {
    id: randomUUID(),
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

function event<T extends BridgeEvent["type"]>(
  runId: string,
  sequence: number,
  type: T,
  payload: Extract<BridgeEvent, { type: T }>["payload"],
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

function readyState(overrides: Partial<RunStatePayload> = {}): RunStatePayload {
  return {
    status: "ready",
    agentActive: false,
    sessionId: "session-1",
    sessionFile: "/tmp/session.jsonl",
    model: "fake-model",
    cwd: "/tmp/target",
    queue: { steering: [], followUp: [] },
    pendingDialogIds: [],
    lastError: null,
    ...overrides,
  };
}

describe("control plane PostgreSQL schema and repositories", () => {
  it("migrates an empty database and is idempotent", async () => {
    const db = await setup({ migrate: false });
    const applied = await runMigrations(db.pool);
    expect(applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await runMigrations(db.pool)).toEqual([]);
    const tables = await db.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' ORDER BY table_name`,
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      "audit_log",
      "checkpoint_artifacts",
      "checkpoints",
      "commands",
      "dispatch_requests",
      "jira_outbox_operations",
      "jira_webhook_receipts",
      "jira_work_item_sync_states",
      "oauth_states",
      "oidc_replays",
      "operator_sessions",
      "publication_artifacts",
      "publication_receipts",
      "publication_requests",
      "run_approval_records",
      "run_events",
      "run_orchestration",
      "run_verification_exceptions",
      "runner_checkout_grants",
      "runner_sessions",
      "runs",
      "schema_migrations",
      "work_items",
    ]);
  });

  it("persists runs, events, idempotent retries, and enforces sequence order", async () => {
    const db = await setup();
    const runs = new RunsRepository(db.pool);
    const events = new EventsRepository(db.pool);

    const created = await runs.create(runInput());
    const runId = created.id;
    expect(created.status).toBe("runner_connecting");

    const first = event(runId, 1, "run_state", readyState());
    const append1 = await withTransaction(db.pool, (client) =>
      events.appendInTransaction(client, runId, first, 1_000_000),
    );
    expect(append1.duplicate).toBe(false);
    expect(append1.latestSequence).toBe(1);

    const duplicate = await withTransaction(db.pool, (client) =>
      events.appendInTransaction(client, runId, first, 1_000_000),
    );
    expect(duplicate.duplicate).toBe(true);
    expect(await events.count(runId)).toBe(1);

    const conflicting = event(runId, 1, "diagnostic", {
      level: "info",
      source: "process",
      message: "different content",
    });
    await expect(
      withTransaction(db.pool, (client) =>
        events.appendInTransaction(client, runId, conflicting, 1_000_000),
      ),
    ).rejects.toBeInstanceOf(SequenceConflictError);

    const gap = event(runId, 3, "diagnostic", {
      level: "info",
      source: "process",
      message: "gap",
    });
    await expect(
      withTransaction(db.pool, (client) =>
        events.appendInTransaction(client, runId, gap, 1_000_000),
      ),
    ).rejects.toBeInstanceOf(SequenceGapError);

    const oversized = event(runId, 2, "diagnostic", {
      level: "info",
      source: "process",
      message: "x".repeat(5_000),
    });
    await expect(
      withTransaction(db.pool, (client) =>
        events.appendInTransaction(client, runId, oversized, 1_000),
      ),
    ).rejects.toBeInstanceOf(EventTooLargeError);

    const second = event(runId, 2, "diagnostic", {
      level: "info",
      source: "process",
      message: "ok",
    });
    await withTransaction(db.pool, (client) =>
      events.appendInTransaction(client, runId, second, 1_000_000),
    );
    const page = await events.eventsAfter(runId, 0, 1);
    expect(page.events.map((e) => e.sequence)).toEqual([1]);
    expect(page.hasMore).toBe(true);
    expect(page.latestSequence).toBe(2);
    expect(page.oldestSequence).toBe(1);
    const all = await events.eventsAfter(runId, 1, 10);
    expect(all.events.map((e) => e.sequence)).toEqual([2]);
    expect(all.hasMore).toBe(false);

    // Replay through a fresh repository/pool instance (restart semantics).
    const freshPool = await import("../src/db/pool.js").then((mod) =>
      mod.createPool({ connectionString: db.url, ssl: false }),
    );
    try {
      const replay = new EventsRepository(freshPool);
      const replayed = await replay.eventsAfter(runId, 0, 10);
      expect(replayed.events.map((e) => e.type)).toEqual(["run_state", "diagnostic"]);
    } finally {
      await freshPool.end();
    }
  });

  it("allows only one writer to append a sequence concurrently", async () => {
    const db = await setup();
    const runs = new RunsRepository(db.pool);
    const events = new EventsRepository(db.pool);
    const run = await runs.create(runInput());
    const a = event(run.id, 1, "diagnostic", {
      level: "info",
      source: "process",
      message: "writer a",
    });
    const b = event(run.id, 1, "diagnostic", {
      level: "info",
      source: "process",
      message: "writer b",
    });
    const results = await Promise.allSettled([
      withTransaction(db.pool, (client) =>
        events.appendInTransaction(client, run.id, a, 1_000_000),
      ),
      withTransaction(db.pool, (client) =>
        events.appendInTransaction(client, run.id, b, 1_000_000),
      ),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(SequenceConflictError);
    expect(await events.count(run.id)).toBe(1);
  });

  it("updates run status, disconnects, finalizes, and fails unfinished commands", async () => {
    const db = await setup();
    const runs = new RunsRepository(db.pool);
    const events = new EventsRepository(db.pool);
    const commands = new CommandsRepository(db.pool);
    const run = await runs.create(runInput({ status: "queued" }));

    const connected = await runs.markRunnerConnected(run.id, "conn-1");
    expect(connected?.status).toBe("runner_connecting");
    expect(connected?.runnerConnectionId).toBe("conn-1");

    const stateEvent = event(
      run.id,
      1,
      "run_state",
      readyState({ pendingDialogIds: ["dialog-1"] }),
    );
    await withTransaction(db.pool, async (client) => {
      await events.appendInTransaction(client, run.id, stateEvent, 1_000_000);
      await applyRunEventInTransaction(client, run.id, stateEvent);
    });
    expect((await runs.findById(run.id))?.status).toBe("waiting_for_input");

    await commands.insertPending(run.id, {
      protocolVersion: PROTOCOL_VERSION,
      commandId: "cmd-1",
      type: "prompt",
      message: "hello",
    }, "hash-1");
    expect(await commands.listUnfinished(run.id, 10)).toHaveLength(1);
    await commands.markDelivered(run.id, "cmd-1");
    expect((await commands.find(run.id, "cmd-1"))?.deliveryAttempts).toBe(1);

    const disconnected = await runs.markRunnerDisconnected(run.id, "conn-1");
    expect(disconnected?.status).toBe("disconnected");
    expect(disconnected?.statusBeforeDisconnect).toBe("waiting_for_input");
    const restored = await runs.markRunnerConnected(run.id, "conn-2");
    expect(restored?.status).toBe("waiting_for_input");
    expect(restored?.statusBeforeDisconnect).toBeNull();

    const finalized = event(run.id, 2, "run_finalized", {
      status: "completed",
      reason: "normal_completion",
      summary: "All done",
      branch: "agent/result",
      pullRequest: { url: "https://github.com/acme/target/pull/1", number: 1 },
      artifacts: [
        { name: "run-summary.json", path: "run-summary.json", bytes: 10, sha256: "b".repeat(64) },
      ],
      error: null,
      messageCount: 2,
      sessionId: "session-1",
    });
    await withTransaction(db.pool, async (client) => {
      await events.appendInTransaction(client, run.id, finalized, 1_000_000);
      await applyRunEventInTransaction(client, run.id, finalized);
    });
    const finalRun = await runs.findById(run.id);
    expect(finalRun?.status).toBe("completed");
    expect(finalRun?.endedAt).not.toBeNull();
    expect(finalRun?.branch).toBe("agent/result");
    expect(finalRun?.result?.summary).toBe("All done");
    expect((await commands.find(run.id, "cmd-1"))?.state).toBe("failed");

    const summary = toRunSummary(finalRun!);
    expect(summary.runnerConnected).toBe(false);
    expect(summary).not.toHaveProperty("result");
    expect(summary).not.toHaveProperty("objective");
    const detail = toRunDetail(finalRun!);
    expect(detail.objective).toBe("Make a safe edit");
    expect(detail.result?.reason).toBe("normal_completion");
  });

  it("maps Phase 1 run states to durable Phase 2 states and finalizes offline runs", async () => {
    expect(mapRunStateToControlStatus(readyState({ status: "not_started" }), "runner_connecting")).toBe(
      "ready",
    );
    expect(mapRunStateToControlStatus(readyState({ status: "starting" }), "ready")).toBe(
      "runner_connecting",
    );
    expect(mapRunStateToControlStatus(readyState({ status: "streaming" }), "ready")).toBe(
      "running",
    );
    expect(
      mapRunStateToControlStatus(
        readyState({ status: "streaming", pendingDialogIds: ["d1"] }),
        "running",
      ),
    ).toBe("waiting_for_input");
    expect(mapRunStateToControlStatus(readyState({ status: "failed", lastError: "bad" }), "ready")).toBe(
      "failed",
    );

    const db = await setup();
    const runs = new RunsRepository(db.pool);
    const events = new EventsRepository(db.pool);
    const run = await runs.create(runInput());
    const stateEvent = event(run.id, 1, "run_state", readyState());
    await withTransaction(db.pool, async (client) => {
      await events.appendInTransaction(client, run.id, stateEvent, 1_000_000);
      await applyRunEventInTransaction(client, run.id, stateEvent);
    });
    await runs.markRunnerConnected(run.id, "conn-1");
    expect(await finalizeOfflineRun(db.pool, events, run.id, 1_000_000, "offline")).toEqual({
      event: null,
    });
    await runs.markRunnerDisconnected(run.id, "conn-1");
    const finalized = await finalizeOfflineRun(db.pool, events, run.id, 1_000_000, "Runner offline");
    expect(finalized.event?.type).toBe("run_finalized");
    expect(finalized.event?.sequence).toBe(2);
    if (finalized.event?.type === "run_finalized") {
      expect(finalized.event.payload.status).toBe("failed");
      expect(finalized.event.payload.reason).toBe("runner_unreachable");
    }
    const finalRun = await runs.findById(run.id);
    expect(finalRun?.status).toBe("failed");
    expect(finalRun?.endedAt).not.toBeNull();
    expect(await finalizeOfflineRun(db.pool, events, run.id, 1_000_000, "again")).toEqual({
      event: null,
    });
  });

  it("finalizes offline runs as cancelled when operator cancellation was requested", async () => {
    const db = await setup();
    const runs = new RunsRepository(db.pool);
    const events = new EventsRepository(db.pool);
    const run = await runs.create(runInput());
    const stateEvent = event(run.id, 1, "run_state", readyState());
    await withTransaction(db.pool, async (client) => {
      await events.appendInTransaction(client, run.id, stateEvent, 1_000_000);
      await applyRunEventInTransaction(client, run.id, stateEvent);
    });
    await runs.markRunnerConnected(run.id, "conn-1");
    await runs.markRunnerDisconnected(run.id, "conn-1");
    await runs.markCancelRequested(run.id);
    const finalized = await finalizeOfflineRun(
      db.pool,
      events,
      run.id,
      1_000_000,
      "Runner offline after cancellation",
    );
    expect(finalized.event?.type).toBe("run_finalized");
    if (finalized.event?.type === "run_finalized") {
      expect(finalized.event.payload.status).toBe("cancelled");
      expect(finalized.event.payload.reason).toBe("cancelled");
      expect(finalized.event.payload.error).toBeNull();
      expect(finalized.event.payload.summary).toContain("cancelled");
    }
    const finalRun = await runs.findById(run.id);
    expect(finalRun?.status).toBe("cancelled");
    expect(finalRun?.cancelRequestedAt).not.toBeNull();
    expect(finalRun?.endedAt).not.toBeNull();
    expect(await finalizeOfflineRun(db.pool, events, run.id, 1_000_000, "again")).toEqual({
      event: null,
    });
  });

  it("deduplicates command ids by request hash and records completion", async () => {
    const db = await setup();
    const runs = new RunsRepository(db.pool);
    const commands = new CommandsRepository(db.pool);
    const run = await runs.create(runInput());
    const command = {
      protocolVersion: PROTOCOL_VERSION,
      commandId: "cmd-dedupe",
      type: "ping" as const,
      nonce: "abc",
    };
    const first = await commands.insertPending(run.id, command, "hash-a");
    expect(first.inserted).toBe(true);
    const second = await commands.insertPending(run.id, command, "hash-a");
    expect(second.inserted).toBe(false);
    expect(second.record.requestHash).toBe("hash-a");
    const different = await commands.insertPending(run.id, command, "hash-b");
    expect(different.record.requestHash).toBe("hash-a");
    expect(different.record.requestHash).not.toBe("hash-b");

    await withTransaction(db.pool, (client) =>
      commands.markCompletedFromEvent(client, run.id, "cmd-dedupe", true, { data: { ok: true } }),
    );
    const completed = await commands.find(run.id, "cmd-dedupe");
    expect(completed?.state).toBe("completed");
    expect(completed?.result).toEqual({ ok: true });
  });

  it("preserves dispatched provider/model and thinkingLevel across bare run_state updates", async () => {
    const db = await setup();
    const runs = new RunsRepository(db.pool);
    const events = new EventsRepository(db.pool);
    const run = await runs.create(
      runInput({
        status: "queued",
        model: "github-copilot/gemini-4-neon",
        thinkingLevel: "xhigh",
      }),
    );
    const stateEvent = event(
      run.id,
      1,
      "run_state",
      readyState({ model: "gemini-4-neon", thinkingLevel: "xhigh" }),
    );
    await withTransaction(db.pool, async (client) => {
      await events.appendInTransaction(client, run.id, stateEvent, 1_000_000);
      await applyRunEventInTransaction(client, run.id, stateEvent);
    });
    const updated = await runs.findById(run.id);
    expect(updated?.model).toBe("github-copilot/gemini-4-neon");
    expect(updated?.thinkingLevel).toBe("xhigh");
    expect(toRunSummary(updated!).thinkingLevel).toBe("xhigh");
  });
});
