import { describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  type BridgeEvent,
  type EventPayloads,
  type EventType,
  type ExtensionUiRequestPayload,
} from "@agent-actions-console/protocol";
import { RunStore, type RunUiState } from "./run";

let sequenceCounter = 0;

function ev<T extends EventType>(
  type: T,
  payload: EventPayloads[T],
  overrides: Partial<{ sequence: number; runId: string; timestamp: string }> = {},
): BridgeEvent {
  sequenceCounter += 1;
  const sequence = overrides.sequence ?? sequenceCounter;
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId: overrides.runId ?? "run-1",
    sequence,
    timestamp: overrides.timestamp ?? `2026-12-20T00:00:${String(sequence % 60).padStart(2, "0")}.000Z`,
    type,
    payload,
  } as BridgeEvent;
}

function readyRun(store: RunStore): void {
  sequenceCounter = 0;
  store.applyEvent(
    ev("run_state", {
      status: "ready",
      agentActive: false,
      sessionId: "s1",
      sessionFile: "/tmp/session.jsonl",
      model: "fake-model",
      cwd: "/tmp/repo",
      queue: { steering: [], followUp: [] },
      pendingDialogIds: [],
      lastError: null,
    }),
  );
}

function messageById(state: RunUiState, id: string) {
  return state.messages.find((message) => message.id === id);
}

describe("RunStore reducer", () => {
  it("renders deltas then replaces them with authoritative completed message content", () => {
    const store = new RunStore();
    readyRun(store);

    store.applyEvent(
      ev("agent_start", {}),
    );
    store.applyEvent(
      ev("assistant_delta", { messageId: "m1", contentIndex: 0, delta: "Hel", kind: "text" }),
    );
    store.applyEvent(
      ev("assistant_delta", { messageId: "m1", contentIndex: 0, delta: "lo", kind: "text" }),
    );
    let state = store.getSnapshot();
    expect(state.run.status).toBe("streaming");
    expect(messageById(state, "m1")).toMatchObject({
      role: "assistant",
      text: "Hello",
      streaming: true,
    });

    store.applyEvent(
      ev("message_block_completed", {
        messageId: "m1",
        contentIndex: 0,
        kind: "text",
        content: "Hello authoritative block",
      }),
    );
    state = store.getSnapshot();
    expect(messageById(state, "m1")?.text).toBe("Hello authoritative block");

    store.applyEvent(
      ev("message_completed", {
        messageId: "m1",
        role: "assistant",
        text: "Hello authoritative message",
      }),
    );
    state = store.getSnapshot();
    expect(messageById(state, "m1")).toMatchObject({
      text: "Hello authoritative message",
      streaming: false,
    });

    // Late deltas must not corrupt the completed message.
    store.applyEvent(
      ev("assistant_delta", { messageId: "m1", contentIndex: 0, delta: "late", kind: "text" }),
    );
    expect(messageById(store.getSnapshot(), "m1")?.text).toBe("Hello authoritative message");
  });

  it("replaces queued deltas with message_end text and preserves stable ids across replay", () => {
    const store = new RunStore();
    readyRun(store);
    const events: BridgeEvent[] = [
      ev("agent_start", {}),
      ev("assistant_delta", { messageId: "assistant-1", contentIndex: 0, delta: "draft", kind: "text" }),
      ev("message_completed", { messageId: "assistant-1", role: "assistant", text: "final text" }),
      ev("agent_end", { willRetry: false }),
      ev("agent_settled", { aborted: false }),
    ];
    for (const event of events) store.applyEvent(event);
    const first = store.getSnapshot();
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]?.id).toBe("assistant-1");
    expect(first.messages[0]?.text).toBe("final text");
    expect(first.messages[0]?.streaming).toBe(false);
    expect(first.run.status).toBe("ready");

    // Replaying the exact same event log is idempotent.
    for (const event of events) store.applyEvent(event);
    const second = store.getSnapshot();
    expect(second.messages).toEqual(first.messages);
    expect(second.lastSequence).toBe(first.lastSequence);
  });

  it("keeps retries distinct and replaces completed error messages cleanly", () => {
    const store = new RunStore();
    readyRun(store);
    store.applyEvent(ev("agent_start", {}));
    store.applyEvent(
      ev("message_completed", {
        messageId: "m1",
        role: "assistant",
        text: "first attempt",
        stopReason: "error",
        errorMessage: "transient provider failure",
      }),
    );
    store.applyEvent(ev("agent_end", { willRetry: true }));
    expect(store.getSnapshot().run.status).toBe("streaming");
    store.applyEvent(
      ev("retry", { phase: "start", attempt: 1, maxAttempts: 3, delayMs: 20, errorMessage: "transient" }),
    );
    store.applyEvent(ev("retry", { phase: "end", attempt: 1, success: true }));
    store.applyEvent(ev("agent_start", {}));
    store.applyEvent(
      ev("message_completed", { messageId: "m2", role: "assistant", text: "second attempt ok" }),
    );
    store.applyEvent(ev("agent_end", { willRetry: false }));
    store.applyEvent(ev("agent_settled", { aborted: false }));

    const state = store.getSnapshot();
    expect(state.messages.map((message) => message.id)).toEqual(["m1", "m2"]);
    expect(messageById(state, "m1")?.errorMessage).toBe("transient provider failure");
    expect(messageById(state, "m2")?.text).toBe("second attempt ok");
    expect(state.retry?.phase).toBe("end");
    expect(state.run.status).toBe("ready");
    expect(state.lastSettled?.aborted).toBe(false);
  });

  it("tracks tool lifecycle, args, updates, results, errors, and durations", () => {
    const store = new RunStore();
    readyRun(store);
    store.applyEvent(
      ev("tool_start", { toolCallId: "t1", toolName: "bash", args: '{"command":"ls"}' }),
    );
    store.applyEvent(
      ev("tool_update", { toolCallId: "t1", toolName: "bash", partialResult: "superseded" }),
    );
    store.applyEvent(
      ev("tool_update", { toolCallId: "t1", toolName: "bash", partialResult: "partial" }),
    );
    store.applyEvent(
      ev("tool_end", {
        toolCallId: "t1",
        toolName: "bash",
        result: "done",
        isError: false,
        durationMs: 12,
      }),
    );
    store.applyEvent(
      ev("tool_start", { toolCallId: "t2", toolName: "edit", args: "{}" }),
    );
    store.applyEvent(
      ev("tool_end", { toolCallId: "t2", toolName: "edit", result: "failed", isError: true }),
    );
    const tools = store.getSnapshot().tools;
    expect(tools[0]).toMatchObject({
      id: "t1",
      name: "bash",
      state: "completed",
      result: "done",
      durationMs: 12,
      isError: false,
    });
    expect(tools[0]?.updates).toEqual(["partial"]);
    expect(tools[1]).toMatchObject({ id: "t2", state: "error", isError: true, error: "failed" });
  });

  it("starts fresh when a completed call ID is reused, including after hydration", () => {
    const store = new RunStore();
    readyRun(store);
    const tool = { toolCallId: "repeat", toolName: "build" };
    store.applyEvent(ev("tool_start", { ...tool, args: "first" }));
    store.applyEvent(ev("tool_update", { ...tool, partialResult: "first preview" }));
    store.applyEvent(ev("tool_end", { ...tool, result: "failed", isError: true }));
    const restored = new RunStore();
    restored.hydrate(store.getSnapshot());
    restored.applyEvent(ev("tool_start", { ...tool, args: "second" }));
    const tools = restored.getSnapshot().tools;
    expect(tools).toHaveLength(2);
    expect(tools[0]).toEqual(store.getSnapshot().tools[0]);
    expect(tools[1]).toMatchObject({ state: "running", args: "second", updates: [], isError: false });
    expect(tools[1]).not.toHaveProperty("error");
    expect(tools[1]).not.toHaveProperty("result");
  });

  it("advances the durable cursor even when checkpoint metadata is rendered separately", () => {
    const store = new RunStore();
    readyRun(store);
    const checkpoint = ev("checkpoint_restored", {
      checkpointId: "11111111-1111-4111-8111-111111111111",
      sourceRunId: "22222222-2222-4222-8222-222222222222",
      restoredSessionId: "s1", sessionLeafId: null, messageCount: 2,
      artifactCount: 1, pendingAnswerDelivered: false,
    });
    store.applyEvent(checkpoint);
    expect(store.getSnapshot()).toMatchObject({ lastSequence: 2, lastEventAt: checkpoint.timestamp });
  });

  it("installs JSON state once and resumes a streaming block without duplicating overlap", () => {
    const full = new RunStore();
    readyRun(full);
    const delta = ev("assistant_delta", { messageId: "m", contentIndex: 2, delta: "a", kind: "text" });
    full.applyEvent(delta);
    const restored = new RunStore();
    let notifications = 0;
    restored.subscribe(() => notifications++);
    const snapshot = JSON.stringify(full.getSnapshot());
    restored.hydrate(JSON.parse(snapshot) as RunUiState);
    restored.applyEvent(delta);
    expect(notifications).toBe(1);
    expect(JSON.stringify(restored.getSnapshot())).toBe(snapshot);
    const next = ev("assistant_delta", { messageId: "m", contentIndex: 2, delta: "b", kind: "text" });
    full.applyEvent(next);
    restored.applyEvent(next);
    expect(restored.getSnapshot().messages[0]?.text).toBe("ab");
    expect(JSON.stringify(restored.getSnapshot())).toBe(JSON.stringify(full.getSnapshot()));
  });

  it("serializes nested JSON identically from differently ordered JSONB and live objects", () => {
    const fromStorage = new RunStore();
    const fromSocket = new RunStore();
    const tool = { toolCallId: "t", toolName: "build" };
    const events = [
      ev("tool_start", { ...tool, args: { b: 2, a: 1 } }),
      ev("tool_update", { ...tool, partialResult: { progress: 0.5, lines: ["b", "a"] } }),
      ev("tool_end", { ...tool, result: { text: "ok", count: 2 }, isError: false }),
      ev("command_ack", {
        commandId: "shutdown", commandType: "shutdown", data: { status: "stopped", exit: { signal: null, code: 0 } },
      }),
    ];
    for (const original of events) {
      fromSocket.applyEvent(original);
      const reversed = JSON.stringify(original, (_, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).reverse()) : value,
      );
      fromStorage.applyEvent(JSON.parse(reversed) as BridgeEvent);
    }
    expect(fromSocket.getSnapshot().tools[0]?.updates[0]).toEqual({ progress: 0.5, lines: ["b", "a"] });
    expect(JSON.stringify(fromSocket.getSnapshot())).toBe(JSON.stringify(fromStorage.getSnapshot()));
  });

  it("models every dialog shape, cancellation, resolution, and fire-and-forget UI method", () => {
    const store = new RunStore();
    readyRun(store);
    const dialogs: ExtensionUiRequestPayload[] = [
      { requestId: "d-select", method: "select", title: "Pick", options: ["A", "B"] },
      { requestId: "d-confirm", method: "confirm", title: "Ok?", message: "Proceed?" },
      { requestId: "d-input", method: "input", title: "Name", placeholder: "type" },
      { requestId: "d-editor", method: "editor", title: "Edit", prefill: "line 1\nline 2" },
    ];
    for (const dialog of dialogs) {
      store.applyEvent(ev("extension_ui_request", dialog));
    }
    // Duplicate request ids are ignored.
    store.applyEvent(ev("extension_ui_request", dialogs[0]!));
    let state = store.getSnapshot();
    expect(state.dialogs).toHaveLength(4);
    expect(state.run.pendingDialogIds).toEqual(dialogs.map((dialog) => dialog.requestId));

    store.applyEvent(ev("dialog_resolved", { requestId: "d-select", resolution: "answered" }));
    store.applyEvent(ev("dialog_resolved", { requestId: "d-confirm", resolution: "cancelled" }));
    store.applyEvent(ev("dialog_resolved", { requestId: "d-input", resolution: "expired" }));
    state = store.getSnapshot();
    expect(state.dialogs.map((dialog) => [dialog.requestId, dialog.status])).toEqual([
      ["d-select", "answered"],
      ["d-confirm", "cancelled"],
      ["d-input", "expired"],
      ["d-editor", "pending"],
    ]);
    expect(state.run.pendingDialogIds).toEqual(["d-editor"]);

    store.applyEvent(
      ev("extension_ui_request", {
        requestId: "n1",
        method: "notify",
        message: "Heads up",
        notifyType: "warning",
      }),
    );
    store.applyEvent(
      ev("extension_ui_request", { requestId: "s1", method: "setStatus", statusKey: "ext", statusText: "Working" }),
    );
    store.applyEvent(
      ev("extension_ui_request", {
        requestId: "w1",
        method: "setWidget",
        widgetKey: "ext",
        widgetLines: ["one", "two"],
        widgetPlacement: "aboveEditor",
      }),
    );
    store.applyEvent(
      ev("extension_ui_request", { requestId: "t1", method: "setTitle", title: "New title" }),
    );
    store.applyEvent(
      ev("extension_ui_request", { requestId: "e1", method: "set_editor_text", text: "prefill" }),
    );
    state = store.getSnapshot();
    expect(state.notifications[0]).toMatchObject({ id: "n1", message: "Heads up", level: "warning" });
    expect(state.extensionStatus).toEqual({ ext: "Working" });
    expect(state.extensionWidgets).toEqual({ ext: ["one", "two"] });
    expect(state.extensionTitle).toBe("New title");
    expect(state.extensionEditorText).toBe("prefill");
  });

  it("handles command acknowledgements/errors, diagnostics, queue updates, and agent settlement", () => {
    const store = new RunStore();
    readyRun(store);
    store.applyEvent(ev("agent_start", {}));
    store.applyEvent(
      ev("assistant_delta", { messageId: "m1", contentIndex: 0, delta: "working", kind: "text" }),
    );
    store.applyEvent(ev("queue_update", { steering: ["s1"], followUp: ["f1"] }));
    expect(store.getSnapshot().run.queue).toEqual({ steering: ["s1"], followUp: ["f1"] });

    store.applyEvent(
      ev("command_error", {
        commandId: "c1",
        commandType: "prompt",
        code: "STREAMING_MODE_REQUIRED",
        message: "choose steer or follow_up",
      }),
    );
    expect(store.getSnapshot().commandErrors[0]).toMatchObject({
      code: "STREAMING_MODE_REQUIRED",
      commandId: "c1",
    });
    store.applyEvent(
      ev("command_ack", { commandId: "c1", commandType: "prompt", data: { disposition: "started" } }),
    );
    const stateAfterAck = store.getSnapshot();
    expect(stateAfterAck.commandErrors).toEqual([]);
    expect(stateAfterAck.commandAcks[0]).toMatchObject({ commandId: "c1", commandType: "prompt" });

    store.applyEvent(
      ev("diagnostic", { level: "info", source: "stderr", message: "hello stderr" }),
    );
    expect(store.getSnapshot().diagnostics[0]?.message).toBe("hello stderr");

    store.applyEvent(ev("agent_settled", { aborted: true }));
    const settled = store.getSnapshot();
    expect(settled.run.status).toBe("ready");
    expect(settled.run.agentActive).toBe(false);
    expect(settled.run.queue).toEqual({ steering: [], followUp: [] });
    expect(settled.messages[0]?.streaming).toBe(false);
    expect(settled.lastSettled?.aborted).toBe(true);
  });

  it("surfaces unexpected process exit but preserves stopped state for expected exit", () => {
    const store = new RunStore();
    readyRun(store);
    store.applyEvent(
      ev("process_exit", { code: null, signal: "SIGKILL", expected: false, error: "killed" }),
    );
    let state = store.getSnapshot();
    expect(state.run.status).toBe("failed");
    expect(state.run.lastError).toBe("killed");
    expect(state.processExit?.expected).toBe(false);

    const second = new RunStore();
    readyRun(second);
    second.applyEvent(ev("run_state", { ...second.getSnapshot().run, status: "stopping" }));
    second.applyEvent(ev("process_exit", { code: 0, signal: null, expected: true }));
    second.applyEvent(ev("run_state", { ...second.getSnapshot().run, status: "stopped" }));
    state = second.getSnapshot();
    expect(state.run.status).toBe("stopped");
    expect(state.processExit?.expected).toBe(true);
  });

  it("resets run state on replay_gap and rebuilds from the new baseline sequence", () => {
    const store = new RunStore();
    sequenceCounter = 0;
    store.setConnectionStatus("connected");
    readyRun(store);
    store.applyEvent(
      ev("message_completed", { messageId: "m1", role: "assistant", text: "old run message" }),
    );
    expect(store.getSnapshot().messages).toHaveLength(1);

    store.applyEvent({
      protocolVersion: PROTOCOL_VERSION,
      runId: "run-2",
      sequence: 0,
      timestamp: "2026-12-20T00:00:00.000Z",
      type: "replay_gap",
      payload: {
        reason: "run_changed",
        requestedAfterSequence: 25,
        oldestSequence: 5,
        latestSequence: 30,
        previousRunId: "run-1",
      },
    });
    let state = store.getSnapshot();
    expect(state.runId).toBe("run-2");
    expect(state.lastSequence).toBe(4);
    expect(state.messages).toEqual([]);
    expect(state.connection.status).toBe("connected");
    expect(state.lastReplayGap?.reason).toBe("run_changed");

    store.applyEvent(
      ev(
        "message_completed",
        { messageId: "m2", role: "user", text: "new run message" },
        { runId: "run-2", sequence: 5 },
      ),
    );
    state = store.getSnapshot();
    expect(state.messages.map((message) => message.text)).toEqual(["new run message"]);
    expect(state.lastSequence).toBe(5);
  });

  it("tracks connection state events without advancing the replay cursor", () => {
    const store = new RunStore();
    store.applyEvent({
      protocolVersion: PROTOCOL_VERSION,
      runId: "run-1",
      sequence: 0,
      timestamp: "2026-12-20T00:00:00.000Z",
      type: "connection_state",
      payload: { connected: true, activeClients: 2, latestSequence: 10, oldestSequence: 1 },
    });
    expect(store.getSnapshot().connection.clients).toBe(2);
    expect(store.getSnapshot().lastSequence).toBe(0);
  });

  it("deduplicates overlapping HTTP history and WebSocket tail events and records run_finalized", () => {
    const store = new RunStore();
    sequenceCounter = 0;
    const history: BridgeEvent[] = [
      ev("run_state", {
        status: "ready",
        agentActive: false,
        sessionId: "s1",
        sessionFile: null,
        model: "fake",
        cwd: "/tmp/repo",
        queue: { steering: [], followUp: [] },
        pendingDialogIds: [],
        lastError: null,
      }),
      ev("message_completed", { messageId: "m1", role: "user", text: "hello" }),
      ev("message_completed", { messageId: "m2", role: "assistant", text: "first reply" }),
      ev("message_completed", { messageId: "m3", role: "user", text: "again" }),
    ];
    for (const event of history) store.applyEvent(event);
    // Live tail overlaps the last two HTTP events, then adds a new one.
    store.applyEvent(history[2]!);
    store.applyEvent(history[3]!);
    store.applyEvent(
      ev("message_completed", { messageId: "m4", role: "assistant", text: "second reply" }),
    );
    let state = store.getSnapshot();
    expect(state.messages.map((message) => message.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(state.lastSequence).toBe(5);

    store.applyEvent(
      ev("run_finalized", {
        status: "completed",
        reason: "normal_completion",
        summary: "second reply",
        branch: "agent/result",
        pullRequest: { url: "https://github.com/acme/target/pull/7", number: 7 },
        artifacts: [],
        error: null,
        messageCount: 4,
        sessionId: "s1",
      }),
    );
    state = store.getSnapshot();
    expect(state.runFinalized).toMatchObject({
      status: "completed",
      branch: "agent/result",
      summary: "second reply",
    });
    expect(state.run.status).toBe("stopped");
    expect(state.run.agentActive).toBe(false);
  });

  it("applies transient sequence-0 control-plane command ack/error events", () => {
    const store = new RunStore();
    readyRun(store);
    store.applyEvent({
      protocolVersion: PROTOCOL_VERSION,
      runId: "run-1",
      sequence: 0,
      timestamp: "2026-12-20T00:00:00.000Z",
      type: "command_error",
      payload: {
        commandId: "cmd-1",
        commandType: "prompt",
        code: "RUNNER_DISCONNECTED",
        message: "Runner is not connected",
      },
    });
    let state = store.getSnapshot();
    expect(state.commandErrors).toHaveLength(1);
    expect(state.commandErrors[0]).toMatchObject({
      commandId: "cmd-1",
      code: "RUNNER_DISCONNECTED",
    });
    expect(state.lastSequence).toBeGreaterThan(0); // unchanged by control event

    const cursorBefore = state.lastSequence;
    store.applyEvent({
      protocolVersion: PROTOCOL_VERSION,
      runId: "run-1",
      sequence: 0,
      timestamp: "2026-12-20T00:00:01.000Z",
      type: "command_ack",
      payload: { commandId: "cmd-1", commandType: "prompt", duplicate: true, data: { ok: true } },
    });
    state = store.getSnapshot();
    expect(state.lastSequence).toBe(cursorBefore);
    expect(state.commandErrors).toHaveLength(0);
    expect(state.commandAcks.at(-1)).toMatchObject({ commandId: "cmd-1", duplicate: true });
  });

  it("ignores empty message_block_completed events and settles prior streaming messages", () => {
    const store = new RunStore();
    readyRun(store);
    store.applyEvent(ev("agent_start", {}));
    store.applyEvent(
      ev("message_completed", {
        messageId: "m1",
        role: "assistant",
        text: "",
        thinking: "Checking files",
      }),
    );
    // Tool-only turns that emitted empty thinking_end blocks with no message_completed
    // must not leave orphan empty "streaming..." cards in the conversation.
    for (const orphanId of ["m2", "m3", "m4"]) {
      store.applyEvent(
        ev("message_block_completed", {
          messageId: orphanId,
          contentIndex: 0,
          kind: "thinking",
          content: "",
        }),
      );
    }
    expect(store.getSnapshot().messages.map((m) => m.id)).toEqual(["m1"]);

    // Starting a new assistant message settles any lingering prior streaming message.
    store.applyEvent(
      ev("assistant_delta", {
        messageId: "m5",
        contentIndex: 0,
        kind: "thinking",
        delta: "Drafting fix",
      }),
    );
    expect(messageById(store.getSnapshot(), "m5")?.streaming).toBe(true);
    store.applyEvent(
      ev("assistant_delta", {
        messageId: "m6",
        contentIndex: 0,
        kind: "text",
        delta: "Done",
      }),
    );
    expect(messageById(store.getSnapshot(), "m5")?.streaming).toBe(false);
    expect(messageById(store.getSnapshot(), "m6")).toMatchObject({
      text: "Done",
      streaming: true,
    });
  });
});
