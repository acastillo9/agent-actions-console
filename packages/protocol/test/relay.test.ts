import { describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  RunFinalizedPayloadSchema,
  parseControlToRunnerFrame,
  parseRunnerToControlFrame,
  validateBridgeEvent,
} from "../src/index.js";

const registration = {
  repository: { owner: "acme", name: "target", id: 42 },
  githubRunId: 1000,
  githubRunAttempt: 1,
  ref: "main",
  sha: "a".repeat(40),
  model: "fake-model",
  executionMode: "inline",
};

describe("follow-up gates and binding", () => {
  it("accepts the internal policy from the host but never from a registering runner", () => {
    const supervisionPolicy = "factory_pr_followup_v1";
    expect(parseRunnerToControlFrame({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_register",
      registration: { ...registration, startMode: "automatic", supervisionPolicy },
    }).ok).toBe(false);
    expect(parseControlToRunnerFrame({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_policy",
      policy: { supervisionPolicy, policyVersion: 1, verificationException: null },
    }).ok).toBe(true);
  });
});

describe("relay frame contracts", () => {
  it("accepts only bounded, content-free timer estimates on heartbeats", () => {
    const frame = { protocolVersion: PROTOCOL_VERSION, type: "runner_heartbeat" };
    const timer = { reason: "checkpoint_inactivity", remainingMs: 7_200_000 };
    expect(parseRunnerToControlFrame({ ...frame, timer }).ok).toBe(true);
    for (const patch of [{ remainingMs: -1 }, { remainingMs: 21_600_001 }, { remainingMs: 1.5 },
      { reason: "auto_approve" }, { message: "unexpected" }]) {
      expect(parseRunnerToControlFrame({ ...frame, timer: { ...timer, ...patch } }).ok).toBe(false);
    }
  });

  it("validates runner registration, event, and heartbeat frames", () => {
    const register = parseRunnerToControlFrame({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_register",
      registration: { ...registration, runId: "00000000-0000-4000-8000-000000000000", lastAckedSequence: 2 },
    });
    expect(register.ok).toBe(true);

    const event = validateBridgeEvent({
      protocolVersion: PROTOCOL_VERSION,
      runId: "00000000-0000-4000-8000-000000000000",
      sequence: 1,
      timestamp: "2026-12-20T00:00:00.000Z",
      type: "run_state",
      payload: {
        status: "ready",
        agentActive: false,
        sessionId: null,
        sessionFile: null,
        model: "fake-model",
        cwd: "/tmp/target",
        queue: { steering: [], followUp: [] },
        pendingDialogIds: [],
        lastError: null,
      },
    });
    expect(event.ok).toBe(true);
    if (event.ok) {
      const frame = parseRunnerToControlFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_event",
        event: event.event,
      });
      expect(frame.ok).toBe(true);
    }
    expect(
      parseRunnerToControlFrame({ protocolVersion: PROTOCOL_VERSION, type: "runner_heartbeat" }).ok,
    ).toBe(true);
  });

  it("rejects malformed relay frames, invalid identities, and unknown fields", () => {
    expect(parseRunnerToControlFrame({ type: "runner_register" }).ok).toBe(false);
    expect(
      parseRunnerToControlFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_register",
        registration: { ...registration, ref: "main;rm" },
      }).ok,
    ).toBe(false);
    expect(
      parseRunnerToControlFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_register",
        registration: { ...registration, sha: "not-a-sha" },
      }).ok,
    ).toBe(false);
    expect(
      parseRunnerToControlFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_register",
        registration: { ...registration, executionMode: "shell" },
      }).ok,
    ).toBe(false);
    expect(
      parseRunnerToControlFrame({
        protocolVersion: 99,
        type: "runner_heartbeat",
      }).ok,
    ).toBe(false);
    expect(
      parseRunnerToControlFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_heartbeat",
        extra: true,
      }).ok,
    ).toBe(false);
  });

  it("validates control-plane-to-runner frames", () => {
    const registered = parseControlToRunnerFrame({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_registered",
      runId: "00000000-0000-4000-8000-000000000000",
      lastPersistedSequence: 5,
      heartbeatIntervalMs: 15_000,
    });
    expect(registered.ok).toBe(true);
    if (registered.ok) {
      expect(parseControlToRunnerFrame({ ...registered.frame, runTimer: { checkpointStorage: false } }).ok).toBe(true);
      expect(parseControlToRunnerFrame({ ...registered.frame, runTimer: { checkpointStorage: "false" } }).ok).toBe(false);
    }
    expect(
      parseControlToRunnerFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_event_ack",
        sequence: 3,
      }).ok,
    ).toBe(true);
    expect(
      parseControlToRunnerFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_command",
        command: { protocolVersion: PROTOCOL_VERSION, commandId: "cmd-1", type: "start" },
      }).ok,
    ).toBe(true);
    expect(
      parseControlToRunnerFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_policy",
        policy: {
          supervisionPolicy: "factory_v1",
          policyVersion: 1,
          verificationException: null,
        },
      }).ok,
    ).toBe(true);
    expect(
      parseRunnerToControlFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_register",
        registration: {
          ...registration,
          startMode: "automatic",
          supervisionPolicy: "factory_v1",
        },
      }).ok,
    ).toBe(true);
    expect(
      parseRunnerToControlFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_register",
        registration: { ...registration, startMode: "always" },
      }).ok,
    ).toBe(false);
    expect(
      parseControlToRunnerFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_error",
        code: "RUN_ALREADY_CONNECTED",
        message: "busy",
        fatal: true,
      }).ok,
    ).toBe(true);
    expect(
      parseControlToRunnerFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_event_ack",
        sequence: 0,
      }).ok,
    ).toBe(false);
    expect(
      parseControlToRunnerFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_command",
        command: { protocolVersion: PROTOCOL_VERSION, commandId: "cmd", type: "exec" },
      }).ok,
    ).toBe(false);
  });

  it("returns and validates an optional bounded accepted final outcome on final-event acknowledgments", () => {
    const acceptedOutcome = {
      runId: "00000000-0000-4000-8000-000000000000",
      status: "completed",
      reason: "normal_completion",
      summary: "Accepted summary",
      branch: "feature/demo",
      commit: "a".repeat(40),
      pullRequest: {
        url: "https://github.com/acme/target/pull/7",
        number: 7,
        verified: true,
        source: "verified",
      },
      error: null,
      finishOption: "push_pr",
      publicationReceipt: null,
      messageCount: 3,
      sessionId: "session-1",
    };
    const ack = parseControlToRunnerFrame({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_event_ack",
      sequence: 12,
      acceptedOutcome,
    });
    expect(ack.ok).toBe(true);
    if (ack.ok && ack.frame.type === "runner_event_ack") {
      expect(ack.frame.acceptedOutcome).toMatchObject({
        runId: acceptedOutcome.runId,
        status: "completed",
        reason: "normal_completion",
        finishOption: "push_pr",
      });
    }
    // Ordinary event acknowledgments remain unchanged without the optional field.
    expect(
      parseControlToRunnerFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_event_ack",
        sequence: 2,
      }).ok,
    ).toBe(true);
    // Unknown/extra fields, malformed run/status/URL/reason, and oversized fields are rejected.
    for (const invalid of [
      { ...acceptedOutcome, extra: true },
      { ...acceptedOutcome, runId: "not-a-uuid" },
      { ...acceptedOutcome, status: "unknown" },
      { ...acceptedOutcome, reason: "" },
      { ...acceptedOutcome, reason: "r".repeat(129) },
      { ...acceptedOutcome, summary: "s".repeat(8_001) },
      { ...acceptedOutcome, error: "e".repeat(2_001) },
      { ...acceptedOutcome, branch: "b".repeat(257) },
      { ...acceptedOutcome, commit: "NOTHEX" },
      { ...acceptedOutcome, pullRequest: { url: "javascript:alert(1)" } },
      { ...acceptedOutcome, finishOption: "merge_remote" },
      { ...acceptedOutcome, publicationReceipt: { receiptId: "bad" } },
    ]) {
      expect(
        parseControlToRunnerFrame({
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_event_ack",
          sequence: 12,
          acceptedOutcome: invalid,
        }).ok,
      ).toBe(false);
    }
    expect(
      parseControlToRunnerFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_event_ack",
        sequence: 0,
        acceptedOutcome,
      }).ok,
    ).toBe(false);
  });

  it("bounds finalized payloads and preserves optional finish/publication fields", () => {
    const payload = {
      status: "completed",
      reason: "normal_completion",
      summary: "Done",
      branch: "agent/result",
      commit: "a".repeat(40),
      pullRequest: { url: "https://github.com/acme/target/pull/1", number: 1 },
      artifacts: [
        { name: "run-summary.json", path: "run-summary.json", bytes: 12, sha256: "b".repeat(64) },
      ],
      error: null,
      messageCount: 3,
      sessionId: "s1",
      finishOption: "keep_branch",
      publicationReceipt: null,
    };
    expect(RunFinalizedPayloadSchema.safeParse(payload).success).toBe(true);
    expect(
      RunFinalizedPayloadSchema.safeParse({ ...payload, finishOption: "not_a_finish" }).success,
    ).toBe(false);
    expect(
      validateBridgeEvent({
        protocolVersion: PROTOCOL_VERSION,
        runId: "run-1",
        sequence: 4,
        timestamp: "2026-12-20T00:00:00.000Z",
        type: "run_finalized",
        payload,
      }).ok,
    ).toBe(true);
    expect(
      RunFinalizedPayloadSchema.safeParse({
        ...payload,
        pullRequest: { url: "javascript:alert(1)" },
      }).success,
    ).toBe(false);
    expect(
      RunFinalizedPayloadSchema.safeParse({
        ...payload,
        artifacts: [{ ...payload.artifacts[0], path: "../escape" }],
      }).success,
    ).toBe(false);
    expect(
      RunFinalizedPayloadSchema.safeParse({
        ...payload,
        artifacts: [{ ...payload.artifacts[0], path: "/absolute/path" }],
      }).success,
    ).toBe(false);
    expect(
      RunFinalizedPayloadSchema.safeParse({
        ...payload,
        artifacts: [{ ...payload.artifacts[0], sha256: "short" }],
      }).success,
    ).toBe(false);
  });
});
