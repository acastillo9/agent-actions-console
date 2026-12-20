import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBridgeConfig } from "../src/config.js";
import { PiSession, PiSessionStateError, type PiSessionExit } from "../src/pi/session.js";
import type { PiSessionEvent } from "../src/pi/types.js";

const fakePi = resolve(process.cwd(), "tests/fixtures/fake-pi.ts");
const targetRepo = resolve(process.cwd(), "tests/fixtures/target-repo");
const dialogExtension = resolve(process.cwd(), "tests/fixtures/extensions/rpc-dialogs.ts");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function createSession(extraEnv: Record<string, string> = {}) {
  const tempDir = mkdtempSync(join(tmpdir(), "agent-console-session-"));
  const config = createBridgeConfig(
    {
      cwd: targetRepo,
      piBin: fakePi,
      sessionDir: join(tempDir, "sessions"),
      extensions: [dialogExtension],
      shutdownGraceMs: 150,
      shutdownTermMs: 200,
      shutdownKillMs: 200,
      requestTimeoutMs: 2_000,
      startupTimeoutMs: 2_000,
    },
    process.cwd(),
  );
  const session = new PiSession({ config, env: extraEnv });
  const events: PiSessionEvent[] = [];
  const exits: PiSessionExit[] = [];
  session.onEvent((event) => events.push(event));
  session.onExit((exit) => exits.push(exit));
  cleanups.push(async () => {
    await session.shutdown().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  });
  return { session, events, exits, tempDir, config };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}

describe("PiSession lifecycle", () => {
  it("starts, exposes state/messages/entries, and becomes ready", async () => {
    const { session } = createSession();
    expect(session.getLifecycle()).toBe("idle");
    const state = await session.start();
    expect(state.sessionId).toContain("fake-session-");
    expect(session.getLifecycle()).toBe("ready");
    expect(session.isStreaming()).toBe(false);
    expect((await session.getState()).isStreaming).toBe(false);
    expect((await session.getMessages()).messages).toEqual([]);
    expect((await session.getEntries()).entries).toEqual([]);
    const pid = session.getPid();
    expect(pid).toBeTypeOf("number");
    const exit = await session.shutdown();
    expect(exit.code).toBe(0);
    expect(session.getLifecycle()).toBe("stopped");
    expect(() => process.kill(pid!, 0)).toThrow();
  });

  it("supports steering, follow-up, clear_queue before abort, and idle afterwards", async () => {
    const { session, events } = createSession();
    await session.start();

    const prompt = await session.prompt("long running task");
    expect(prompt.data?.disposition).toBe("started");
    await waitFor(() => session.isStreaming());
    expect(session.isStreaming()).toBe(true);

    const steer = await session.steer("steer message");
    expect(steer.data?.disposition).toBe("queued");
    const followUp = await session.followUp("follow up message");
    expect(followUp.data?.disposition).toBe("queued");
    await waitFor(() => session.getQueue().steering.length === 1 && session.getQueue().followUp.length === 1);

    const cleared = await session.clearQueue();
    expect(cleared?.steering).toEqual(["steer message"]);
    expect(cleared?.followUp).toEqual(["follow up message"]);
    expect(session.getQueue()).toEqual({ steering: [], followUp: [] });

    const aborted = await session.abort();
    expect(aborted.success).toBe(true);
    await waitFor(() => events.some((event) => event.type === "agent_settled" && event.aborted === true));
    expect(session.isStreaming()).toBe(false);
    expect(session.getLifecycle()).toBe("ready");

    // The bridge/session remains usable after abort.
    const next = await session.prompt("simple prompt");
    expect(next.data?.disposition).toBe("started");
    await waitFor(() => events.filter((event) => event.type === "agent_settled").length === 2);
    expect(session.isStreaming()).toBe(false);
  });

  it("rejects new prompts and dialog responses after shutdown starts", async () => {
    const { session } = createSession();
    await session.start();
    await session.shutdown();
    await expect(session.prompt("after shutdown")).rejects.toBeInstanceOf(PiSessionStateError);
    await expect(session.steer("x")).rejects.toBeInstanceOf(PiSessionStateError);
    await expect(
      session.sendDialogResponse({ type: "extension_ui_response", id: "x", cancelled: true }),
    ).rejects.toBeInstanceOf(PiSessionStateError);
    expect(session.getLifecycle()).toBe("stopped");
  });

  it("marks unexpected child exit as failed and reports expected=false", async () => {
    const { session, exits } = createSession();
    await session.start();
    await expect(session.prompt("crash")).rejects.toThrow();
    await waitFor(() => exits.length === 1);
    expect(exits[0]?.expected).toBe(false);
    expect(exits[0]?.info.code).toBe(7);
    expect(session.getLifecycle()).toBe("failed");
    expect(session.isStreaming()).toBe(false);
  });

  it("reports startup failure as failed with expected=false and cleans up", async () => {
    const { session, exits } = createSession({ FAKE_PI_EXIT_ON_START: "1" });
    await expect(session.start()).rejects.toThrow();
    expect(session.getLifecycle()).toBe("failed");
    await waitFor(() => exits.length >= 1);
    expect(exits[0]?.expected).toBe(false);
    expect(session.getPid()).toBeUndefined();
  });

  it("passes explicit streamingMode to Pi prompt commands", async () => {
    const { session, events } = createSession();
    await session.start();
    await session.prompt("long streaming");
    await waitFor(() => session.isStreaming());
    const queued = await session.prompt("steer through prompt", "steer");
    expect(queued.data?.disposition).toBe("queued");
    await waitFor(() => events.some((event) => event.type === "queue_update"));
    expect(session.getQueue().steering).toContain("steer through prompt");
    await session.clearQueue();
    await session.abort();
    await waitFor(() => events.some((event) => event.type === "agent_settled"));
  });

  it("can start only once", async () => {
    const { session } = createSession();
    await session.start();
    await expect(session.start()).rejects.toBeInstanceOf(PiSessionStateError);
  });
});
