import { describe, expect, it } from "vitest";
import {
  BridgeEventSchema,
  LIMITS,
  PROTOCOL_VERSION,
  parseCommandBytes,
  validateBridgeEvent,
  validateBrowserCommand,
  type BridgeEvent,
  type BrowserCommand,
  type EventPayloads,
} from "../src/index.js";

const base = { protocolVersion: PROTOCOL_VERSION, commandId: "cmd-1" };

function expectOk(input: unknown): BrowserCommand {
  const result = validateBrowserCommand(input);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error.message);
  return result.command;
}

describe("protocol command validation", () => {
  it("accepts every documented command shape", () => {
    const commands: unknown[] = [
      { ...base, type: "start" },
      { ...base, type: "prompt", message: "hello" },
      { ...base, type: "prompt", message: "hello", streamingMode: "steer" },
      { ...base, type: "prompt", message: "hello", streamingMode: "follow_up" },
      { ...base, type: "steer", message: "change direction" },
      { ...base, type: "follow_up", message: "afterwards" },
      { ...base, type: "abort" },
      { ...base, type: "abort", clearQueue: true },
      { ...base, type: "dialog_response", requestId: "d1", response: { cancelled: true } },
      { ...base, type: "dialog_response", requestId: "d1", response: { value: "A" } },
      { ...base, type: "dialog_response", requestId: "d1", response: { confirmed: false } },
      { ...base, type: "resume", afterSequence: 0 },
      { ...base, type: "resume", afterSequence: 5, runId: "run-1" },
      { ...base, type: "ping" },
      { ...base, type: "ping", nonce: "abc" },
      { ...base, type: "shutdown" },
    ];
    for (const command of commands) expectOk(command);
  });

  it("rejects unknown command types with UNKNOWN_COMMAND", () => {
    const result = validateBrowserCommand({ ...base, type: "exec" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("UNKNOWN_COMMAND");
      expect(result.error.commandId).toBe("cmd-1");
    }
  });

  it("rejects unsupported protocol versions", () => {
    const result = validateBrowserCommand({ ...base, protocolVersion: 99, type: "ping" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("UNSUPPORTED_PROTOCOL_VERSION");
  });

  it("rejects unknown extra fields", () => {
    const result = validateBrowserCommand({ ...base, type: "start", extra: true });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("VALIDATION_ERROR");
  });

  it("validates command ids and messages", () => {
    expect(validateBrowserCommand({ protocolVersion: 1, commandId: "bad id", type: "ping" }).ok).toBe(
      false,
    );
    expect(
      validateBrowserCommand({
        protocolVersion: 1,
        commandId: "x".repeat(LIMITS.maxCommandIdLength + 1),
        type: "ping",
      }).ok,
    ).toBe(false);
    expect(validateBrowserCommand({ ...base, type: "prompt", message: "   " }).ok).toBe(false);
    expect(
      validateBrowserCommand({
        ...base,
        type: "prompt",
        message: "x".repeat(LIMITS.maxMessageChars + 1),
      }).ok,
    ).toBe(false);
    expect(validateBrowserCommand({ ...base, type: "prompt", message: "hi", streamingMode: "x" }).ok).toBe(
      false,
    );
  });

  it("validates dialog responses and request ids", () => {
    expect(
      validateBrowserCommand({
        ...base,
        type: "dialog_response",
        requestId: "",
        response: { cancelled: true },
      }).ok,
    ).toBe(false);
    expect(
      validateBrowserCommand({
        ...base,
        type: "dialog_response",
        requestId: "d1",
        response: { cancelled: false },
      }).ok,
    ).toBe(false);
    expect(
      validateBrowserCommand({
        ...base,
        type: "dialog_response",
        requestId: "d1",
        response: { value: "x".repeat(LIMITS.maxDialogValueChars + 1) },
      }).ok,
    ).toBe(false);
  });

  it("parses raw bytes and reports invalid JSON / oversized JSON", () => {
    const ok = parseCommandBytes(JSON.stringify({ ...base, type: "ping" }));
    expect(ok.ok).toBe(true);

    const badJson = parseCommandBytes("{not json");
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.error.code).toBe("INVALID_JSON");

    const invalidUtf8 = parseCommandBytes(new Uint8Array([0xff, 0xfe]));
    expect(invalidUtf8.ok).toBe(false);
    if (!invalidUtf8.ok) expect(invalidUtf8.error.code).toBe("INVALID_JSON");

    const oversized = parseCommandBytes("x".repeat(LIMITS.maxCommandBytes + 1));
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.error.code).toBe("OVERSIZED_MESSAGE");

    const multibyteOversized = parseCommandBytes("é".repeat(Math.floor(LIMITS.maxCommandBytes / 2) + 2));
    expect(multibyteOversized.ok).toBe(false);
    if (!multibyteOversized.ok) expect(multibyteOversized.error.code).toBe("OVERSIZED_MESSAGE");
  });
});

describe("protocol event validation", () => {
  const baseEvent = {
    protocolVersion: PROTOCOL_VERSION,
    runId: "run-1",
    sequence: 1,
    timestamp: "2026-12-20T00:00:00.000Z",
  };
  const runState: EventPayloads["run_state"] = {
    status: "ready",
    agentActive: false,
    sessionId: "s1",
    sessionFile: "/tmp/session.jsonl",
    model: "model",
    cwd: "/tmp/repo",
    queue: { steering: [], followUp: [] },
    pendingDialogIds: [],
    lastError: null,
  };

  const events: BridgeEvent[] = [
    { ...baseEvent, sequence: 0, type: "connection_state", payload: { connected: true, activeClients: 1, latestSequence: 0, oldestSequence: null } },
    { ...baseEvent, type: "run_state", payload: runState },
    { ...baseEvent, type: "assistant_delta", payload: { messageId: "m1", contentIndex: 0, delta: "hi", kind: "text" } },
    { ...baseEvent, type: "message_block_completed", payload: { messageId: "m1", contentIndex: 0, kind: "text", content: "hi" } },
    { ...baseEvent, type: "message_completed", payload: { messageId: "m1", role: "assistant", text: "hi" } },
    { ...baseEvent, type: "tool_start", payload: { toolCallId: "t1", toolName: "bash", args: "{}" } },
    { ...baseEvent, type: "tool_update", payload: { toolCallId: "t1", toolName: "bash", partialResult: "x" } },
    { ...baseEvent, type: "tool_end", payload: { toolCallId: "t1", toolName: "bash", result: "ok", isError: false, durationMs: 1 } },
    { ...baseEvent, type: "extension_ui_request", payload: { requestId: "d1", method: "select", title: "Pick", options: ["A", "B"] } },
    { ...baseEvent, type: "dialog_resolved", payload: { requestId: "d1", resolution: "answered" } },
    { ...baseEvent, type: "command_ack", payload: { commandId: "c1", commandType: "ping", data: { nonce: null } } },
    { ...baseEvent, type: "command_error", payload: { code: "VALIDATION_ERROR", message: "bad" } },
    { ...baseEvent, type: "agent_start", payload: {} },
    { ...baseEvent, type: "agent_end", payload: { willRetry: true } },
    { ...baseEvent, type: "agent_settled", payload: { aborted: false } },
    { ...baseEvent, type: "queue_update", payload: { steering: ["a"], followUp: [] } },
    { ...baseEvent, type: "retry", payload: { phase: "start", attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "x" } },
    { ...baseEvent, type: "compaction", payload: { phase: "end", reason: "manual", aborted: false } },
    { ...baseEvent, type: "diagnostic", payload: { level: "info", source: "stderr", message: "log" } },
    { ...baseEvent, type: "process_exit", payload: { code: 0, signal: null, expected: true } },
    { ...baseEvent, sequence: 0, type: "replay_gap", payload: { reason: "cursor_before_oldest", requestedAfterSequence: 0, oldestSequence: 5, latestSequence: 10 } },
  ];

  it("validates all event types", () => {
    for (const event of events) {
      expect(BridgeEventSchema.safeParse(event).success, event.type).toBe(true);
      const validated = validateBridgeEvent(event);
      expect(validated.ok, event.type).toBe(true);
    }
  });

  it("rejects events with missing envelope fields or wrong types", () => {
    expect(validateBridgeEvent({ ...events[2], sequence: "1" }).ok).toBe(false);
    expect(validateBridgeEvent({ ...events[2], protocolVersion: 2 }).ok).toBe(false);
    expect(validateBridgeEvent({ ...events[2], type: "assistant_delta", payload: { messageId: "m" } }).ok).toBe(false);
    expect(validateBridgeEvent({ type: "unknown", payload: {} }).ok).toBe(false);
  });
});
