import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION, type BridgeEvent } from "@agent-actions-console/protocol";
import {
  ArtifactLimitError,
  ArtifactPathError,
  collectArtifactManifest,
  manifestArtifactFiles,
  resolveSafeArtifactPath,
  writeRunArtifacts,
} from "../../src/artifacts.js";
import type { FinalSnapshot } from "../../src/run.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aac-artifacts-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function event(sequence: number, text: string): BridgeEvent {
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId: "run-1",
    sequence,
    timestamp: new Date(1_700_000_000_000 + sequence * 1000).toISOString(),
    type: "message_completed",
    payload: { messageId: `m-${sequence}`, role: "assistant", text },
  };
}

function snapshot(): FinalSnapshot {
  return {
    state: {
      status: "stopped",
      agentActive: false,
      sessionId: "session-1",
      sessionFile: "/tmp/session.jsonl",
      model: "fake",
      cwd: "/tmp/repo",
      queue: { steering: [], followUp: [] },
      pendingDialogIds: [],
      lastError: null,
    },
    sessionId: "session-1",
    messageCount: 1,
    lastAssistant: {
      text: "Finished the safe edit",
      stopReason: "stop",
      errorMessage: null,
    },
    messages: [
      {
        role: "assistant",
        text: "Finished the safe edit",
        stopReason: "stop",
        errorMessage: null,
      },
    ],
  };
}

describe("bounded artifact manifest and redaction", () => {
  it("accepts safe relative paths and rejects traversal, absolute paths, and symlinks", () => {
    const root = tempDir();
    const outside = tempDir();
    mkdirSync(join(root, "nested"));
    writeFileSync(join(root, "nested", "file.txt"), "ok");
    expect(resolveSafeArtifactPath(root, "nested/file.txt")).toBe(join(root, "nested", "file.txt"));
    expect(resolveSafeArtifactPath(root, "new/file.txt")).toBe(join(root, "new", "file.txt"));
    for (const bad of [
      "../escape.txt",
      "nested/../../escape.txt",
      "/etc/passwd",
      "nested\\file.txt",
      "a//b.txt",
      "./file.txt",
      "",
      "a\0b",
    ]) {
      expect(() => resolveSafeArtifactPath(root, bad)).toThrow(ArtifactPathError);
    }
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(outside, join(root, "escape-link"));
    expect(() => resolveSafeArtifactPath(root, "escape-link/secret.txt")).toThrow(ArtifactPathError);
    symlinkSync(join(outside, "secret.txt"), join(root, "file-link.txt"));
    expect(() => resolveSafeArtifactPath(root, "file-link.txt")).toThrow(ArtifactPathError);
  });

  it("bounds file count, per-file size, and total size while hashing files", () => {
    const root = tempDir();
    writeFileSync(join(root, "a.txt"), "a".repeat(20));
    writeFileSync(join(root, "b.txt"), "b".repeat(30));
    const manifest = manifestArtifactFiles(root, ["a.txt", "b.txt"]);
    expect(manifest).toHaveLength(2);
    expect(manifest[0]).toMatchObject({ name: "a.txt", path: "a.txt", bytes: 20 });
    expect(manifest[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(collectArtifactManifest(root).map((ref) => ref.path)).toEqual(["a.txt", "b.txt"]);
    expect(() =>
      manifestArtifactFiles(root, ["a.txt"], { maxFiles: 1, maxFileBytes: 10, maxTotalBytes: 100 }),
    ).toThrow(ArtifactLimitError);
    expect(() =>
      manifestArtifactFiles(root, ["a.txt", "b.txt"], { maxFiles: 1, maxFileBytes: 100, maxTotalBytes: 100 }),
    ).toThrow(ArtifactLimitError);
    expect(() =>
      manifestArtifactFiles(root, ["a.txt", "b.txt"], { maxFiles: 5, maxFileBytes: 100, maxTotalBytes: 40 }),
    ).toThrow(ArtifactLimitError);
  });

  it("writes bounded, redacted summary/event artifacts and valid manifest references", () => {
    const root = join(tempDir(), "artifacts");
    const secret = "super-secret-token-value-123";
    const env = { MY_API_TOKEN: secret };
    const events = [
      event(1, `assistant saw ${secret}`),
      event(2, `second ${secret}`),
      event(3, "third"),
    ];
    const result = writeRunArtifacts({
      artifactDir: root,
      runId: "run-1",
      outcome: {
        status: "completed",
        reason: "normal_completion",
        summary: `Done with ${secret}`,
        branch: null,
        pullRequest: null,
        artifacts: [],
        error: null,
      },
      snapshot: snapshot(),
      events,
      env,
      maxEventLines: 2,
      maxEventsBytes: 10_000,
    });
    expect(result.artifacts.map((ref) => ref.path)).toEqual(["events.jsonl", "run-summary.json"]);
    const summaryText = readFileSync(result.summaryPath, "utf8");
    const eventsText = readFileSync(result.eventsPath, "utf8");
    expect(summaryText).not.toContain(secret);
    expect(eventsText).not.toContain(secret);
    expect(summaryText).toContain("[REDACTED]");
    expect(eventsText).toContain("[REDACTED]");
    const summary = JSON.parse(summaryText) as Record<string, unknown>;
    expect(summary).toMatchObject({
      runId: "run-1",
      status: "completed",
      reason: "normal_completion",
      messageCount: 1,
    });
    // Only the last two event lines are kept.
    expect(eventsText.trim().split("\n")).toHaveLength(2);
    expect(eventsText).not.toContain("assistant saw");

    const tiny = writeRunArtifacts({
      artifactDir: join(tempDir(), "tiny"),
      runId: "run-2",
      outcome: {
        status: "failed",
        reason: "test",
        summary: "x".repeat(20_000),
        branch: null,
        pullRequest: null,
        artifacts: [],
        error: "e".repeat(5_000),
      },
      snapshot: null,
      events: Array.from({ length: 50 }, (_, index) => event(index + 1, "y".repeat(1_000))),
      env: {},
      maxEventLines: 50,
      maxEventsBytes: 2_000,
    });
    expect(readFileSync(tiny.eventsPath, "utf8").length).toBeLessThanOrEqual(2_100);
    const tinySummary = JSON.parse(readFileSync(tiny.summaryPath, "utf8")) as {
      summary: string;
      error: string;
    };
    expect(tinySummary.summary.length).toBeLessThanOrEqual(8_000);
    expect(tinySummary.error.length).toBeLessThanOrEqual(2_000);
  });

  it("records accepted and attempted outcome metadata in the summary with redaction", () => {
    const root = join(tempDir(), "accepted-artifacts");
    const secret = "accepted-secret-token-value-987";
    const env = { MY_API_TOKEN: secret };
    const runId = "run-accepted";
    const attempted = {
      runId,
      status: "failed" as const,
      reason: "workflow_incomplete",
      summary: `attempted ${secret}`,
      branch: null,
      commit: null,
      pullRequest: null,
      error: `attempted error ${secret}`,
      finishOption: "keep_branch" as const,
      publicationReceipt: null,
    };
    const accepted = {
      runId,
      status: "completed" as const,
      reason: "normal_completion",
      summary: `accepted ${secret}`,
      branch: "feature/demo",
      commit: "a".repeat(40),
      pullRequest: null,
      error: null,
      finishOption: "keep_branch" as const,
      publicationReceipt: null,
    };
    const result = writeRunArtifacts({
      artifactDir: root,
      runId,
      outcome: {
        status: accepted.status,
        reason: accepted.reason,
        summary: accepted.summary,
        branch: accepted.branch,
        commit: accepted.commit,
        pullRequest: accepted.pullRequest,
        artifacts: [],
        error: accepted.error,
        finishOption: accepted.finishOption,
        publicationReceipt: accepted.publicationReceipt,
      },
      snapshot: snapshot(),
      events: [{ ...event(1, `event ${secret}`), runId }],
      env,
      attemptedOutcome: attempted,
      acceptedOutcome: accepted,
    });
    const summaryText = readFileSync(result.summaryPath, "utf8");
    expect(summaryText).not.toContain(secret);
    expect(summaryText).toContain("[REDACTED]");
    const summary = JSON.parse(summaryText) as Record<string, unknown>;
    expect(summary).toMatchObject({
      status: "completed",
      reason: "normal_completion",
      finishOption: "keep_branch",
      branch: "feature/demo",
      commit: "a".repeat(40),
      publicationReceipt: null,
      attemptedOutcome: {
        runId,
        status: "failed",
        reason: "workflow_incomplete",
        finishOption: "keep_branch",
      },
      acceptedOutcome: {
        runId,
        status: "completed",
        reason: "normal_completion",
        finishOption: "keep_branch",
      },
    });
    const attemptSummary = (summary.attemptedOutcome as { summary: string }).summary;
    expect(attemptSummary).toContain("[REDACTED]");
    const acceptedSummary = (summary.acceptedOutcome as { summary: string }).summary;
    expect(acceptedSummary).toContain("[REDACTED]");
  });
});
