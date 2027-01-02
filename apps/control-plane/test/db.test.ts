import { randomUUID } from "node:crypto";
import { buildWorkflowProjection, redactToolPreview } from "@agent-actions-console/runner-bridge";
import { types } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  RunStore,
  type BridgeEvent,
  type RunStatePayload,
} from "@agent-actions-console/protocol";
import {
  CommandsRepository,
  EventsRepository,
  EventTooLargeError,
  MIGRATIONS,
  Redactor,
  RunsRepository,
  eventHash,
  makeRunFinalizedEvent,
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
import { reduceRunSnapshot } from "../src/events/snapshot.js";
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
    expect(applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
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
      "github_feedback_deliveries",
      "github_feedback_prs",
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
      "run_event_history",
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

  it("backfills existing verified PRs as revision one with zero repairs used", async () => {
    const db = await setup({ migrate: false });
    for (const migration of MIGRATIONS.filter(({ id }) => id <= 10)) {
      await db.pool.query(migration.sql);
      await db.pool.query("INSERT INTO schema_migrations (id, name) VALUES ($1, $2)", [
        migration.id, migration.name,
      ]);
    }
    const run = await new RunsRepository(db.pool).create(runInput());
    const id = randomUUID();
    await db.pool.query(
      `WITH request AS (
         INSERT INTO publication_requests
           (id,run_id,repository_owner,repository_name,repository_id,idempotency_key,status)
         VALUES (gen_random_uuid(),$1,'acme','target',42,repeat('a',64),'verified') RETURNING *
       )
       INSERT INTO publication_receipts
         (id,publication_request_id,run_id,repository_owner,repository_name,repository_id,
          base_ref,base_sha,branch,head_sha,candidate_hash,idempotency_key,
          pr_number,pr_url,pr_state,verification_source,verified_at)
       SELECT $2,id,run_id,repository_owner,repository_name,repository_id,
              'main',repeat('a',40),'feature/demo',repeat('b',40),repeat('c',64),idempotency_key,
              7,'https://github.com/acme/target/pull/7','open','github_api',now() FROM request`,
      [run.id, id],
    );
    expect(await runMigrations(db.pool)).toEqual([11]);
    const result = await db.pool.query(
      `SELECT latest_receipt_id, revision, previous_receipt_id, ci_repair_rounds, ci_status
       FROM github_feedback_prs JOIN publication_receipts USING (repository_id, pr_number)`,
    );
    expect(result.rows).toEqual([{
      latest_receipt_id: id, revision: 1, previous_receipt_id: null, ci_repair_rounds: 0, ci_status: "unknown",
    }]);
  });

  it("backfills the latest projection and tracks full inserts by pre-migration writers", async () => {
    const db = await setup({ migrate: false });
    for (const migration of MIGRATIONS.filter(({ id }) => id <= 9)) {
      await db.pool.query(migration.sql);
      await db.pool.query("INSERT INTO schema_migrations (id, name) VALUES ($1, $2)", [
        migration.id, migration.name,
      ]);
    }
    const run = await new RunsRepository(db.pool).create(runInput());
    const insertLegacy = async (sequence: number) => {
      const payload = { ...buildWorkflowProjection([]), notes: [`revision ${sequence}`] };
      const original = event(run.id, sequence, "workflow_projection", payload);
      await db.pool.query(
        `INSERT INTO run_events (run_id, sequence, type, timestamp, payload, size_bytes, hash)
         VALUES ($1,$2,'workflow_projection',$3,$4,$5,$6)`,
        [run.id, sequence, original.timestamp, payload, JSON.stringify(original).length, eventHash(original)],
      );
      return payload;
    };
    await insertLegacy(1);
    const second = await insertLegacy(2);
    expect(await runMigrations(db.pool)).toEqual([10, 11]);
    const current = async () => (await db.pool.query(
      "SELECT latest_workflow_projection FROM runs WHERE id = $1", [run.id],
    )).rows[0].latest_workflow_projection;
    expect(await current()).toEqual(second);
    const third = await insertLegacy(3);
    expect(await current()).toEqual(third);
    expect(await new EventsRepository(db.pool).latestWorkflowProjection(run.id)).toEqual(third);
  });

  it("stores one-hop projection patches but returns exact events on pages, retries and restart", async () => {
    const db = await setup();
    const runs = new RunsRepository(db.pool);
    const { id } = await runs.create(runInput());
    const full = buildWorkflowProjection([]);
    const next = { ...full, notes: ["changed"], updatedAt: "2026-01-01T01:01:01.000Z" };
    const projections = [full, full, next, full, next].map((payload, i) =>
      event(id, i + 1, "workflow_projection", payload),
    );
    const writer = new EventsRepository(db.pool, true);
    const reader = new EventsRepository(db.pool, false);
    const append = (repo: EventsRepository, original: BridgeEvent) =>
      withTransaction(db.pool, (client) => repo.appendInTransaction(client, id, original, 1_000_000));
    for (const original of projections) await append(writer, original);
    const stored = await db.pool.query(
      `SELECT projection_base_sequence, payload, size_bytes, expanded_size_bytes FROM run_events
       WHERE run_id = $1 ORDER BY sequence`, [id],
    );
    expect(stored.rows.map((row) => row.projection_base_sequence)).toEqual([null, 1, 1, 1, 1]);
    expect(stored.rows[1].payload).toEqual({});
    expect(stored.rows[1].expanded_size_bytes).toBe(Buffer.byteLength(JSON.stringify(projections[1])));
    expect(stored.rows[1].size_bytes).toBeLessThan(stored.rows[0].size_bytes / 4);
    expect(stored.rows[2].payload).toEqual({ notes: next.notes, updatedAt: next.updatedAt });
    expect(await reader.latestWorkflowProjection(id)).toEqual(next);
    expect(await reader.allEvents(id)).toEqual(projections);
    expect((await reader.eventsAfter(id, 2, 1)).events).toEqual([projections[2]]);
    expect(await append(reader, projections[1]!)).toMatchObject({ duplicate: true, event: projections[1] });
    await expect(append(writer, event(id, 2, "workflow_projection", next))).rejects.toBeInstanceOf(SequenceConflictError);
    // Full writes stay readable by older images while compact history still expands.
    await append(reader, event(id, 6, "workflow_projection", full));
    expect((await db.pool.query("SELECT payload FROM run_events WHERE run_id=$1 AND sequence=6", [id])).rows[0].payload).toEqual(full);
    expect(await writer.latestWorkflowProjection(id)).toEqual(full);
    const run = await runs.findById(id);
    expect(toRunDetail(run!)).not.toHaveProperty("latestWorkflowProjection");
  });

  it("rejects oversized snapshot input before a single JSONB payload is decoded", async () => {
    const db = await setup();
    const { id } = await new RunsRepository(db.pool).create(runInput());
    await db.pool.query(
      `INSERT INTO run_events (run_id, sequence, type, timestamp, payload, size_bytes, hash)
       SELECT $1, n, 'tool_update', '2026-12-30T00:00:00Z',
              jsonb_build_object('toolCallId','a','toolName','build','partialResult',repeat('a',2000000)),
              2000200, 'fixture' FROM generate_series(1,17) n`, [id],
    );
    const client = await db.pool.connect();
    try {
      let decodedBytes = 0;
      client.setTypeParser(types.builtins.JSONB, (text: string) => {
        decodedBytes += Buffer.byteLength(text);
        return JSON.parse(text);
      });
      await expect(reduceRunSnapshot(client, id, 17)).rejects.toMatchObject({ code: "SNAPSHOT_TOO_LARGE" });
      expect(decodedBytes).toBe(0);
    } finally {
      client.release(true);
    }
  });

  it("stores escaped and PostgreSQL-safe redacted tail previews without breaking the next sequence", async () => {
    const db = await setup();
    const { id } = await new RunsRepository(db.pool).create(runInput());
    const events = new EventsRepository(db.pool);
    const canary = 'demo"path\\with\ncanary';
    const central = new Redactor([canary]);
    const values = ["x".repeat(13_000) + "\0💬\ud800 done", { text: "y".repeat(13_000) + canary }];
    for (const [i, value] of values.entries()) {
      const update = central.redactEvent(event(id, i + 1, "tool_update", {
        toolCallId: "one", toolName: "build", partialResult: redactToolPreview(value, {}),
      }));
      await withTransaction(db.pool, (client) => events.appendInTransaction(client, id, update, 1_000_000));
    }
    const stored = await events.allEvents(id);
    expect(stored).toHaveLength(2);
    const previews = stored.filter((e) => e.type === "tool_update").map((e) => e.payload.partialResult);
    expect(previews[0]).toContain("\\u0000💬� done");
    expect(Buffer.byteLength(JSON.stringify(previews[0]))).toBeLessThanOrEqual(1_024);
    expect(previews[1]).toContain("[REDACTED]");
    expect(JSON.stringify(stored)).not.toContain("canary");
  });

  it("compacts only superseded tool previews on finalization, preserving evidence and retry identity", async () => {
    const db = await setup();
    const runs = new RunsRepository(db.pool);
    const { id } = await runs.create(runInput());
    const other = await runs.create(runInput({ githubRunId: 1001 }));
    const events = new EventsRepository(db.pool);
    const append = (original: BridgeEvent) => withTransaction(db.pool, (client) =>
      events.appendInTransaction(client, original.runId, original, 1_000_000));
    const tool = { toolCallId: "a", toolName: "shell" };
    const old = event(id, 2, "tool_update", { ...tool, partialResult: { text: "x".repeat(8_000) } });
    const otherUpdate = event(other.id, 1, "tool_update", old.payload);
    await append(otherUpdate);
    const evidence = [
      event(id, 1, "tool_start", { ...tool, args: "pnpm test" }),
      old,
      event(id, 3, "tool_update", { ...tool, toolCallId: "b", partialResult: "interleaved" }),
      event(id, 4, "message_completed", { messageId: "m", role: "assistant", text: "done" }),
      event(id, 5, "tool_update", { ...tool, partialResult: "latest" }),
      event(id, 6, "tool_end", { ...tool, result: "final", isError: false }),
      event(id, 7, "dialog_resolved", { requestId: "approval", resolution: "answered" }),
      event(id, 8, "workflow_report", {
        reportType: "verification", source: "observed", toolCallId: "a", command: "pnpm test",
        outcome: "passed", suite: null, evidence: "passed", independentlyVerified: true,
      }),
    ];
    for (const original of evidence) await append(original);
    expect(await events.allEvents(id)).toEqual(evidence);
    const final = makeRunFinalizedEvent(id, 9, {
      status: "completed", reason: "normal_completion", summary: "ok", error: null,
      branch: null, pullRequest: null, artifacts: [],
    });
    await append(final);
    const compacted = { ...old, payload: { ...tool, partialResult: null } };
    expect(await events.allEvents(id)).toEqual([evidence[0], compacted, ...evidence.slice(2), final]);
    expect(await events.allEvents(other.id)).toEqual([otherUpdate]);
    expect(await append(old)).toMatchObject({
      duplicate: true, hash: eventHash(old), sizeBytes: Buffer.byteLength(JSON.stringify(compacted)),
    });
    await expect(append(compacted)).rejects.toBeInstanceOf(SequenceConflictError);
    expect((await append(final)).duplicate).toBe(true);
    expect(await events.count(id)).toBe(9);
  });

  it("keeps the last preview of each invocation when a completed tool ID is reused", async () => {
    const db = await setup();
    const { id } = await new RunsRepository(db.pool).create(runInput());
    const events = new EventsRepository(db.pool);
    const tool = { toolCallId: "reused", toolName: "build" };
    const original = [
      event(id, 1, "tool_start", { ...tool, args: "first" }),
      event(id, 2, "tool_update", { ...tool, partialResult: "first preview" }),
      event(id, 3, "tool_end", { ...tool, result: "first result", isError: true }),
      event(id, 4, "tool_start", { ...tool, args: "second" }),
      event(id, 5, "tool_update", { ...tool, partialResult: "obsolete" }),
      event(id, 6, "tool_update", { ...tool, partialResult: "second preview" }),
      event(id, 7, "tool_end", { ...tool, result: "second result", isError: false }),
      makeRunFinalizedEvent(id, 8, {
        status: "completed", reason: "normal_completion", summary: "ok", error: null,
        branch: null, pullRequest: null, artifacts: [],
      }),
    ];
    const live = new RunStore();
    await withTransaction(db.pool, async (client) => {
      for (const item of original) {
        live.applyEvent(item);
        await events.appendInTransaction(client, id, item, 1_000_000);
      }
    });
    const history = await events.allEvents(id);
    expect(history.filter((item) => item.type === "tool_update").map((item) => item.payload.partialResult))
      .toEqual(["first preview", null, "second preview"]);
    const replay = new RunStore();
    for (const item of history) replay.applyEvent(item);
    expect(replay.getSnapshot().tools).toMatchObject([
      { args: "first", updates: ["first preview"], result: "first result", state: "error" },
      { args: "second", updates: ["second preview"], result: "second result", state: "completed" },
    ]);
    expect(JSON.stringify(replay.getSnapshot())).toBe(JSON.stringify(live.getSnapshot()));
  });

  it("caps finalization work at the newest 4096 updates and preserves the last per call", async () => {
    const db = await setup();
    const { id } = await new RunsRepository(db.pool).create(runInput());
    await db.pool.query(
      `INSERT INTO run_events (run_id, sequence, type, timestamp, payload, size_bytes, hash)
       SELECT $1, n, 'tool_update', '2026-12-30T00:00:00Z',
              jsonb_build_object('toolCallId','a','toolName','test','partialResult',n), 200, 'fixture'
       FROM generate_series(1,4097) n`, [id],
    );
    await db.pool.query("UPDATE runs SET latest_sequence=4097 WHERE id=$1", [id]);
    const events = new EventsRepository(db.pool);
    await finalizeOfflineRun(db.pool, events, id, 1_000_000, "offline");
    const remaining = await db.pool.query(
      `SELECT sequence FROM run_events WHERE run_id=$1 AND type='tool_update'
       AND payload->>'partialResult' IS NOT NULL ORDER BY sequence`, [id],
    );
    expect(remaining.rows.map(({ sequence }) => sequence)).toEqual([1, 4097]);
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
