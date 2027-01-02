import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PROTOCOL_VERSION,
  type BridgeEvent,
  type BridgeEventFor,
  type CheckpointSummary,
  type CheckpointVersions,
} from "@agent-actions-console/protocol";
import {
  BRIDGE_VERSION,
  LifecycleController,
  LocalRun,
  createBridgeConfig,
  type CheckpointContext,
} from "../../src/index.js";

const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const fakePi = join(ROOT, "tests/fixtures/fake-pi.ts");
const cleanups: Array<() => Promise<void> | void> = [];
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aac-checkpoint-runtime-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { env: gitEnv, encoding: "utf8" }).trim();
}

function createRepo(root: string, name: string = "repo"): { repoDir: string; baseSha: string } {
  const repoDir = join(root, name);
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "--quiet", "--initial-branch=main"]);
  git(repoDir, ["remote", "add", "origin", "https://github.com/acme/target.git"]);
  writeFileSync(join(repoDir, "README.md"), "base\n");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "--quiet", "-m", "base"]);
  return { repoDir, baseSha: git(repoDir, ["rev-parse", "HEAD"]) };
}

function freshWorkspace(sourceRepo: string, baseSha: string, root: string): string {
  const target = join(root, "resume-workspace");
  execFileSync("git", ["clone", "--quiet", sourceRepo, target], { env: gitEnv });
  git(target, ["remote", "set-url", "origin", "https://github.com/acme/target.git"]);
  git(target, ["checkout", "--quiet", "--detach", baseSha]);
  try {
    git(target, ["branch", "-D", "main"]);
  } catch {
    // Branch may already be absent.
  }
  return target;
}

function versions(): CheckpointVersions {
  return {
    bridge: BRIDGE_VERSION,
    pi: "1.10.0",
    superpowers: "abc1234",
    companion: "0.1.0",
  };
}

function bridgeConfig(root: string, cwd: string, sessionName = "sessions") {
  return createBridgeConfig(
    {
      cwd,
      piBin: fakePi,
      sessionDir: join(root, sessionName),
      port: 0,
      shutdownGraceMs: 80,
      shutdownTermMs: 150,
      shutdownKillMs: 150,
      requestTimeoutMs: 10_000,
      startupTimeoutMs: 10_000,
      checkpointSettleTimeoutMs: 500,
    },
    ROOT,
  );
}

function checkpointContext(baseSha: string, extra: Partial<CheckpointContext> = {}): CheckpointContext {
  return {
    repository: { owner: "acme", name: "target", id: 42 },
    baseSha,
    lineage: [],
    versions: versions(),
    model: "fake-model",
    ...extra,
  };
}

async function waitForEvent(
  run: LocalRun,
  predicate: (event: BridgeEvent) => boolean,
  timeoutMs = 45_000,
): Promise<BridgeEvent> {
  const existing = run.eventsSnapshot().find(predicate);
  if (existing) return existing;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error("Timed out waiting for run event"));
    }, timeoutMs);
    const unsubscribe = run.subscribe((event) => {
      if (!predicate(event)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(event);
    });
  });
}

function commandEnvelope(commandId: string, type: "checkpoint", reason?: string): string {
  return JSON.stringify({
    protocolVersion: PROTOCOL_VERSION,
    commandId,
    type,
    ...(reason !== undefined ? { reason } : {}),
  });
}

interface LifecycleHarness {
  run: LocalRun;
  lifecycle: LifecycleController;
  finalized: Array<BridgeEventFor<"run_finalized">>;
  waitForFinalized: (timeoutMs?: number) => Promise<BridgeEventFor<"run_finalized">>;
}

function createLifecycleHarness(
  root: string,
  cwd: string,
  options: {
    deadlineMs?: number;
    awaitingHumanTimeoutMs?: number;
    inactivityTimeoutMs?: number;
    uploader?: (summary: CheckpointSummary, artifacts: Array<{ name: string; data: Buffer }>) => Promise<void>;
    resume?: ConstructorParameters<typeof LocalRun>[0]["resume"];
    downloader?: ConstructorParameters<typeof LocalRun>[0]["checkpointDownloader"];
    baseSha?: string;
    sessionName?: string;
  } = {},
): LifecycleHarness {
  const lifecycleRef: { current: LifecycleController | null } = { current: null };
  const finalized: Array<BridgeEventFor<"run_finalized">> = [];
  const waiters: Array<(event: BridgeEventFor<"run_finalized">) => void> = [];
  const run = new LocalRun({
    config: bridgeConfig(root, cwd, options.sessionName),
    env: {},
    checkpointContext: checkpointContext(options.baseSha ?? "a".repeat(40)),
    ...(options.uploader !== undefined ? { checkpointUploader: options.uploader } : {}),
    ...(options.downloader !== undefined ? { checkpointDownloader: options.downloader } : {}),
    ...(options.resume !== undefined ? { resume: options.resume } : {}),
    beforeShutdown: async (active) => {
      await lifecycleRef.current?.prepareNormalShutdown(active);
    },
  });
  const lifecycle = new LifecycleController({
    run,
    artifactDir: join(root, "artifacts"),
    inactivityTimeoutMs: options.inactivityTimeoutMs ?? 0,
    ...(options.awaitingHumanTimeoutMs !== undefined
      ? { awaitingHumanTimeoutMs: options.awaitingHumanTimeoutMs }
      : {}),
    deadlineMs: options.deadlineMs ?? 0,
    settleTimeoutMs: 500,
    env: {},
    onFinalized: (event) => {
      finalized.push(event);
      for (const waiter of waiters.splice(0)) waiter(event);
    },
  });
  lifecycleRef.current = lifecycle;
  lifecycle.start();
  cleanups.push(async () => {
    lifecycle.dispose();
    await run.shutdownDirect().catch(() => undefined);
  });
  const waitForFinalized = (timeoutMs = 45_000): Promise<BridgeEventFor<"run_finalized">> => {
    const existing = finalized[0];
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for finalized event")), timeoutMs);
      waiters.push((event) => {
        clearTimeout(timer);
        resolve(event);
      });
    });
  };
  return { run, lifecycle, finalized, waitForFinalized };
}

describe("LocalRun safe-boundary checkpoint behavior", () => {
  it("checkpoint command succeeds only at idle agent_settled boundary and emits events in order", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    const uploaded: Array<{ summary: CheckpointSummary; artifacts: number }> = [];
    const callbacks: CheckpointSummary[] = [];
    const run = new LocalRun({
      config: bridgeConfig(root, repoDir),
      env: {},
      checkpointContext: checkpointContext(baseSha),
      checkpointUploader: async (summary, artifacts) => {
        uploaded.push({ summary, artifacts: artifacts.length });
      },
      onCheckpointRequested: (summary) => callbacks.push(summary),
    });
    cleanups.push(async () => { await run.shutdownDirect().catch(() => undefined); });
    await run.start();
    await run.prompt("hello normal");
    await waitForEvent(run, (event) => event.type === "agent_settled");
    await run.handleClientMessage(commandEnvelope("cmd-cp-1", "checkpoint", "operator_requested"));
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.summary.reason).toBe("operator_requested");
    expect(uploaded[0]?.summary.baseSha).toBe(baseSha);
    expect(callbacks).toHaveLength(1);
    const events = run.eventsSnapshot();
    const createdIndex = events.findIndex((event) => event.type === "checkpoint_created");
    const ackIndex = events.findIndex(
      (event) => event.type === "command_ack" && event.payload.commandId === "cmd-cp-1",
    );
    expect(createdIndex).toBeGreaterThan(0);
    expect(ackIndex).toBeGreaterThan(createdIndex);
    expect(run.getStateSnapshot().status).toBe("stopping");
    expect(events.some((event) => event.type === "run_finalized")).toBe(false);
  }, 120_000);

  it("refuses checkpoint while a tool/subagent, blocking dialog, or unsettled agent is active", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    const cases: Array<{
      message: string;
      waitFor: (event: BridgeEvent) => boolean;
      reason: string;
    }> = [
      {
        message: "open-tool please",
        waitFor: (event) => event.type === "tool_start",
        reason: "active_tools",
      },
      {
        message: "dialog:confirm",
        waitFor: (event) => event.type === "extension_ui_request",
        reason: "pending_dialogs",
      },
      {
        message: "stubborn-abort please",
        waitFor: (event) => event.type === "assistant_delta",
        reason: "settle_timeout",
      },
    ];
    for (const [index, entry] of cases.entries()) {
      let uploadCalled = false;
      const run = new LocalRun({
        config: bridgeConfig(root, repoDir),
        env: {},
        checkpointContext: checkpointContext(baseSha),
        checkpointUploader: async () => {
          uploadCalled = true;
        },
      });
      cleanups.push(async () => { await run.shutdownDirect().catch(() => undefined); });
      await run.start();
      await run.prompt(entry.message);
      await waitForEvent(run, entry.waitFor);
      await run.handleClientMessage(commandEnvelope(`cmd-unsafe-${index}`, "checkpoint", "unsafe"));
      const errorEvent = run
        .eventsSnapshot()
        .find(
          (event) =>
            event.type === "command_error" &&
            event.payload.commandId === `cmd-unsafe-${index}`,
        );
      expect(errorEvent?.type).toBe("command_error");
      if (errorEvent?.type === "command_error") {
        expect(errorEvent.payload.code).toBe("CHECKPOINT_UNSAFE_BOUNDARY");
        const details = errorEvent.payload.details as { reasons?: string[] };
        expect(details.reasons).toContain(entry.reason);
      }
      expect(uploadCalled).toBe(false);
      expect(run.eventsSnapshot().some((event) => event.type === "checkpoint_created")).toBe(false);
    }
  }, 120_000);

  it("refuses checkpoint when not started or storage is not configured", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    const run = new LocalRun({
      config: bridgeConfig(root, repoDir),
      env: {},
      checkpointContext: checkpointContext(baseSha),
    });
    cleanups.push(async () => { await run.shutdownDirect().catch(() => undefined); });
    await run.handleClientMessage(commandEnvelope("cmd-no-start", "checkpoint", "no_start"));
    expect(
      run
        .eventsSnapshot()
        .find(
          (event) =>
            event.type === "command_error" && event.payload.commandId === "cmd-no-start",
        ),
    ).toMatchObject({ type: "command_error", payload: { code: "CHECKPOINT_FAILED" } });

    await run.start();
    await run.handleClientMessage(commandEnvelope("cmd-no-store", "checkpoint", "no_store"));
    expect(
      run
        .eventsSnapshot()
        .find(
          (event) =>
            event.type === "command_error" && event.payload.commandId === "cmd-no-store",
        ),
    ).toMatchObject({ type: "command_error", payload: { code: "CHECKPOINT_FAILED" } });
  }, 120_000);
});

describe("deadline, awaiting-human timeout, and resume safety", () => {
  it("pauses a settled idle run exactly once and restores the committed branch without a bulk history RPC", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    const workspace = freshWorkspace(repoDir, baseSha, root);
    git(repoDir, ["checkout", "-q", "-b", "feature/idle"]);
    writeFileSync(join(repoDir, "README.md"), "committed changes\n");
    git(repoDir, ["commit", "-qam", "preserve on timeout"]);
    const saved: Array<{ summary: CheckpointSummary; files: Record<string, Buffer> }> = [];
    const { run, lifecycle, waitForFinalized, finalized } = createLifecycleHarness(root, repoDir, {
      baseSha, inactivityTimeoutMs: 550, deadlineMs: 20_000,
      uploader: async (summary, artifacts) => {
        saved.push({ summary, files: Object.fromEntries(artifacts.map(({ name, data }) => [name, data])) });
      },
    });
    await run.start();
    expect(lifecycle.timerSnapshot()?.reason).toBe("inactivity_timeout");
    await run.prompt("hello before the idle timeout");
    await waitForEvent(run, (event) => event.type === "agent_settled");
    expect(lifecycle.timerSnapshot()?.reason).toBe("checkpoint_inactivity");
    // A long transcript can exceed the per-record RPC limit. The checkpoint
    // stores the complete session and asks Pi only for the count and leaf.
    const sessionFile = run.getStateSnapshot().sessionFile!;
    const lines = readFileSync(sessionFile, "utf8").trimEnd().split("\n");
    const lastEntry = JSON.parse(lines.at(-1)!) as { id: string; message: { content: string } };
    lastEntry.message.content = "p".repeat(8 * 1024 * 1024);
    lines[lines.length - 1] = JSON.stringify(lastEntry);
    writeFileSync(sessionFile, `${lines.join("\n")}\n`);
    run["session"].getMessages = async () => { throw new Error("unexpected bulk RPC"); };
    const entries = run["session"].getEntries.bind(run["session"]);
    const cursors: Array<string | undefined> = [];
    run["session"].getEntries = async (since) => { cursors.push(since); return entries(since); };
    const result = await waitForFinalized(8_000);
    expect(result.payload).toMatchObject({
      status: "checkpointed", reason: "checkpoint_inactivity", branch: null, pullRequest: null, finishOption: null,
    });
    expect(lastEntry.id).toBeTruthy();
    expect(cursors).toEqual([lastEntry.id]);
    expect(finalized).toHaveLength(1);
    expect(lifecycle.timerSnapshot()).toBeUndefined();
    expect(saved).toHaveLength(1);
    const { summary, files } = saved[0]!;
    expect(files["session.jsonl"]!.length).toBeGreaterThan(8 * 1024 * 1024);
    expect(summary.messageCount).toBe(2);
    expect(summary.sessionLeafId).toBe(lastEntry.id);
    const restored = createLifecycleHarness(root, workspace, {
      baseSha, sessionName: "restored", resume: { checkpoint: summary, pendingAnswer: null }, downloader: async () => files,
      uploader: async () => undefined, inactivityTimeoutMs: 20_000,
    });
    restored.run["session"].getMessages = async () => { throw new Error("unexpected bulk RPC"); };
    expect(await restored.run.start()).toMatchObject({ restored: true, pendingAnswerDelivered: false });
    expect(restored.lifecycle.timerSnapshot()?.reason).toBe("checkpoint_inactivity");
    expect(git(workspace, ["rev-parse", "HEAD"])).toBe(summary.headSha);
    expect(git(workspace, ["branch", "--show-current"])).toBe("feature/idle");
  });

  it("counts down to the earlier limit without resetting from reads or extending a dialog", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    const now = vi.spyOn(Date, "now");
    try {
      const start = Date.now();
      now.mockReturnValue(start);
      const { lifecycle, run } = createLifecycleHarness(root, repoDir, {
        baseSha, inactivityTimeoutMs: 60_000, awaitingHumanTimeoutMs: 20_000, deadlineMs: 90_000,
      });
      await run.start();
      now.mockReturnValue(start + 40_000);
      expect(lifecycle.timerSnapshot()).toEqual({ reason: "inactivity_timeout", remainingMs: 20_000 });
      lifecycle.recordActivity();
      expect(lifecycle.timerSnapshot()).toEqual({ reason: "checkpoint_deadline", remainingMs: 50_000 });
      await run.prompt("dialog:confirm");
      await waitForEvent(run, (event) => event.type === "extension_ui_request");
      expect(lifecycle.timerSnapshot()).toEqual({ reason: "awaiting_human_timeout", remainingMs: 20_000 });
      now.mockReturnValue(start + 55_000);
      lifecycle.recordActivity();
      expect(lifecycle.timerSnapshot()).toEqual({ reason: "awaiting_human_timeout", remainingMs: 5_000 });
    } finally {
      now.mockRestore();
    }
  });

  it("never starts an idle checkpoint during publication", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    const uploader = vi.fn(async () => undefined);
    const { run, lifecycle, waitForFinalized } = createLifecycleHarness(root, repoDir, {
      baseSha, inactivityTimeoutMs: 550, uploader,
    });
    await run.start();
    await run.prompt("hello");
    await waitForEvent(run, (event) => event.type === "agent_settled");
    lifecycle.updatePublication({ state: "publishing", action: "none", requestId: null, candidateHash: null,
      failure: null, receipt: null });
    expect(lifecycle.timerSnapshot()?.reason).toBe("inactivity_timeout");
    expect((await waitForFinalized(8_000)).payload).toMatchObject({ status: "failed", reason: "inactivity_timeout" });
    expect(uploader).not.toHaveBeenCalled();
  });

  it("fails explicitly when an idle checkpoint cannot be stored", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    const h = createLifecycleHarness(root, repoDir, {
      baseSha, inactivityTimeoutMs: 350, uploader: async () => { throw new Error("Upload failed"); },
    });
    await h.run.start();
    await h.run.prompt("hello");
    await waitForEvent(h.run, (event) => event.type === "agent_settled");
    const result = await h.waitForFinalized(8_000);
    expect(result.payload).toMatchObject({ status: "failed", reason: "checkpoint_failed" });
    expect(h.run.eventsSnapshot().some((event) => event.type === "checkpoint_created")).toBe(false);
  });

  it("rejects a competing shutdown while the idle checkpoint is uploading", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    const h = createLifecycleHarness(root, repoDir, {
      baseSha, inactivityTimeoutMs: 550,
      uploader: async () => {
        await h.run.handleClientMessage(JSON.stringify({ protocolVersion: 1, type: "shutdown", commandId: "too-late" }));
      },
    });
    await h.run.start();
    await h.run.prompt("hello");
    expect((await h.waitForFinalized(8_000)).payload).toMatchObject({ status: "checkpointed", reason: "checkpoint_inactivity" });
    expect(h.run.eventsSnapshot().find((event) => event.type === "command_error")).toMatchObject({
      payload: { commandId: "too-late", code: "RUN_STOPPING" },
    });
    expect(h.finalized).toHaveLength(1);
  });

  it("keeps the run deadline if a manual checkpoint spanning that deadline fails", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    const h = createLifecycleHarness(root, repoDir, {
      baseSha, deadlineMs: 20_000,
      uploader: async () => {
        vi.advanceTimersByTime(20_001);
        throw new Error("Storage unavailable");
      },
    });
    await h.run.start();
    await h.run.prompt("hello");
    await waitForEvent(h.run, (event) => event.type === "agent_settled");
    h.lifecycle.dispose();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      h.lifecycle.start();
      await h.run.handleClientMessage(commandEnvelope("manual", "checkpoint"));
    } finally {
      vi.useRealTimers();
    }
    expect((await h.waitForFinalized(3_000)).payload).toMatchObject({ status: "failed", reason: "checkpoint_failed" });
    expect(h.finalized).toHaveLength(1);
  });

  it("keeps active tools out of inactivity checkpoints", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    let uploads = 0;
    const h = createLifecycleHarness(root, repoDir, {
      baseSha, inactivityTimeoutMs: 400, uploader: async () => { uploads++; },
    });
    await h.run.start();
    await h.run.prompt("open-tool please");
    await waitForEvent(h.run, (event) => event.type === "tool_start");
    const terminal = await h.waitForFinalized(6_000);
    expect(terminal.payload).toMatchObject({ status: "failed", reason: "inactivity_timeout" });
    expect(uploads).toBe(0);
  });

  it("checkpoints at the deadline while idle or streaming and finalizes checkpointed before termination", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    for (const mode of ["idle", "streaming"] as const) {
      let uploads = 0;
      const harness = createLifecycleHarness(root, repoDir, {
        deadlineMs: 8_000,
        baseSha,
        uploader: async () => {
          uploads += 1;
        },
      });
      await harness.run.start();
      if (mode === "streaming") {
        await harness.run.prompt("long stream please");
        await waitForEvent(harness.run, (event) => event.type === "assistant_delta");
      } else {
        await harness.run.prompt("hello normal");
        await waitForEvent(harness.run, (event) => event.type === "agent_settled");
      }
      const finalized = await harness.waitForFinalized();
      expect(finalized.payload).toMatchObject({
        status: "checkpointed",
        reason: "checkpoint_deadline",
        branch: null,
        pullRequest: null,
      });
      expect(uploads).toBe(1);
      const events = harness.run.eventsSnapshot();
      expect(events.some((event) => event.type === "checkpoint_created")).toBe(true);
      expect(events.at(-1)?.type).toBe("run_finalized");
      expect(harness.run.pid).toBeUndefined();
    }
  }, 120_000);

  it("fails closed at deadline when a blocking dialog prevents a safe boundary", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    let uploads = 0;
    const harness = createLifecycleHarness(root, repoDir, {
      deadlineMs: 8_000,
      baseSha,
      uploader: async () => {
        uploads += 1;
      },
    });
    await harness.run.start();
    await harness.run.prompt("dialog:confirm");
    await waitForEvent(harness.run, (event) => event.type === "extension_ui_request");
    const finalized = await harness.waitForFinalized();
    expect(finalized.payload).toMatchObject({
      status: "failed",
      reason: "checkpoint_unsafe_boundary",
    });
    expect(uploads).toBe(0);
    expect(harness.run.eventsSnapshot().some((event) => event.type === "checkpoint_created")).toBe(false);
    expect(harness.run.pid).toBeUndefined();
  }, 120_000);

  it("times out awaiting a human dialog without auto-approving and never checkpoints", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    let uploads = 0;
    const harness = createLifecycleHarness(root, repoDir, {
      awaitingHumanTimeoutMs: 90,
      baseSha,
      uploader: async () => {
        uploads += 1;
      },
    });
    await harness.run.start();
    await harness.run.prompt("dialog:confirm");
    await waitForEvent(harness.run, (event) => event.type === "extension_ui_request");
    const finalized = await harness.waitForFinalized();
    expect(finalized.payload).toMatchObject({
      status: "failed",
      reason: "awaiting_human_timeout",
    });
    expect(uploads).toBe(0);
    const events = harness.run.eventsSnapshot();
    expect(
      events.some(
        (event) =>
          event.type === "command_ack" &&
          event.payload.commandType === "dialog_response",
      ),
    ).toBe(false);
    expect(harness.run.pid).toBeUndefined();
  }, 120_000);

  it("restores Git and session, verifies session/leaf/messages, delivers pending answer once, and does not repeat side effects", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    writeFileSync(join(repoDir, "notes.txt"), "untracked preserved\n");
    let capturedSummary: CheckpointSummary | null = null;
    let capturedArtifacts: Record<string, Buffer> = {};
    const run1 = new LocalRun({
      config: bridgeConfig(root, repoDir),
      env: {},
      checkpointContext: checkpointContext(baseSha),
      checkpointUploader: async (summary, artifacts) => {
        capturedSummary = summary;
        capturedArtifacts = Object.fromEntries(
          artifacts.map((artifact) => [artifact.name, artifact.data]),
        );
      },
      onCheckpointRequested: (summary) => {
        capturedSummary = summary;
      },
    });
    cleanups.push(async () => { await run1.shutdownDirect().catch(() => undefined); });
    await run1.start();
    await run1.prompt("hello before checkpoint");
    await waitForEvent(run1, (event) => event.type === "agent_settled");
    await run1.handleClientMessage(commandEnvelope("cmd-cp-resume", "checkpoint", "resume_test"));
    expect(capturedSummary).not.toBeNull();
    const summary = capturedSummary as unknown as CheckpointSummary;
    await run1.shutdownDirect();

    const workspace = freshWorkspace(repoDir, baseSha, root);
    const argvLog = join(root, "argv-resume.jsonl");
    const resumeRun = new LocalRun({
      config: bridgeConfig(root, workspace, "resume-sessions"),
      env: { FAKE_PI_ARGV_LOG: argvLog },
      checkpointContext: checkpointContext(baseSha),
      checkpointDownloader: async (checkpoint) => {
        expect(checkpoint.checkpointId).toBe(summary.checkpointId);
        return capturedArtifacts;
      },
      resume: { checkpoint: summary, pendingAnswer: "continue from checkpoint" },
    });
    cleanups.push(async () => { await resumeRun.shutdownDirect().catch(() => undefined); });
    const startResult = (await resumeRun.start()) as {
      restored?: boolean;
      pendingAnswerDelivered?: boolean;
    };
    expect(startResult.restored).toBe(true);
    expect(startResult.pendingAnswerDelivered).toBe(true);
    await waitForEvent(
      resumeRun,
      (event) =>
        event.type === "message_completed" &&
        event.payload.role === "user" &&
        event.payload.text === "continue from checkpoint",
    );
    const restoredEvent = resumeRun
      .eventsSnapshot()
      .find((event) => event.type === "checkpoint_restored");
    expect(restoredEvent).toMatchObject({
      type: "checkpoint_restored",
      payload: {
        checkpointId: summary.checkpointId,
        sourceRunId: summary.sourceRunId,
        restoredSessionId: summary.sessionId,
        sessionLeafId: summary.sessionLeafId,
        pendingAnswerDelivered: true,
      },
    });
    const argv = JSON.parse(readFileSync(argvLog, "utf8").split("\n")[0] ?? "{}") as {
      argv?: string[];
    };
    expect(argv.argv).toContain("--session");
    expect(argv.argv).toContain(join(root, "resume-sessions", summary.sessionFileName ?? "session.jsonl"));
    // A duplicate start must not re-deliver the pending answer.
    const secondStart = (await resumeRun.start()) as { alreadyStarted?: boolean };
    expect(secondStart.alreadyStarted).toBe(true);
    const userAnswerEvents = resumeRun
      .eventsSnapshot()
      .filter(
        (event) =>
          event.type === "message_completed" &&
          event.payload.role === "user" &&
          event.payload.text === "continue from checkpoint",
      );
    expect(userAnswerEvents).toHaveLength(1);
    expect(existsSync(join(workspace, "notes.txt"))).toBe(true);
    expect(readFileSync(join(workspace, "notes.txt"), "utf8")).toBe("untracked preserved\n");
    expect(git(workspace, ["rev-parse", "HEAD"])).toBe(baseSha);
    expect(git(workspace, ["remote", "get-url", "origin"])).toBe(
      "https://github.com/acme/target.git",
    );
    // No push/PR side-effect metadata or finish approval is synthesized by resume.
    expect(
      resumeRun
        .eventsSnapshot()
        .some(
          (event) =>
            event.type === "workflow_report" &&
            event.payload.reportType === "approval" &&
            event.payload.approvalKind === "finish",
        ),
    ).toBe(false);
    expect(
      resumeRun
        .eventsSnapshot()
        .some((event) => event.type === "run_finalized"),
    ).toBe(false);
  }, 120_000);

  it("fails closed with resume_failed on corrupt or missing checkpoint artifacts before starting Pi", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createRepo(root);
    let summary: CheckpointSummary | null = null;
    let artifacts: Array<{ name: string; data: Buffer }> = [];
    const sourceRun = new LocalRun({
      config: bridgeConfig(root, repoDir),
      env: {},
      checkpointContext: checkpointContext(baseSha),
      checkpointUploader: async (captured, payloads) => {
        summary = captured;
        artifacts = payloads;
      },
    });
    cleanups.push(async () => { await sourceRun.shutdownDirect().catch(() => undefined); });
    await sourceRun.start();
    await sourceRun.prompt("hello normal");
    await waitForEvent(sourceRun, (event) => event.type === "agent_settled");
    await sourceRun.handleClientMessage(commandEnvelope("cmd-cp-fail", "checkpoint", "fail_test"));
    expect(summary).not.toBeNull();
    await sourceRun.shutdownDirect();

    const workspace = freshWorkspace(repoDir, baseSha, root);
    const corruptMap = Object.fromEntries(
      artifacts.map((artifact) => [artifact.name, Buffer.from(artifact.data)]),
    );
    const session = corruptMap["session.jsonl"];
    if (session && session.length > 0) session[0] = (session[0] ?? 0) ^ 0xff;
    const harness = createLifecycleHarness(root, workspace, {
      baseSha,
      sessionName: "failed-sessions",
      downloader: async () => corruptMap,
      resume: { checkpoint: summary as unknown as CheckpointSummary, pendingAnswer: null },
    });
    await expect(harness.run.start()).rejects.toMatchObject({ code: "RESUME_FAILED" });
    expect(harness.run.getFailureReason()).toBe("resume_failed");
    const finalized = await harness.waitForFinalized();
    expect(finalized.payload).toMatchObject({ status: "failed", reason: "resume_failed" });
    expect(harness.run.pid).toBeUndefined();
  }, 120_000);
});
