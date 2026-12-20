import { afterEach, describe, expect, it } from "vitest";
import {
  LIMITS,
  PROTOCOL_VERSION,
  type BridgeEvent,
  type BrowserCommand,
  type DialogResponse,
} from "@agent-actions-console/protocol";
import {
  createTestContext,
  loggedPid,
  pidExists,
  waitForCondition,
  type TestClient,
  type TestContext,
} from "./helpers";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

async function setup(options?: Parameters<typeof createTestContext>[0]): Promise<TestContext> {
  const ctx = await createTestContext(options);
  cleanups.push(ctx.cleanup);
  return ctx;
}

function loggedSequences(client: TestClient): number[] {
  return client.events.filter((event) => event.sequence > 0).map((event) => event.sequence);
}

async function readyStarted(ctx: TestContext, client: TestClient): Promise<void> {
  await client.resume(0);
  await client.request({ type: "start" });
  await client.waitForType("run_state", (event) => event.payload.status === "ready");
  expect(ctx.server.url.startsWith("http://127.0.0.1:")).toBe(true);
}

describe("local bridge integration", () => {
  it("streams conversation, tools, dialogs, replay, dedupe, dialog validation, and shutdown", async () => {
    const ctx = await setup();
    const client1 = await ctx.connect();
    const connection = await client1.waitForType("connection_state");
    expect(connection.sequence).toBe(0);
    expect(connection.payload).toMatchObject({ connected: true, activeClients: 1 });

    await readyStarted(ctx, client1);
    const client2 = await ctx.connect();
    await client2.resume(0);
    expect(
      client2.events.some(
        (event) => event.type === "run_state" && event.payload.status === "ready",
      ),
    ).toBe(true);

    const ping = await client2.request({ type: "ping", nonce: "hello" });
    expect(ping.type).toBe("command_ack");
    if (ping.type === "command_ack") {
      expect(ping.payload.data).toMatchObject({ nonce: "hello" });
    }

    const promptAfter = client1.events.length;
    const promptAck = await client1.request({ type: "prompt", message: "e2e greeting" });
    expect(promptAck.type).toBe("command_ack");
    if (promptAck.type === "command_ack") {
      expect(promptAck.payload.data).toMatchObject({ disposition: "started" });
    }
    // Prompt acceptance is not completion.
    expect(
      client1.events.slice(promptAfter).some((event) => event.type === "agent_settled"),
    ).toBe(false);

    await client1.waitForType("assistant_delta", (event) => event.payload.delta.includes("Hello"), {
      after: promptAfter,
    });
    await client1.waitForType("tool_start", (event) => event.payload.toolName === "bash", {
      after: promptAfter,
    });
    const toolEnd = await client1.waitForType("tool_end", () => true, { after: promptAfter });
    expect(toolEnd.payload.isError).toBe(false);
    expect(String(toolEnd.payload.result)).toContain("hello");

    const dialogRequest = await client1.waitForType(
      "extension_ui_request",
      (event) => event.payload.method === "confirm",
      { after: promptAfter },
    );
    expect(dialogRequest.payload.title).toBe("Proceed with plan?");
    await client2.waitForType(
      "extension_ui_request",
      (event) => event.payload.requestId === dialogRequest.payload.requestId,
    );

    const wrongShape = await client1.request({
      type: "dialog_response",
      requestId: dialogRequest.payload.requestId,
      response: { value: "not a confirm" },
    });
    expect(wrongShape.type).toBe("command_error");
    if (wrongShape.type === "command_error") {
      expect(wrongShape.payload.code).toBe("INVALID_DIALOG_RESPONSE");
    }

    const unknownDialog = await client1.request({
      type: "dialog_response",
      requestId: "does-not-exist",
      response: { confirmed: true } as DialogResponse,
    });
    expect(unknownDialog.type).toBe("command_error");
    if (unknownDialog.type === "command_error") {
      expect(unknownDialog.payload.code).toBe("DIALOG_NOT_FOUND");
    }

    const responseAfter = client1.events.length;
    const answerCommandId = "answer-confirm-1";
    const answer = await client1.request(
      {
        type: "dialog_response",
        requestId: dialogRequest.payload.requestId,
        response: { confirmed: true },
      },
      { commandId: answerCommandId },
    );
    expect(answer.type).toBe("command_ack");
    await client1.waitForType(
      "dialog_resolved",
      (event) =>
        event.payload.requestId === dialogRequest.payload.requestId &&
        event.payload.resolution === "answered",
      { after: responseAfter },
    );
    await client1.waitForType(
      "message_completed",
      (event) =>
        event.payload.role === "assistant" &&
        event.payload.text.includes("Confirmed: proceeding."),
      { after: responseAfter },
    );
    await client1.waitForType("agent_settled", (event) => event.payload.aborted === false, {
      after: responseAfter,
    });
    await client1.waitForType("run_state", (event) => event.payload.status === "ready", {
      after: responseAfter,
    });

    // Duplicate commandId is idempotent for the same command.
    const duplicateAfter = client1.events.length;
    const duplicateCommand: BrowserCommand = {
      protocolVersion: PROTOCOL_VERSION,
      commandId: answerCommandId,
      type: "dialog_response",
      requestId: dialogRequest.payload.requestId,
      response: { confirmed: true },
    };
    client1.sendEnvelope(duplicateCommand);
    const duplicateAck = await client1.waitForType(
      "command_ack",
      (event) =>
        event.payload.commandId === answerCommandId && event.payload.duplicate === true,
      { after: duplicateAfter },
    );
    expect(duplicateAck.payload.commandType).toBe("dialog_response");

    // A late response with a fresh commandId is rejected safely.
    const late = await client1.request({
      type: "dialog_response",
      requestId: dialogRequest.payload.requestId,
      response: { confirmed: true },
    });
    expect(late.type).toBe("command_error");
    if (late.type === "command_error") {
      expect(late.payload.code).toBe("DIALOG_ALREADY_RESOLVED");
    }

    // Prompt deduplication by commandId.
    const promptCommandId = "dedupe-prompt-1";
    const dedupeAfter = client1.events.length;
    const firstPrompt = await client1.request(
      { type: "prompt", message: "dedupe prompt" },
      { commandId: promptCommandId },
    );
    expect(firstPrompt.type).toBe("command_ack");
    client1.sendEnvelope({
      protocolVersion: PROTOCOL_VERSION,
      commandId: promptCommandId,
      type: "prompt",
      message: "dedupe prompt",
    });
    await client1.waitForType(
      "command_ack",
      (event) => event.payload.commandId === promptCommandId && event.payload.duplicate === true,
      { after: dedupeAfter },
    );
    await client1.waitForType("agent_settled", (event) => event.payload.aborted === false, {
      after: dedupeAfter,
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const dedupeUserMessages = client1.events.filter(
      (event) =>
        event.type === "message_completed" &&
        event.payload.role === "user" &&
        event.payload.text === "dedupe prompt",
    );
    expect(dedupeUserMessages).toHaveLength(1);

    const conflict = await client1.request({ type: "ping" }, { commandId: promptCommandId });
    expect(conflict.type).toBe("command_error");
    if (conflict.type === "command_error") {
      expect(conflict.payload.code).toBe("DUPLICATE_COMMAND_ID");
    }

    // Exercise the other dialog shapes end to end through the bridge.
    const dialogScenarios = [
      {
        message: "dialog:select now",
        method: "select",
        response: { value: "Beta" } as DialogResponse,
        description: "value=Beta",
        extra: (request: Extract<BridgeEvent, { type: "extension_ui_request" }>) => {
          expect(request.payload.options).toEqual(["Alpha", "Beta", "Gamma"]);
        },
      },
      {
        message: "dialog:input now",
        method: "input",
        response: { value: "typed" } as DialogResponse,
        description: "value=typed",
        extra: (request: Extract<BridgeEvent, { type: "extension_ui_request" }>) => {
          expect(request.payload.placeholder).toBe("type something");
        },
      },
      {
        message: "dialog:editor now",
        method: "editor",
        response: { value: "edited\ncontent" } as DialogResponse,
        description: "value=edited",
        extra: (request: Extract<BridgeEvent, { type: "extension_ui_request" }>) => {
          expect(request.payload.prefill).toBe("line one\nline two");
        },
      },
    ] as const;

    for (const scenario of dialogScenarios) {
      const after = client1.events.length;
      const ack = await client1.request({ type: "prompt", message: scenario.message });
      expect(ack.type).toBe("command_ack");
      const request = await client1.waitForType(
        "extension_ui_request",
        (event) => event.payload.method === scenario.method,
        { after },
      );
      scenario.extra(request);
      const answered = await client1.request({
        type: "dialog_response",
        requestId: request.payload.requestId,
        response: scenario.response,
      });
      expect(answered.type).toBe("command_ack");
      await client1.waitForType(
        "message_completed",
        (event) =>
          event.payload.role === "assistant" && event.payload.text.includes(scenario.description),
        { after },
      );
      await client1.waitForType("agent_settled", (event) => event.payload.aborted === false, {
        after,
      });
    }

    // Replay from a mid-log cursor must have no gaps or duplicates.
    const latestBeforeReplay = await client1.request({ type: "ping" });
    let latestSequence = 0;
    if (latestBeforeReplay.type === "command_ack") {
      latestSequence = (latestBeforeReplay.payload.data as { latestSequence: number }).latestSequence;
    }
    const cursor = Math.max(1, Math.floor(latestSequence / 2));
    const replayClient = await ctx.connect();
    const resumeEvent = await replayClient.request({ type: "resume", afterSequence: cursor });
    expect(resumeEvent.type).toBe("command_ack");
    const sequences = loggedSequences(replayClient);
    const firstIndex = sequences.indexOf(cursor + 1);
    expect(firstIndex).toBeGreaterThanOrEqual(0);
    const contiguous = sequences.slice(firstIndex);
    for (let i = 1; i < contiguous.length; i += 1) {
      expect(contiguous[i]).toBe((contiguous[i - 1] ?? 0) + 1);
    }
    expect(new Set(contiguous).size).toBe(contiguous.length);

    const pid = loggedPid(ctx.argvLog);
    expect(pidExists(pid)).toBe(true);
    const shutdownAfter = client1.events.length;
    const shutdownAck = await client1.request({ type: "shutdown" });
    expect(shutdownAck.type).toBe("command_ack");
    await client1.waitForType("run_state", (event) => event.payload.status === "stopped", {
      after: shutdownAfter,
    });
    await client1.waitClosed();
    await ctx.server.closed;
    await waitForCondition(() => !pidExists(pid), 2_000, "Pi process cleanup");
    expect(pidExists(pid)).toBe(false);
    expect(client1.invalidEvents).toEqual([]);
    expect(client2.invalidEvents).toEqual([]);
  });

  it("validates browser messages, keeps sockets open on errors, and handles steer/follow-up/abort/disconnect", async () => {
    const ctx = await setup();
    const client = await ctx.connect();
    await readyStarted(ctx, client);

    const errorAfter = client.events.length;
    client.sendRaw("{broken json");
    const invalidJson = await client.waitForType(
      "command_error",
      (event) => event.payload.code === "INVALID_JSON",
      { after: errorAfter },
    );
    expect(invalidJson.payload.commandId).toBeUndefined();

    client.sendRaw(JSON.stringify({ protocolVersion: 1, commandId: "bad-1", type: "exec" }));
    const unknown = await client.waitForType(
      "command_error",
      (event) => event.payload.commandId === "bad-1",
      { after: errorAfter },
    );
    expect(unknown.type === "command_error" && unknown.payload.code).toBe("UNKNOWN_COMMAND");

    client.sendRaw(
      JSON.stringify({ protocolVersion: 99, commandId: "bad-2", type: "ping" }),
    );
    const versionError = await client.waitForType(
      "command_error",
      (event) => event.payload.commandId === "bad-2",
      { after: errorAfter },
    );
    expect(versionError.type === "command_error" && versionError.payload.code).toBe(
      "UNSUPPORTED_PROTOCOL_VERSION",
    );

    const oversizedPayload = JSON.stringify({
      protocolVersion: PROTOCOL_VERSION,
      commandId: "oversized-1",
      type: "prompt",
      message: "x".repeat(LIMITS.maxCommandBytes),
    });
    client.sendRaw(oversizedPayload);
    const oversized = await client.waitForType(
      "command_error",
      (event) => event.payload.code === "OVERSIZED_MESSAGE",
      { after: errorAfter },
    );
    expect(oversized.type).toBe("command_error");

    // Socket stayed open and functional after all rejected inputs.
    const stillAlive = await client.request({ type: "ping", nonce: "alive" });
    expect(stillAlive.type).toBe("command_ack");

    const longAfter = client.events.length;
    const longAck = await client.request({ type: "prompt", message: "long running task" });
    expect(longAck.type).toBe("command_ack");
    await client.waitForType("agent_start", () => true, { after: longAfter });
    await client.waitForType("assistant_delta", () => true, { after: longAfter });

    const ambiguous = await client.request({ type: "prompt", message: "which queue?" });
    expect(ambiguous.type).toBe("command_error");
    if (ambiguous.type === "command_error") {
      expect(ambiguous.payload.code).toBe("STREAMING_MODE_REQUIRED");
    }

    const steerAfter = client.events.length;
    const steer = await client.request({ type: "steer", message: "change plan" });
    expect(steer.type).toBe("command_ack");
    const queueSteer = await client.waitForType(
      "queue_update",
      (event) => event.payload.steering.includes("change plan"),
      { after: steerAfter },
    );
    expect(queueSteer.payload.followUp).toEqual([]);

    const followAfter = client.events.length;
    const follow = await client.request({ type: "follow_up", message: "after finish" });
    expect(follow.type).toBe("command_ack");
    const queueFollow = await client.waitForType(
      "queue_update",
      (event) => event.payload.followUp.includes("after finish"),
      { after: followAfter },
    );
    expect(queueFollow.sequence).toBeGreaterThan(queueSteer.sequence);
    expect(queueFollow.payload.steering).toEqual(["change plan"]);

    const pid = loggedPid(ctx.argvLog);
    expect(pidExists(pid)).toBe(true);
    const cursorBeforeDisconnect = Math.max(...loggedSequences(client));
    await client.close();
    await new Promise((resolve) => setTimeout(resolve, 140));
    // Browser disconnect must not stop Pi or the bridge.
    expect(pidExists(pid)).toBe(true);

    const client2 = await ctx.connect();
    // Deliberately let live broadcasts accumulate before resume so the server
    // has to buffer/dedupe them against the replay window.
    await new Promise((resolve) => setTimeout(resolve, 120));
    const resumeAck = await client2.request({
      type: "resume",
      afterSequence: cursorBeforeDisconnect,
    });
    expect(resumeAck.type).toBe("command_ack");
    expect(
      client2.events.some(
        (event) => event.sequence > cursorBeforeDisconnect && event.type === "assistant_delta",
      ),
    ).toBe(true);
    const reconnectSequences = loggedSequences(client2);
    expect(new Set(reconnectSequences).size).toBe(reconnectSequences.length);
    expect(reconnectSequences[0]).toBe(cursorBeforeDisconnect + 1);
    for (let i = 1; i < reconnectSequences.length; i += 1) {
      expect(reconnectSequences[i]).toBe((reconnectSequences[i - 1] ?? 0) + 1);
    }

    const abortAfter = client2.events.length;
    const abort = await client2.request({ type: "abort", clearQueue: true });
    expect(abort.type).toBe("command_ack");
    if (abort.type === "command_ack") {
      expect((abort.payload.data as { cleared: unknown }).cleared).toMatchObject({
        steering: ["change plan"],
        followUp: ["after finish"],
      });
    }
    const queueEmpty = await client2.waitForType(
      "queue_update",
      (event) => event.payload.steering.length === 0 && event.payload.followUp.length === 0,
      { after: abortAfter },
    );
    const settled = await client2.waitForType(
      "agent_settled",
      (event) => event.payload.aborted === true,
      { after: abortAfter },
    );
    expect(queueEmpty.sequence).toBeLessThan(settled.sequence);
    await client2.waitForType("run_state", (event) => event.payload.status === "ready", {
      after: abortAfter,
    });
    expect(pidExists(pid)).toBe(true);

    // Bridge remains usable after abort.
    const nextAfter = client2.events.length;
    const next = await client2.request({ type: "prompt", message: "simple after abort" });
    expect(next.type).toBe("command_ack");
    await client2.waitForType("agent_settled", (event) => event.payload.aborted === false, {
      after: nextAfter,
    });

    // Dialog timeout expiry and late response handling.
    const timeoutAfter = client2.events.length;
    await client2.request({ type: "prompt", message: "dialog:timeout" });
    const timedRequest = await client2.waitForType(
      "extension_ui_request",
      (event) => event.payload.method === "confirm",
      { after: timeoutAfter },
    );
    const expired = await client2.waitForType(
      "dialog_resolved",
      (event) => event.payload.requestId === timedRequest.payload.requestId,
      { after: timeoutAfter, timeoutMs: 2_000 },
    );
    expect(expired.payload.resolution).toBe("expired");
    const lateResponse = await client2.request({
      type: "dialog_response",
      requestId: timedRequest.payload.requestId,
      response: { confirmed: true },
    });
    expect(lateResponse.type).toBe("command_error");
    if (lateResponse.type === "command_error") {
      expect(lateResponse.payload.code).toBe("DIALOG_ALREADY_RESOLVED");
    }
  });

  it("does not deadlock dialog responses behind a prompt whose response waits on the dialog", async () => {
    const ctx = await setup();
    const client = await ctx.connect();
    await readyStarted(ctx, client);

    const after = client.events.length;
    const blockingCommandId = "blocking-extension-prompt";
    client.send({ type: "prompt", message: "dialog:blocking" }, blockingCommandId);
    const dialogRequest = await client.waitForType(
      "extension_ui_request",
      (event) => event.payload.method === "confirm",
      { after },
    );
    expect(dialogRequest.payload.title).toBe("Blocking extension confirm?");

    // The prompt acknowledgement is still pending, yet dialog_response must run.
    expect(
      client.events
        .slice(after)
        .some(
          (event) =>
            event.type === "command_ack" && event.payload.commandId === blockingCommandId,
        ),
    ).toBe(false);

    const answer = await client.request(
      {
        type: "dialog_response",
        requestId: dialogRequest.payload.requestId,
        response: { confirmed: true },
      },
      { timeoutMs: 2_000 },
    );
    expect(answer.type).toBe("command_ack");

    await client.waitForType(
      "command_ack",
      (event) =>
        event.payload.commandId === blockingCommandId &&
        event.payload.data !== undefined &&
        (event.payload.data as { disposition?: string }).disposition === "handled",
      { after },
    );
    await client.waitForType(
      "extension_ui_request",
      (event) =>
        event.payload.method === "notify" &&
        event.payload.message === "blocking dialog resolved: true",
    );

    // Read-only ping is not blocked either.
    const ping = await client.request({ type: "ping", nonce: "still-responsive" });
    expect(ping.type).toBe("command_ack");
  });

  it("surfaces retries, compaction, provider errors, malformed records, and unexpected exit through the bridge", async () => {
    const ctx = await setup();
    const client = await ctx.connect();
    await readyStarted(ctx, client);

    // Provider failure is reported in the completed message and still settles.
    const providerAfter = client.events.length;
    await client.request({ type: "prompt", message: "provider-error please" });
    const failedMessage = await client.waitForType(
      "message_completed",
      (event) =>
        event.payload.role === "assistant" && event.payload.stopReason === "error",
      { after: providerAfter },
    );
    expect(failedMessage.payload.errorMessage).toBe("Provider exploded");
    await client.waitForType("agent_settled", (event) => event.payload.aborted === false, {
      after: providerAfter,
    });

    // Retry stays streaming across agent_end and emits retry events.
    const retryAfter = client.events.length;
    await client.request({ type: "prompt", message: "retry scenario" });
    await client.waitForType("retry", (event) => event.payload.phase === "start", {
      after: retryAfter,
    });
    await client.waitForType("retry", (event) => event.payload.phase === "end", {
      after: retryAfter,
    });
    const retrySettled = await client.waitForType(
      "agent_settled",
      (event) => event.payload.aborted === false,
      { after: retryAfter },
    );
    expect(retrySettled.type).toBe("agent_settled");
    expect(
      client.events.filter(
        (event) =>
          event.sequence > 0 &&
          event.type === "agent_end" &&
          event.payload.willRetry === true,
      ).length,
    ).toBeGreaterThan(0);

    // Compaction and malformed protocol records become structured events/diagnostics.
    const lifecycleAfter = client.events.length;
    await client.request({ type: "prompt", message: "lifecycle malformed" });
    await client.waitForType(
      "compaction",
      (event) => event.payload.phase === "end" && event.payload.reason === "manual",
      { after: lifecycleAfter },
    );
    await client.waitForType(
      "diagnostic",
      (event) => event.payload.source === "protocol" && event.payload.message.includes("parse error"),
      { after: lifecycleAfter },
    );
    await client.waitForType("agent_settled", (event) => event.payload.aborted === false, {
      after: lifecycleAfter,
    });

    // Unexpected child exit rejects the pending command and marks the run failed.
    const crashAfter = client.events.length;
    const crashResult = await client.request({ type: "prompt", message: "crash now" });
    expect(crashResult.type).toBe("command_error");
    if (crashResult.type === "command_error") {
      expect(crashResult.payload.code).toBe("PI_UNAVAILABLE");
    }
    const exitEvent = await client.waitForType(
      "process_exit",
      (event) => event.payload.expected === false,
      { after: crashAfter },
    );
    expect(exitEvent.payload.code).toBe(7);
    const failedState = await client.waitForType(
      "run_state",
      (event) => event.payload.status === "failed",
      { after: crashAfter },
    );
    expect(failedState.payload.status).toBe("failed");
    await client.waitForType("diagnostic", (event) => event.payload.source === "stderr", {
      after: crashAfter,
    });
    const failedPrompt = await client.request({ type: "prompt", message: "after crash" });
    expect(failedPrompt.type).toBe("command_error");
    if (failedPrompt.type === "command_error") {
      expect(failedPrompt.payload.code).toBe("PI_UNAVAILABLE");
    }
    const stillAlive = await client.request({ type: "ping", nonce: "after-crash" });
    expect(stillAlive.type).toBe("command_ack");
  });

  it("bounds replay history, emits replay_gap, and drains large output without a subscriber", async () => {
    const ctx = await setup({
      config: { replayBufferEvents: 60, replayBufferBytes: 20_000 },
    });
    const client = await ctx.connect();
    await readyStarted(ctx, client);

    const promptAfter = client.events.length;
    const ack = await client.request({ type: "prompt", message: "large output please" });
    expect(ack.type).toBe("command_ack");
    await client.waitForType("agent_start", () => true, { after: promptAfter });
    // Disconnect while the fake Pi floods stdout. Server must keep draining stdout.
    await client.close();

    const drainStart = Date.now();
    let drained = false;
    while (Date.now() - drainStart < 3_000) {
      try {
        const response = await fetch(`${ctx.server.url}/healthz`);
        const data = (await response.json()) as { latestSequence: number };
        if (data.latestSequence > 60) {
          drained = true;
          break;
        }
      } catch {
        // keep polling
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(drained).toBe(true);

    // Give the server a moment to process the final settled/run_state events.
    await new Promise((resolve) => setTimeout(resolve, 200));

    const fresh = await ctx.connect();
    const gapPromise = fresh.waitForType("replay_gap", () => true, { timeoutMs: 2_000 });
    await fresh.resume(0);
    const gap = await gapPromise;
    expect(gap.sequence).toBe(0);
    expect(gap.payload.reason).toBe("cursor_before_oldest");
    expect(gap.payload.oldestSequence ?? 0).toBeGreaterThan(1);
    await fresh.waitForType("run_state", (event) => event.payload.status === "ready", {
      after: 0,
    });
    expect(loggedSequences(fresh).length).toBeGreaterThan(0);
    const healthResponse = await fetch(`${ctx.server.url}/healthz`);
    expect(healthResponse.ok).toBe(true);
    const health = (await healthResponse.json()) as { ok: boolean; runId: string };
    expect(health.ok).toBe(true);
    expect(health.runId).toBe(ctx.server.run.runId);
  });
});
