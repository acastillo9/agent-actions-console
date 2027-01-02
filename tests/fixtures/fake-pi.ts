#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
const completedMessages: Array<Record<string, unknown>> = [];
const entryIds: string[] = [];

const cliArgs = process.argv.slice(2);
function argValue(flag: string): string | undefined {
  const index = cliArgs.indexOf(flag);
  if (index !== -1 && cliArgs[index + 1] !== undefined) return cliArgs[index + 1];
  const prefixed = cliArgs.find((arg) => arg.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1) : undefined;
}
const sessionDirArg = argValue("--session-dir") ?? join(process.cwd(), ".agent-actions-console", "sessions");
const requestedSessionFile = argValue("--session");
let sessionId = `fake-session-${process.pid}`;
let sessionFile = join(sessionDirArg, `fake-session-${process.pid}.jsonl`);
mkdirSync(sessionDirArg, { recursive: true });
if (requestedSessionFile !== undefined) {
  sessionFile = requestedSessionFile;
  let existing: string;
  try {
    existing = readFileSync(requestedSessionFile, "utf8");
  } catch {
    process.stderr.write("fake-pi: requested session file does not exist\n");
    process.exit(23);
  }
  const lines = existing.split("\n").filter((line) => line.trim().length > 0);
  for (const line of lines) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      process.stderr.write("fake-pi: requested session file is malformed\n");
      process.exit(24);
    }
    if (parsed.type === "session" && typeof parsed.id === "string") {
      sessionId = parsed.id;
    } else if (parsed.type === "message" && typeof parsed.message === "object" && parsed.message !== null) {
      completedMessages.push(parsed.message as Record<string, unknown>);
      entryIds.push(typeof parsed.id === "string" ? parsed.id : `entry-${entryIds.length}`);
    }
  }
} else {
  writeFileSync(
    sessionFile,
    `${JSON.stringify({ type: "session", id: sessionId })}\n`,
    { mode: 0o600 },
  );
}
function persistMessage(message: Record<string, unknown>): void {
  completedMessages.push(message);
  const id = `entry-${entryIds.length}`;
  entryIds.push(id);
  appendFileSync(sessionFile, `${JSON.stringify({ type: "message", id, message })}\n`);
}

interface ActiveRun {
  token: number;
  interval: ReturnType<typeof setInterval> | null;
  timers: Array<ReturnType<typeof setTimeout>>;
  assistantTimestamp: number;
  assistantText: string;
}

let activeRun: ActiveRun | null = null;
let runToken = 0;
let stubbornAbort = false;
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
  const message = { role: "user", content: text, timestamp };
  persistMessage(message);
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
  persistMessage(message);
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
  activeRun = {
    token: ++runToken,
    interval: null,
    timers: [],
    assistantTimestamp: timestamp,
    assistantText: "Waiting for your answer",
  };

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

function runCumulativeToolScenario(message: string): void {
  emitUserMessage(message);
  emit({ type: "agent_start" });
  streaming = true;
  const timestamp = nextTimestamp();
  beginAssistant(timestamp);
  emitDelta("Building ");
  const tool = { toolCallId: "tc-stream", toolName: "build" };
  emit({ type: "tool_execution_start", ...tool, args: { target: "fixture" } });
  let result = "";
  function burst(first: number, last: number): void {
    for (let i = first; i <= last; i++) {
      const line = `line ${i}: compiled module ${i % 17} with ${i * 37} tokens in ${i % 9} ms`;
      result += line.padEnd(79, " ") + "\n";
      emit({ type: "tool_execution_update", ...tool, partialResult: result });
    }
  }
  burst(1, 70);
  trackTimeout(() => {
    if (!streaming) return;
    burst(71, 140);
    emit({ type: "tool_execution_end", ...tool, result, isError: false, durationMs: 650 });
    emitDelta("complete");
    endAssistant(timestamp, "Building complete");
    settle(false);
  }, 650);
}

function runOpenToolScenario(message: string): void {
  emitUserMessage(message);
  emit({ type: "agent_start" });
  streaming = true;
  const timestamp = nextTimestamp();
  beginAssistant(timestamp);
  emitDelta("Working with an in-flight subagent tool");
  emit({
    type: "tool_execution_start",
    toolCallId: "tc-open-subagent",
    toolName: "subagent",
    args: { description: "long-running task" },
  });
  activeRun = {
    token: ++runToken,
    interval: null,
    timers: [],
    assistantTimestamp: timestamp,
    assistantText: "Working with an in-flight subagent tool",
  };
}

function runStubbornScenario(message: string): void {
  emitUserMessage(message);
  emit({ type: "agent_start" });
  streaming = true;
  stubbornAbort = true;
  const timestamp = nextTimestamp();
  beginAssistant(timestamp);
  emitDelta("unsettled agent that ignores abort");
  const run: ActiveRun = {
    token: ++runToken,
    interval: null,
    timers: [],
    assistantTimestamp: timestamp,
    assistantText: "unsettled agent that ignores abort",
  };
  activeRun = run;
  run.interval = setInterval(() => {
    if (activeRun !== run) return;
    emitDelta("still-working ");
  }, 40);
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

function emitToolStartEnd(
  toolCallId: string,
  toolName: string,
  args: JsonRecord,
  details: unknown,
  isError = false,
): void {
  emit({ type: "tool_execution_start", toolCallId, toolName, args });
  emit({
    type: "tool_execution_end",
    toolCallId,
    toolName,
    result: {
      content: [{ type: "text", text: isError ? "error" : "ok" }],
      details,
    },
    isError,
    durationMs: 3,
  });
}

function reportPhaseTool(
  toolCallId: string,
  report: {
    phase: string;
    status: string;
    summary?: string | null;
    artifactPath?: string;
    pullRequestUrl?: string;
    branch?: string;
    commit?: string;
  },
): void {
  emitToolStartEnd(toolCallId, "report_superpowers_phase", report, {
    kind: "phase_report",
    acknowledged: true,
    report: {
      phase: report.phase,
      status: report.status,
      summary: report.summary ?? null,
      ...(report.artifactPath !== undefined ? { artifactPath: report.artifactPath } : {}),
      ...(report.pullRequestUrl !== undefined ? { pullRequestUrl: report.pullRequestUrl } : {}),
      ...(report.branch !== undefined ? { branch: report.branch } : {}),
      ...(report.commit !== undefined ? { commit: report.commit } : {}),
    },
  });
}

function reportVerificationTool(
  toolCallId: string,
  report: { command: string; suite?: string; outcome: string; evidence: string },
): void {
  emitToolStartEnd(toolCallId, "report_verification", report, {
    kind: "verification_report",
    independentlyVerified: false,
    report: {
      command: report.command,
      suite: report.suite ?? null,
      outcome: report.outcome,
      evidence: report.evidence,
    },
  });
}

function writeWorkspaceFile(relativePath: string, content: string): void {
  const fullPath = join(process.cwd(), ...relativePath.split("/"));
  mkdirSync(join(fullPath, ".."), { recursive: true });
  writeFileSync(fullPath, content);
}

function dialogValueOf(response: JsonRecord): string | null {
  if (response.cancelled === true) return null;
  if (typeof response.value === "string") return response.value;
  if (typeof response.confirmed === "boolean") return String(response.confirmed);
  return null;
}

function runPhase3Scenario(message: string): void {
  emitUserMessage(message);
  emit({ type: "agent_start" });
  streaming = true;
  const timestamp = nextTimestamp();
  beginAssistant(timestamp);
  emitDelta("Starting supervised Superpowers workflow. ");
  const run: ActiveRun = {
    token: ++runToken,
    interval: null,
    timers: [],
    assistantTimestamp: timestamp,
    assistantText: "Starting supervised Superpowers workflow. ",
  };
  activeRun = run;
  const fail = (text: string): void => {
    emitDelta(text);
    run.assistantText += text;
    endAssistant(timestamp, run.assistantText);
    activeRun = null;
    settle(false);
  };
  void (async () => {
    const designPath = "docs/superpowers/specs/2026-12-20-demo-design.md";
    const planPath = "docs/superpowers/plans/2026-12-20-demo-plan.md";
    const ledgerPath = ".superpowers/sdd/demo-plan/progress.md";
    writeWorkspaceFile(
      designPath,
      [
        "# Demo design",
        "",
        "Add a greeting flag without changing defaults.",
        "",
        '<img src=x onerror="window.__xss=1">',
        "![remote](https://example.com/remote.png)",
        "[danger](javascript:alert(1))",
        "",
      ].join("\n"),
    );
    emitToolStartEnd("tc-phase-write-1", "write", { path: designPath }, {});
    reportPhaseTool("tc-phase-report-1", {
      phase: "brainstorming",
      status: "active",
      summary: "Clarified greeting behavior",
    });
    reportPhaseTool("tc-phase-report-2", {
      phase: "design_review",
      status: "active",
      summary: "Design ready for operator approval",
      artifactPath: designPath,
    });

    // Design approval through a structured select dialog.
    const designChoices = [
      { label: "Approve design", approved: true },
      { label: "Request changes", approved: false },
    ];
    const designToolArgs = {
      kind: "design",
      summary: "Approve the demo design",
      artifactPath: designPath,
      choices: designChoices,
    };
    emit({ type: "tool_execution_start", toolCallId: "tc-approval-design", toolName: "request_superpowers_approval", args: designToolArgs });
    const designResponse = await requestDialog({
      method: "select",
      title: "Design approval: Approve the demo design",
      options: designChoices.map((choice) => choice.label),
    });
    const designValue = dialogValueOf(designResponse);
    const designApproved = designValue === "Approve design" && designResponse.cancelled !== true;
    emit({
      type: "tool_execution_end",
      toolCallId: "tc-approval-design",
      toolName: "request_superpowers_approval",
      result: {
        content: [{ type: "text", text: designApproved ? "Approved" : "Not approved" }],
        details: {
          kind: "approval",
          approval: {
            approvalKind: "design",
            summary: "Approve the demo design",
            artifactPath: designPath,
            choices: designChoices.map((choice) => ({ ...choice, approved: choice.approved === true })),
            dialog: "select",
            outcome: designApproved ? "approved" : designResponse.cancelled ? "cancelled" : "answered",
            selectedChoice: designValue,
            approved: designApproved,
            cancelled: designResponse.cancelled === true,
            timedOut: false,
          },
        },
      },
      isError: false,
    });
    if (!designApproved) {
      fail("Design was not approved; stopping.");
      return;
    }
    reportPhaseTool("tc-phase-report-3", {
      phase: "design_review",
      status: "completed",
      summary: "Operator approved the design",
      artifactPath: designPath,
    });

    writeWorkspaceFile(
      planPath,
      [
        "# Demo implementation plan",
        "",
        "### Task 1",
        "- [ ] Add greeting flag",
        "### Task 2",
        "- [x] Document greeting flag",
        "- [q] malformed checkbox line",
        "- [ ] Duplicate task title",
        "- [ ] Duplicate task title",
        "",
      ].join("\n"),
    );
    emitToolStartEnd("tc-phase-write-2", "write", { path: planPath }, {});
    reportPhaseTool("tc-phase-report-4", {
      phase: "plan_review",
      status: "active",
      summary: "Plan ready for approval",
      artifactPath: planPath,
    });

    const planChoices = [
      { label: "Approve plan", approved: true },
      { label: "Request changes", approved: false },
    ];
    emit({ type: "tool_execution_start", toolCallId: "tc-approval-plan", toolName: "request_superpowers_approval", args: { kind: "plan", summary: "Approve demo plan", artifactPath: planPath, choices: planChoices } });
    const planResponse = await requestDialog({
      method: "select",
      title: "Plan approval: Approve demo plan",
      options: planChoices.map((choice) => choice.label),
    });
    const planValue = dialogValueOf(planResponse);
    const planApproved = planValue === "Approve plan" && planResponse.cancelled !== true;
    emit({
      type: "tool_execution_end",
      toolCallId: "tc-approval-plan",
      toolName: "request_superpowers_approval",
      result: {
        content: [{ type: "text", text: planApproved ? "Approved" : "Not approved" }],
        details: {
          kind: "approval",
          approval: {
            approvalKind: "plan",
            summary: "Approve demo plan",
            artifactPath: planPath,
            choices: planChoices.map((choice) => ({ ...choice, approved: choice.approved === true })),
            dialog: "select",
            outcome: planApproved ? "approved" : planResponse.cancelled ? "cancelled" : "answered",
            selectedChoice: planValue,
            approved: planApproved,
            cancelled: planResponse.cancelled === true,
            timedOut: false,
          },
        },
      },
      isError: false,
    });
    if (!planApproved) {
      fail("Plan was not approved; stopping.");
      return;
    }

    // Execution mode choice (chat/dialog fallback; inline baseline).
    const execResponse = await requestDialog({
      method: "select",
      title: "Choose execution mode",
      options: ["Execute inline", "Request subagent execution"],
    });
    const execValue = dialogValueOf(execResponse);
    if (execValue === "Request subagent execution") {
      reportPhaseTool("tc-phase-report-exec-note", {
        phase: "execution",
        status: "blocked",
        summary: "Subagent execution requested but no subagent tool is available",
      });
    }
    reportPhaseTool("tc-phase-report-5", {
      phase: "execution",
      status: "active",
      summary: "Executing plan inline",
      artifactPath: planPath,
    });

    writeWorkspaceFile(
      ledgerPath,
      [
        `# SDD ledger — plan: ${planPath}`,
        "Task 1: complete (commits abc1234..def5678, tests: node --test greeting.test.mjs → exit 0 — 1 passed (log: task-1-tests.log))",
        "Task 1: parked — Minor naming nit — Ruling: keep public name",
        "Final: minor (deferred): Add more examples",
        "Task 2: malformed ledger line without keyword",
        "",
      ].join("\n"),
    );
    emitToolStartEnd("tc-phase-write-3", "write", { path: ledgerPath }, {});
    reportPhaseTool("tc-phase-report-6", {
      phase: "review",
      status: "active",
      summary: "Reviewing the inline implementation",
      artifactPath: ledgerPath,
    });

    // Agent-reported verification and an observed test command result.
    reportVerificationTool("tc-verify-reported", {
      command: "node --test greeting.test.mjs",
      outcome: "passed",
      evidence: "1 test passed (agent-reported summary)",
    });
    emit({ type: "tool_execution_start", toolCallId: "tc-bash-test", toolName: "bash", args: { command: "node --test greeting.test.mjs" } });
    emit({
      type: "tool_execution_end",
      toolCallId: "tc-bash-test",
      toolName: "bash",
      result: { content: [{ type: "text", text: "# pass 1\n" }], details: {} },
      isError: false,
      durationMs: 12,
    });

    reportPhaseTool("tc-phase-report-7", {
      phase: "finishing",
      status: "waiting_for_approval",
      summary: "Waiting for explicit finish decision",
    });

    const finishChoices = [
      { label: "Push branch and create pull request", approved: true },
      { label: "Keep branch (no push)", approved: false },
    ];
    emit({ type: "tool_execution_start", toolCallId: "tc-approval-finish", toolName: "request_superpowers_approval", args: { kind: "finish", summary: "Approve finish action", choices: finishChoices } });
    const finishTimeout = message.includes("phase3-timeout") ? 100 : undefined;
    const finishResponse = await requestDialog(
      {
        method: "select",
        title: "Finish approval: Approve finish action",
        options: finishChoices.map((choice) => choice.label),
        ...(finishTimeout !== undefined ? { timeout: finishTimeout } : {}),
      },
      finishTimeout,
    );
    const finishValue = dialogValueOf(finishResponse);
    const finishCancelled = finishResponse.cancelled === true;
    const finishPush = finishValue === "Push branch and create pull request" && !finishCancelled;
    const finishKeep = finishValue === "Keep branch (no push)" && !finishCancelled;
    const finishOutcome = finishCancelled
      ? finishTimeout !== undefined
        ? "expired"
        : "cancelled"
      : finishPush
        ? "approved"
        : finishKeep
          ? "answered"
          : "unknown";
    emit({
      type: "tool_execution_end",
      toolCallId: "tc-approval-finish",
      toolName: "request_superpowers_approval",
      result: {
        content: [{ type: "text", text: `Finish: ${finishOutcome}` }],
        details: {
          kind: "approval",
          approval: {
            approvalKind: "finish",
            summary: "Approve finish action",
            choices: finishChoices.map((choice) => ({ ...choice, approved: choice.approved === true })),
            dialog: "select",
            outcome: finishOutcome,
            selectedChoice: finishValue,
            approved: finishPush,
            cancelled: finishCancelled && finishOutcome === "cancelled",
            timedOut: finishOutcome === "expired",
          },
        },
      },
      isError: false,
    });
    if (finishPush) {
      reportPhaseTool("tc-phase-report-8", {
        phase: "complete",
        status: "completed",
        summary: "Finish approved; branch pushed and PR opened",
        pullRequestUrl: "https://github.com/acme/target/pull/7",
      });
      emitDelta("Finish approved: pushed branch and created pull request. ");
      run.assistantText += "Finish approved: pushed branch and created pull request. ";
    } else if (finishKeep) {
      reportPhaseTool("tc-phase-report-8", {
        phase: "complete",
        status: "completed",
        summary: "Finish: kept branch without push",
      });
      emitDelta("Finish: keeping branch without pushing. ");
      run.assistantText += "Finish: keeping branch without pushing. ";
    } else {
      reportPhaseTool("tc-phase-report-8", {
        phase: "finishing",
        status: "blocked",
        summary: `Finish not approved (${finishOutcome}); nothing pushed`,
      });
      emitDelta("Finish was not approved; nothing was pushed. ");
      run.assistantText += "Finish was not approved; nothing was pushed. ";
    }
    emit({
      type: "message_update",
      usage: { cost: { total: 0.0123 } },
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "" },
    });
    endAssistant(timestamp, run.assistantText);
    activeRun = null;
    settle(false);
  })();
}

const followup = process.env.RUN_SUPERVISION_POLICY === "factory_pr_followup_v1";

// Only the lifecycle harness can opt its disposable checkout into a real delta.
// No prompt content supplies file names, Git arguments or fixture directives.
function commitFollowupFix(): void {
  const cwd = process.cwd();
  if (cwd !== process.env.FAKE_PI_FOLLOWUP_CWD || !cwd.startsWith(join(tmpdir(), "aac-jira-lifecycle-"))) {
    throw new Error("Expected a disposable follow-up checkout");
  }
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
  if (git("rev-parse", "--show-toplevel") !== cwd) throw new Error("Expected an isolated Git repository");
  writeFileSync("review-fix.txt", "Address review feedback\n", { flag: "wx" });
  git("add", "--", "review-fix.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.com", "commit", "-qm", "Review fix", "--", "review-fix.txt");
}

function runFactoryScenario(message: string): void {
  emitUserMessage(message);
  emit({ type: "agent_start" });
  streaming = true;
  const timestamp = nextTimestamp();
  beginAssistant(timestamp);
  emitDelta("Running factory workflow. ");
  const run: ActiveRun = {
    token: ++runToken,
    interval: null,
    timers: [],
    assistantTimestamp: timestamp,
    assistantText: "Running factory workflow. ",
  };
  activeRun = run;
  const skip = (token: string): boolean => !followup && message.includes(token);
  const retryFinish = skip("factory:retry-finish");
  const finishWith = (text: string): void => {
    emitDelta(text);
    run.assistantText += text;
    endAssistant(timestamp, run.assistantText);
    activeRun = null;
    settle(false);
  };
  const requestApproval = async (
    toolCallId: string,
    kind: "design" | "plan" | "finish",
    summary: string,
    choices: Array<{ label: string; approved: boolean }>,
    options: { artifactPath?: string; timeoutMs?: number } = {},
  ): Promise<void> => {
    emit({
      type: "tool_execution_start",
      toolCallId,
      toolName: "request_superpowers_approval",
      args: {
        kind,
        summary,
        ...(options.artifactPath !== undefined ? { artifactPath: options.artifactPath } : {}),
        choices,
      },
    });
    if (followup && kind === "finish") {
      // Exercise the real companion's host readiness check and selection handling over fake Pi RPC.
      const { createApprovalState, executeApprovalTool } = await import("../../packages/pi-extension/src/approvals.ts");
      const unsupported = (): never => { throw new Error("Unexpected follow-up dialog"); };
      const result = await executeApprovalTool({ kind, summary, choices }, {
        mode: "rpc", cwd: process.cwd(), hasUI: true,
        ui: {
          input: async (title, placeholder, opts) => dialogValueOf(await requestDialog({
            method: "input", title, placeholder, timeout: opts?.timeout,
          }, opts?.timeout)) ?? undefined,
          select: async (title, labels) => dialogValueOf(await requestDialog({
            method: "select", title, options: labels,
          })) ?? undefined,
          confirm: unsupported, editor: unsupported, notify: unsupported,
        },
      }, createApprovalState(), undefined, toolCallId);
      emit({ type: "tool_execution_end", toolCallId, toolName: "request_superpowers_approval", result, isError: false });
      return;
    }
    if (kind === "finish" && process.env.RUN_SUPERVISION_POLICY === "factory_v1") {
      const check = await requestDialog({
        method: "input", title: "superpowers-dashboard:finish-check:v1", placeholder: toolCallId, timeout: 5_000,
      }, 5_000);
      if (check.value !== "ready") {
        emit({
          type: "tool_execution_end", toolCallId, toolName: "request_superpowers_approval",
          result: { content: [{ type: "text", text: `Finish blocked: ${check.value ?? "unavailable"}` }] },
          isError: true,
        });
        return;
      }
    }
    const response = await requestDialog(
      {
        method: "select",
        title: `${kind === "design" ? "Design approval" : kind === "plan" ? "Plan approval" : "Finish approval"}: ${summary}`,
        options: choices.map((choice) => choice.label),
        ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
      },
      options.timeoutMs,
    );
    const value = dialogValueOf(response);
    const selected = choices.find((choice) => choice.label === value);
    const timedOut = response.cancelled === true && options.timeoutMs !== undefined;
    const approved = response.cancelled !== true && selected?.approved === true;
    const outcome = response.cancelled === true
      ? timedOut
        ? "expired"
        : "cancelled"
      : approved
        ? "approved"
        : selected !== undefined
          ? "answered"
          : "unknown";
    emit({
      type: "tool_execution_end",
      toolCallId,
      toolName: "request_superpowers_approval",
      result: {
        content: [{ type: "text", text: `${kind}: ${outcome}` }],
        details: {
          kind: "approval",
          approval: {
            approvalKind: kind,
            summary,
            ...(options.artifactPath !== undefined ? { artifactPath: options.artifactPath } : {}),
            choices,
            dialog: "select",
            outcome,
            selectedChoice: value,
            approved,
            cancelled: response.cancelled === true && !timedOut,
            timedOut,
          },
        },
      },
      isError: false,
    });
  };
  void (async () => {
    const designPath = "docs/superpowers/specs/2026-12-20-factory-design.md";
    const planPath = "docs/superpowers/plans/2026-12-20-factory-plan.md";
    if (!followup && !retryFinish && !skip("factory:no-design")) {
      reportPhaseTool("tc-factory-phase-design", {
        phase: "design_review",
        status: "active",
        summary: "Design ready for approval",
        artifactPath: designPath,
      });
      await requestApproval(
        "tc-factory-design",
        "design",
        "Approve factory design",
        [
          { label: "Approve design", approved: true },
          { label: "Request changes", approved: false },
        ],
        { artifactPath: designPath },
      );
    }
    if (!followup && !retryFinish && !skip("factory:no-plan")) {
      reportPhaseTool("tc-factory-phase-plan", {
        phase: "plan_review",
        status: "active",
        summary: "Plan ready for approval",
        artifactPath: planPath,
      });
      await requestApproval(
        "tc-factory-plan",
        "plan",
        "Approve factory plan",
        [
          { label: "Approve plan", approved: true },
          { label: "Request changes", approved: false },
        ],
        { artifactPath: planPath },
      );
    }
    if (followup) commitFollowupFix();
    if (skip("factory:active-execution")) {
      reportPhaseTool("tc-factory-phase-exec", { phase: "execution", status: "active", summary: "Started execution" });
    } else if ((!retryFinish && !skip("factory:no-execution")) || skip("factory:complete-execution")) {
      reportPhaseTool(retryFinish ? "tc-factory-phase-exec-retry" : "tc-factory-phase-exec", {
        phase: "execution",
        status: "completed",
        summary: "Execution completed inline",
        ...(followup ? {} : { artifactPath: planPath }),
      });
    }
    if (!retryFinish && !skip("factory:no-review")) {
      reportPhaseTool("tc-factory-phase-review", {
        phase: "review",
        status: "completed",
        summary: "Review completed",
      });
    }
    if (!retryFinish && !skip("factory:no-verification")) {
      if (skip("factory:retry-verification")) {
        emitToolStartEnd("tc-first-test", "bash", { command: "pnpm test" }, {}, true);
        const command = "TEST_DATABASE_URL=postgres://fixture:db-retry-canary@localhost/test pnpm test";
        emitToolStartEnd("tc-retry-test", "bash", { command }, {});
        reportVerificationTool("tc-retry-report", {
          command,
          suite: "unit-and-ops-tests",
          outcome: "passed",
          evidence: "All test files passed on retry",
        });
      } else if (skip("factory:bad-verification")) {
        reportVerificationTool("tc-factory-verify-fail", {
          command: "node --test failing.test.mjs",
          outcome: "failed",
          evidence: "1 failing test (agent-reported)",
        });
        reportVerificationTool("tc-factory-verify-unrelated", {
          command: "node --test greeting.test.mjs",
          outcome: "passed",
          evidence: "1 passed (unrelated command)",
        });
      } else {
        reportVerificationTool("tc-factory-verify", {
          command: "node --test greeting.test.mjs",
          outcome: "passed",
          evidence: "1 passed (agent-reported)",
        });
        emit({
          type: "tool_execution_start",
          toolCallId: "tc-factory-bash-test",
          toolName: "bash",
          args: { command: "node --test greeting.test.mjs" },
        });
        emit({
          type: "tool_execution_end",
          toolCallId: "tc-factory-bash-test",
          toolName: "bash",
          result: { content: [{ type: "text", text: "# pass 1\n" }], details: {} },
          isError: false,
          durationMs: 8,
        });
      }
    }
    if (!skip("factory:no-finish")) {
      const finishChoices = [
        { label: followup ? "Update existing pull request" : "Push branch and create pull request", approved: true },
        { label: "Keep branch (no push)", approved: false },
      ];
      if (skip("factory:finish-free-text")) {
        emit({
          type: "tool_execution_start",
          toolCallId: "tc-factory-finish-free",
          toolName: "request_superpowers_approval",
          args: { kind: "finish", summary: "Approve finish action", choices: finishChoices },
        });
        const response = await requestDialog({
          method: "input",
          title: "Finish approval: Approve finish action",
          placeholder: "free text is not approval",
        });
        const value = dialogValueOf(response);
        emit({
          type: "tool_execution_end",
          toolCallId: "tc-factory-finish-free",
          toolName: "request_superpowers_approval",
          result: {
            content: [{ type: "text", text: "Finish: answered (not approved)" }],
            details: {
              kind: "approval",
              approval: {
                approvalKind: "finish",
                summary: "Approve finish action",
                choices: finishChoices,
                dialog: "input",
                outcome: "answered",
                selectedChoice: value,
                approved: false,
                cancelled: false,
                timedOut: false,
              },
            },
          },
          isError: false,
        });
      } else {
        await requestApproval(
          retryFinish ? "tc-factory-finish-retry" : "tc-factory-finish",
          "finish",
          "Approve finish action",
          finishChoices,
          skip("factory:finish-timeout") ? { timeoutMs: 100 } : {},
        );
      }
    }
    if (skip("factory:late-failure")) {
      reportVerificationTool("tc-factory-late-failure", {
        command: "node --test late.test.mjs", outcome: "failed", evidence: "Failure after the finish decision",
      });
    }
    reportPhaseTool(retryFinish ? "tc-factory-phase-complete-retry" : "tc-factory-phase-complete", {
      phase: "complete",
      status: "completed",
      summary: "Factory scenario finished",
    });
    finishWith("Factory scenario complete.");
  })();
}

function startScenario(message: string, rawEmitMalformed: boolean): void {
  if (rawEmitMalformed) {
    emitRaw("this line is not json\n");
  }
  if (followup || message.includes("factory")) {
    runFactoryScenario(message);
    return;
  }
  if (message.includes("phase3")) {
    runPhase3Scenario(message);
    return;
  }
  if (message.includes("cumulative-tool-stream")) {
    runCumulativeToolScenario(message);
    return;
  }
  if (message.includes("open-tool")) {
    runOpenToolScenario(message);
    return;
  }
  if (message.includes("stubborn-abort")) {
    runStubbornScenario(message);
    return;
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
        sessionFile,
        sessionId,
        autoCompactionEnabled: false,
        messageCount: completedMessages.length,
        pendingMessageCount: queue.steering.length + queue.followUp.length,
      });
      return;

    case "get_messages":
      respond(id, "get_messages", true, { messages: completedMessages.slice(-500) });
      return;

    case "get_entries": {
      const index = typeof command.since === "string" ? entryIds.indexOf(command.since) : -1;
      if (command.since !== undefined && index < 0) {
        respond(id, "get_entries", false, undefined, "Entry not found");
        return;
      }
      respond(id, "get_entries", true, {
        entries: completedMessages.slice(index + 1).map((message, offset) => ({
          type: "message",
          id: entryIds[index + 1 + offset],
          message,
        })),
        leafId: entryIds.at(-1) ?? null,
      });
      return;
    }

    case "prompt": {
      const message = typeof command.message === "string" ? command.message : "";
      if (message.includes("crash")) {
        process.stderr.write("fake-pi: simulated crash during prompt\n");
        process.exit(7);
      }
      if (message.includes("reject-prompt")) {
        respond(id, "prompt", false, undefined, "Simulated prompt rejection");
        return;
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
      if (!stubbornAbort) abortActiveRun();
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
