#!/usr/bin/env node
import { appendFileSync } from "node:fs";

type JsonRecord = Record<string, unknown>;

const argvLog = process.env.FAKE_PI_ARGV_LOG;
if (argvLog) {
  appendFileSync(
    argvLog,
    `${JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), pid: process.pid })}\n`,
  );
}

if (process.env.FAKE_PI_STDERR_ON_START === "1") {
  process.stderr.write("fake-pi: startup diagnostics on stderr\n");
}

if (process.env.FAKE_PI_EXIT_ON_START === "1") {
  process.stderr.write("fake-pi: simulated startup failure\n");
  process.exit(42);
}

if (process.env.FAKE_PI_IGNORE_EOF !== "1") {
  process.stdin.on("end", () => {
    setTimeout(() => process.exit(0), 5);
  });
} else {
  process.stdin.resume();
  // Keep the event loop alive after stdin closes so escalation tests are meaningful.
  setInterval(() => undefined, 1 << 30);
}
if (process.env.FAKE_PI_IGNORE_EOF === "1" && process.env.FAKE_PI_IGNORE_TERM === "1") {
  process.on("SIGTERM", () => undefined);
}

function emit(record: JsonRecord): void {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function emitRaw(line: string): void {
  process.stdout.write(line);
}

function respond(
  id: string | undefined,
  command: string,
  success: boolean,
  data?: unknown,
  error?: string,
): void {
  emit({
    ...(id !== undefined ? { id } : {}),
    type: "response",
    command,
    success,
    ...(data !== undefined ? { data } : {}),
    ...(error !== undefined ? { error } : {}),
  });
}

let timestampCounter = Date.now();
function nextTimestamp(): number {
  timestampCounter += 1;
  return timestampCounter;
}

const queue = { steering: [] as string[], followUp: [] as string[] };
let streaming = false;
let messageCount = 0;
const completedMessages: Array<Record<string, unknown>> = [];

interface ActiveRun {
  token: number;
  interval: ReturnType<typeof setInterval> | null;
  timers: Array<ReturnType<typeof setTimeout>>;
  assistantTimestamp: number;
  assistantText: string;
}

let activeRun: ActiveRun | null = null;
let runToken = 0;
let dialogCounter = 0;
const pendingDialogs = new Map<string, (response: JsonRecord) => void>();
const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

function trackTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(() => {
    pendingTimers.delete(timer);
    fn();
  }, ms);
  pendingTimers.add(timer);
  return timer;
}

function queueUpdate(): void {
  emit({
    type: "queue_update",
    steering: [...queue.steering],
    followUp: [...queue.followUp],
  });
}

function emitUserMessage(text: string): void {
  const timestamp = nextTimestamp();
  messageCount += 1;
  const message = { role: "user", content: text, timestamp };
  completedMessages.push(message);
  emit({
    type: "message_start",
    message,
  });
  emit({
    type: "message_end",
    message,
  });
}

function beginAssistant(timestamp: number): void {
  emit({
    type: "message_start",
    message: { role: "assistant", content: [], timestamp, stopReason: "pending" },
  });
  emit({
    type: "message_update",
    assistantMessageEvent: { type: "text_start", contentIndex: 0 },
  });
}

function emitDelta(delta: string, contentIndex = 0): void {
  emit({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex, delta },
  });
}

function endAssistant(
  timestamp: number,
  text: string,
  options: { stopReason?: string; errorMessage?: string } = {},
): void {
  const message = {
    role: "assistant",
    content: text.length > 0 ? [{ type: "text", text }] : [],
    timestamp,
    stopReason: options.stopReason ?? "stop",
    ...(options.errorMessage !== undefined ? { errorMessage: options.errorMessage } : {}),
  };
  completedMessages.push(message);
  emit({
    type: "message_update",
    assistantMessageEvent: { type: "text_end", contentIndex: 0, content: text },
  });
  emit({
    type: "message_end",
    message,
  });
}

function settle(aborted: boolean, willRetry = false): void {
  streaming = false;
  emit({ type: "agent_end", messages: [], willRetry });
  emit({ type: "agent_settled", aborted });
}

function requestDialog(fields: JsonRecord, timeoutMs?: number): Promise<JsonRecord> {
  dialogCounter += 1;
  const id = `fake-dialog-${dialogCounter}`;
  return new Promise((resolve) => {
    pendingDialogs.set(id, resolve);
    emit({ type: "extension_ui_request", id, ...fields });
    if (timeoutMs !== undefined) {
      trackTimeout(() => {
        if (pendingDialogs.delete(id)) resolve({ cancelled: true });
      }, timeoutMs + 25);
    }
  });
}

function parseDialogDescription(response: JsonRecord): string {
  if (response.cancelled === true) return "cancelled";
  if (typeof response.confirmed === "boolean") return `confirmed=${response.confirmed}`;
  if (typeof response.value === "string") return `value=${response.value}`;
  return JSON.stringify(response);
}

function runDialogScenario(message: string): void {
  emitUserMessage(message);
  emit({ type: "agent_start" });
  streaming = true;
  const timestamp = nextTimestamp();
  beginAssistant(timestamp);
  emitDelta("Waiting for your answer");

  let promise: Promise<JsonRecord>;
  if (message.includes("dialog:select")) {
    promise = requestDialog({
      method: "select",
      title: "Fake select dialog",
      options: ["Alpha", "Beta", "Gamma"],
    });
  } else if (message.includes("dialog:input")) {
    promise = requestDialog({
      method: "input",
      title: "Fake input dialog",
      placeholder: "type something",
    });
  } else if (message.includes("dialog:editor")) {
    promise = requestDialog({
      method: "editor",
      title: "Fake editor dialog",
      prefill: "line one\nline two",
    });
  } else if (message.includes("dialog:timeout")) {
    promise = requestDialog(
      { method: "confirm", title: "Timed confirm?", message: "Quick!", timeout: 80 },
      80,
    );
  } else {
    promise = requestDialog({
      method: "confirm",
      title: "Fake confirm dialog",
      message: "Proceed?",
    });
  }

  void promise.then((response) => {
    const description = parseDialogDescription(response);
    emitDelta(` — ${description}`);
    endAssistant(timestamp, `Waiting for your answer — ${description}`);
    settle(false);
  });
}

function runRetryScenario(message: string): void {
  emitUserMessage(message);
  emit({ type: "agent_start" });
  streaming = true;
  const firstTs = nextTimestamp();
  beginAssistant(firstTs);
  emitDelta("first attempt");
  endAssistant(firstTs, "first attempt", {
    stopReason: "error",
    errorMessage: "transient provider failure",
  });
  emit({ type: "agent_end", messages: [], willRetry: true });
  emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 20, errorMessage: "transient provider failure" });
  const run: ActiveRun = {
    token: ++runToken,
    interval: null,
    timers: [],
    assistantTimestamp: firstTs,
    assistantText: "first attempt",
  };
  activeRun = run;
  trackTimeout(() => {
    if (activeRun?.token !== run.token) return;
    emit({ type: "auto_retry_end", success: true, attempt: 1 });
    emit({ type: "agent_start" });
    const secondTs = nextTimestamp();
    beginAssistant(secondTs);
    emitDelta("second attempt ok");
    endAssistant(secondTs, "second attempt ok");
    activeRun = null;
    settle(false);
  }, 30);
}

function runProviderErrorScenario(message: string): void {
  emitUserMessage(message);
  emit({ type: "agent_start" });
  streaming = true;
  const timestamp = nextTimestamp();
  emit({
    type: "message_start",
    message: { role: "assistant", content: [], timestamp, stopReason: "pending" },
  });
  endAssistant(timestamp, "", { stopReason: "error", errorMessage: "Provider exploded" });
  activeRun = null;
  settle(false);
}

function runLifecycleScenario(message: string): void {
  emitUserMessage(message);
  emit({ type: "agent_start" });
  streaming = true;
  emit({ type: "compaction_start", reason: "manual" });
  emit({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
  emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 5, errorMessage: "retry me" });
  emit({ type: "auto_retry_end", success: true, attempt: 1 });
  emit({ type: "entry_appended", entry: { type: "custom", id: "entry-1" } });
  const timestamp = nextTimestamp();
  beginAssistant(timestamp);
  emitDelta("lifecycle complete");
  endAssistant(timestamp, "lifecycle complete");
  activeRun = null;
  settle(false);
}

function runLargeScenario(message: string): void {
  emitUserMessage(message);
  emit({ type: "agent_start" });
  streaming = true;
  const timestamp = nextTimestamp();
  beginAssistant(timestamp);
  let text = "";
  for (let i = 0; i < 400; i += 1) {
    const chunk = `${i.toString().padStart(4, "0")}:${"x".repeat(512)} `;
    text += chunk;
    emitDelta(chunk);
  }
  endAssistant(timestamp, text);
  activeRun = null;
  settle(false);
}

function runLongScenario(message: string): void {
  emitUserMessage(message);
  emit({ type: "agent_start" });
  streaming = true;
  const timestamp = nextTimestamp();
  beginAssistant(timestamp);
  const run: ActiveRun = {
    token: ++runToken,
    interval: null,
    timers: [],
    assistantTimestamp: timestamp,
    assistantText: "",
  };
  activeRun = run;
  let tick = 0;
  const emitTick = (): void => {
    if (activeRun !== run) return;
    tick += 1;
    const delta = `tick ${tick} `;
    run.assistantText += delta;
    emitDelta(delta);
  };
  emitTick();
  run.interval = setInterval(emitTick, 35);
}

function runDefaultScenario(message: string): void {
  emitUserMessage(message);
  emit({ type: "agent_start" });
  streaming = true;
  const timestamp = nextTimestamp();
  beginAssistant(timestamp);
  emitDelta("Hello ");

  trackTimeout(() => {
    if (!streaming) return;
    emitDelta("from fake Pi.");
    emit({
      type: "tool_execution_start",
      toolCallId: "tc-1",
      toolName: "bash",
      args: { command: "echo hello" },
    });
    emit({
      type: "tool_execution_update",
      toolCallId: "tc-1",
      toolName: "bash",
      args: { command: "echo hello" },
      partialResult: { content: [{ type: "text", text: "hel" }] },
    });
    emit({
      type: "tool_execution_end",
      toolCallId: "tc-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "hello\n" }] },
      isError: false,
      durationMs: 5,
    });

    if (message.includes("e2e")) {
      void requestDialog({
        method: "confirm",
        title: "Proceed with plan?",
        message: "Apply greeting change?",
      }).then((response) => {
        const verdict =
          response.cancelled === true
            ? "Cancelled."
            : response.confirmed === true
              ? "Confirmed: proceeding."
              : "Declined.";
        emitDelta(` ${verdict}`);
        endAssistant(timestamp, `Hello from fake Pi. ${verdict}`);
        activeRun = null;
        settle(false);
      });
      return;
    }

    emitDelta(" Tool finished.");
    endAssistant(timestamp, "Hello from fake Pi. Tool finished.");
    activeRun = null;
    settle(false);
  }, 15);
}

function startScenario(message: string, rawEmitMalformed: boolean): void {
  if (rawEmitMalformed) {
    emitRaw("this line is not json\n");
  }
  if (message.includes("long")) {
    runLongScenario(message);
    return;
  }
  if (message.includes("large")) {
    runLargeScenario(message);
    return;
  }
  if (message.includes("retry")) {
    runRetryScenario(message);
    return;
  }
  if (message.includes("provider-error")) {
    runProviderErrorScenario(message);
    return;
  }
  if (message.includes("lifecycle")) {
    runLifecycleScenario(message);
    return;
  }
  if (message.includes("dialog:")) {
    runDialogScenario(message);
    return;
  }
  runDefaultScenario(message);
}

function abortActiveRun(): void {
  const run = activeRun;
  if (!run) return;
  activeRun = null;
  if (run.interval) clearInterval(run.interval);
  for (const timer of run.timers) clearTimeout(timer);
  streaming = false;
  endAssistant(run.assistantTimestamp, run.assistantText, { stopReason: "aborted" });
  emit({ type: "agent_end", messages: [], willRetry: false });
  emit({ type: "agent_settled", aborted: true });
}

function handleCommand(command: JsonRecord): void {
  const id = typeof command.id === "string" ? command.id : undefined;
  const type = typeof command.type === "string" ? command.type : "";

  switch (type) {
    case "get_state":
      respond(id, "get_state", true, {
        model: {
          id: "fake-model",
          name: "Fake Model",
          provider: "fake",
          api: "fake",
          baseUrl: "http://127.0.0.1",
          reasoning: false,
          input: ["text"],
          contextWindow: 100000,
          maxTokens: 4096,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
        thinkingLevel: "off",
        isStreaming: streaming,
        isCompacting: false,
        steeringMode: "all",
        followUpMode: "one-at-a-time",
        sessionFile: `/tmp/fake-session-${process.pid}.jsonl`,
        sessionId: `fake-session-${process.pid}`,
        autoCompactionEnabled: false,
        messageCount,
        pendingMessageCount: queue.steering.length + queue.followUp.length,
      });
      return;

    case "get_messages":
      respond(id, "get_messages", true, { messages: completedMessages.slice(-500) });
      return;

    case "get_entries":
      respond(id, "get_entries", true, { entries: [], leafId: null });
      return;

    case "prompt": {
      const message = typeof command.message === "string" ? command.message : "";
      if (message.includes("crash")) {
        process.stderr.write("fake-pi: simulated crash during prompt\n");
        process.exit(7);
      }
      const streamingBehavior =
        typeof command.streamingBehavior === "string" ? command.streamingBehavior : undefined;
      if (streaming && streamingBehavior === undefined) {
        respond(
          id,
          "prompt",
          false,
          undefined,
          "Agent is streaming; specify streamingBehavior",
        );
        return;
      }
      if (streaming && streamingBehavior !== undefined) {
        if (streamingBehavior === "steer") queue.steering.push(message);
        else queue.followUp.push(message);
        respond(id, "prompt", true, { disposition: "queued" });
        queueUpdate();
        return;
      }
      if (message.includes("dialog:blocking")) {
        // Mimic a Pi extension command whose prompt response waits on a dialog.
        void requestDialog({
          method: "confirm",
          title: "Blocking extension confirm?",
          message: "The prompt response waits for this answer.",
        }).then((response) => {
          const verdict = response.cancelled === true ? "cancelled" : String(response.confirmed);
          respond(id, "prompt", true, { disposition: "handled" });
          emit({
            type: "extension_ui_request",
            id: `notify-${++dialogCounter}`,
            method: "notify",
            message: `blocking dialog resolved: ${verdict}`,
            notifyType: "info",
          });
        });
        return;
      }
      respond(id, "prompt", true, { disposition: "started" });
      const rawMalformed = message.includes("malformed");
      trackTimeout(() => startScenario(message, rawMalformed), 0);
      return;
    }

    case "steer": {
      const message = typeof command.message === "string" ? command.message : "";
      queue.steering.push(message);
      respond(id, "steer", true, { disposition: "queued" });
      queueUpdate();
      return;
    }

    case "follow_up": {
      const message = typeof command.message === "string" ? command.message : "";
      queue.followUp.push(message);
      respond(id, "follow_up", true, { disposition: "queued" });
      queueUpdate();
      return;
    }

    case "clear_queue": {
      const steering = [...queue.steering];
      const followUp = [...queue.followUp];
      queue.steering = [];
      queue.followUp = [];
      respond(id, "clear_queue", true, { steering, followUp });
      queueUpdate();
      return;
    }

    case "abort": {
      abortActiveRun();
      respond(id, "abort", true);
      return;
    }

    case "extension_ui_response": {
      const responseId = typeof command.id === "string" ? command.id : "";
      const resolver = pendingDialogs.get(responseId);
      if (resolver) {
        pendingDialogs.delete(responseId);
        resolver(command);
      }
      return;
    }

    case "test_echo": {
      const value = command.value;
      const delayMs = typeof command.delayMs === "number" ? command.delayMs : 0;
      const response = () => {
        respond(id, "test_echo", true, { value });
        if (command.duplicateResponse === true) {
          respond(id, "test_echo", true, { value });
        }
        if (command.unknownIdResponse === true) {
          respond("bogus-id", "test_echo", true, { value: "bogus" });
        }
        if (command.emitMalformed === true) {
          emitRaw("{broken json\n");
        }
      };
      if (delayMs > 0) trackTimeout(response, delayMs);
      else response();
      return;
    }

    default:
      respond(id, type || "unknown", false, undefined, `Unknown fake Pi command: ${type}`);
  }
}

const decoder = new TextDecoder("utf-8", { fatal: false });
let inputBuffer = Buffer.alloc(0);

process.stdin.on("data", (chunk: Buffer) => {
  inputBuffer = Buffer.concat([inputBuffer, chunk]);
  let newline = inputBuffer.indexOf(0x0a);
  while (newline !== -1) {
    let line = inputBuffer.subarray(0, newline);
    inputBuffer = inputBuffer.subarray(newline + 1);
    if (line.length > 0 && line[line.length - 1] === 0x0d) {
      line = line.subarray(0, line.length - 1);
    }
    if (line.length > 0) {
      const text = decoder.decode(line);
      try {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          handleCommand(parsed as JsonRecord);
        } else {
          respond(undefined, "parse", false, undefined, "Command must be an object");
        }
      } catch {
        respond(undefined, "parse", false, undefined, "Failed to parse command");
      }
    }
    newline = inputBuffer.indexOf(0x0a);
  }
});

process.stdin.on("end", () => {
  for (const timer of pendingTimers) clearTimeout(timer);
  pendingTimers.clear();
  if (process.env.FAKE_PI_IGNORE_EOF !== "1") {
    setTimeout(() => process.exit(0), 5);
  }
});

// Keep the process alive while reading stdin even when no other handles exist.
process.stdin.resume();
