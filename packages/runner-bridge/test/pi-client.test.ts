import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBridgeConfig, buildPiArgs } from "../src/config.js";
import {
  PiCommandError,
  PiProcessExitError,
  PiRequestTimeoutError,
  PiRpcClient,
  type PiDiagnostic,
} from "../src/pi/client.js";
import type { PiExitInfo } from "../src/pi/process.js";
import type { PiExtensionUiRequest, PiSessionEvent } from "../src/pi/types.js";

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

interface Fixture {
  client: PiRpcClient;
  tempDir: string;
  argvLog: string;
  diagnostics: PiDiagnostic[];
  events: PiSessionEvent[];
  uiRequests: PiExtensionUiRequest[];
  exits: PiExitInfo[];
}

function createFixture(extraEnv: Record<string, string> = {}): Fixture {
  const tempDir = mkdtempSync(join(tmpdir(), "agent-console-client-"));
  const argvLog = join(tempDir, "argv.jsonl");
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
  const client = new PiRpcClient({
    executable: config.piBin,
    args: buildPiArgs(config),
    cwd: config.cwd,
    env: { FAKE_PI_ARGV_LOG: argvLog, ...extraEnv },
    requestTimeoutMs: config.requestTimeoutMs,
  });
  const fixture: Fixture = {
    client,
    tempDir,
    argvLog,
    diagnostics: [],
    events: [],
    uiRequests: [],
    exits: [],
  };
  client.onDiagnostic((diagnostic) => fixture.diagnostics.push(diagnostic));
  client.onEvent((event) => fixture.events.push(event));
  client.onExtensionUiRequest((request) => fixture.uiRequests.push(request));
  client.onExit((info) => fixture.exits.push(info));
  cleanups.push(async () => {
    await client.shutdown({ graceMs: 20, termMs: 100, killMs: 100 }).catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  });
  return fixture;
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
  description = "condition",
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("PiRpcClient process and protocol behavior", () => {
  it("spawns with exact argv/cwd and no shell interpolation", async () => {
    const fixture = createFixture();
    fixture.client.start();
    const state = await fixture.client.getState();
    expect(state.success).toBe(true);
    const pid = fixture.client.pid;
    expect(pid).toBeTypeOf("number");

    const promptResult = await fixture.client.prompt("echo $(touch SHOULD_NOT_EXIST); ; ls");
    expect(promptResult.data?.disposition).toBe("started");
    expect(existsSync(join(targetRepo, "SHOULD_NOT_EXIST"))).toBe(false);

    await fixture.client.shutdown({ graceMs: 500, termMs: 200, killMs: 200 });
    expect(pid).toBeTypeOf("number");
    expect(pidExists(pid!)).toBe(false);
    await waitFor(() => existsSync(fixture.argvLog), 500, "argv log");
    const logged = JSON.parse(readFileSync(fixture.argvLog, "utf8").trim().split("\n")[0]!) as {
      argv: string[];
      cwd: string;
    };
    const expectedArgs = buildPiArgs(
      createBridgeConfig(
        {
          cwd: targetRepo,
          piBin: fakePi,
          sessionDir: join(fixture.tempDir, "sessions"),
          extensions: [dialogExtension],
        },
        process.cwd(),
      ),
    );
    expect(logged.argv).toEqual(expectedArgs);
    expect(logged.cwd).toBe(targetRepo);
    expect(logged.argv.join(" ")).not.toContain("SHOULD_NOT_EXIST");
  });

  it("keeps stderr diagnostics separate from protocol records", async () => {
    const fixture = createFixture({ FAKE_PI_STDERR_ON_START: "1" });
    fixture.client.start();
    const state = await fixture.client.getState();
    expect(state.data?.sessionId).toContain("fake-session-");
    await waitFor(
      () => fixture.diagnostics.some((d) => d.source === "stderr" && d.message.includes("startup diagnostics")),
      1_000,
      "stderr diagnostic",
    );
    expect(fixture.diagnostics.some((d) => d.source === "protocol")).toBe(false);
  });

  it("correlates out-of-order responses and ignores duplicate, unknown, and malformed records", async () => {
    const fixture = createFixture();
    fixture.client.start();
    await fixture.client.getState();

    const order: string[] = [];
    const slow = fixture.client
      .request<{ value: string }>({ type: "test_echo", value: "slow", delayMs: 80 })
      .then((response) => {
        order.push("slow");
        return response;
      });
    const fast = fixture.client
      .request<{ value: string }>({ type: "test_echo", value: "fast", delayMs: 10 })
      .then((response) => {
        order.push("fast");
        return response;
      });
    const [slowResponse, fastResponse] = await Promise.all([slow, fast]);
    expect(order).toEqual(["fast", "slow"]);
    expect(slowResponse.data?.value).toBe("slow");
    expect(fastResponse.data?.value).toBe("fast");

    const duplicate = await fixture.client.request<{ value: string }>({
      type: "test_echo",
      value: "dedupe",
      duplicateResponse: true,
      unknownIdResponse: true,
      emitMalformed: true,
    });
    expect(duplicate.data?.value).toBe("dedupe");
    await waitFor(
      () =>
        fixture.diagnostics.some((d) => d.message.includes("duplicate Pi response id")) &&
        fixture.diagnostics.some((d) => d.message.includes("bogus-id")) &&
        fixture.diagnostics.some((d) => d.source === "protocol" && d.message.includes("parse error")),
      1_500,
      "protocol diagnostics",
    );

    // Client remains healthy after malformed records and duplicate ids.
    const state = await fixture.client.getState();
    expect(state.success).toBe(true);
  });

  it("reports prompt acceptance before completion and surfaces extension UI requests", async () => {
    const fixture = createFixture();
    fixture.client.start();
    await fixture.client.getState();

    let settledSeen = false;
    const settled = new Promise<void>((resolveSettled) => {
      const unsubscribe = fixture.client.onEvent((event) => {
        if (event.type === "agent_settled") {
          settledSeen = true;
          unsubscribe();
          resolveSettled();
        }
      });
    });

    const response = await fixture.client.prompt("e2e greeting");
    expect(response.data?.disposition).toBe("started");
    expect(settledSeen).toBe(false);

    await waitFor(() => fixture.uiRequests.length === 1, 1_500, "extension UI request");
    const request = fixture.uiRequests[0]!;
    expect(request.method).toBe("confirm");
    expect(request.title).toBe("Proceed with plan?");
    await fixture.client.sendExtensionUiResponse({
      type: "extension_ui_response",
      id: request.id,
      confirmed: true,
    });
    await settled;
    expect(fixture.events.some((event) => event.type === "message_end")).toBe(true);
    expect(fixture.events.some((event) => event.type === "tool_execution_end")).toBe(true);
  });

  it("keeps streaming active across agent_end retries until agent_settled", async () => {
    const fixture = createFixture();
    fixture.client.start();
    await fixture.client.getState();
    const response = await fixture.client.prompt("retry scenario");
    expect(response.data?.disposition).toBe("started");
    await waitFor(
      () => fixture.events.some((event) => event.type === "agent_settled"),
      2_000,
      "settled",
    );
    const types = fixture.events.map((event) => event.type);
    const firstEnd = types.indexOf("agent_end");
    const settledIndex = types.indexOf("agent_settled");
    expect(firstEnd).toBeGreaterThan(-1);
    expect(settledIndex).toBeGreaterThan(firstEnd);
    expect(types.filter((type) => type === "agent_start").length).toBeGreaterThanOrEqual(2);
    expect(types).toContain("auto_retry_start");
    expect(types).toContain("auto_retry_end");
  });

  it("rejects pending calls when the child exits and surfaces provider errors", async () => {
    const fixture = createFixture();
    fixture.client.start();
    await fixture.client.getState();
    await expect(fixture.client.prompt("crash now")).rejects.toBeInstanceOf(PiProcessExitError);
    await waitFor(() => fixture.exits.length === 1, 1_000, "exit");
    expect(fixture.exits[0]?.code).toBe(7);
    expect(fixture.client.hasExited).toBe(true);
    await expect(fixture.client.getState()).rejects.toBeInstanceOf(PiProcessExitError);

    const second = createFixture();
    second.client.start();
    await second.client.getState();
    const response = await second.client.prompt("provider-error");
    expect(response.success).toBe(true);
    await waitFor(
      () => second.events.some((event) => event.type === "agent_settled"),
      1_500,
      "provider-error settled",
    );
  });

  it("times out requests, ignores late responses, and keeps the process usable", async () => {
    const fixture = createFixture();
    fixture.client.start();
    await fixture.client.getState();
    await expect(
      fixture.client.request({ type: "test_echo", value: "late", delayMs: 300 }, { timeoutMs: 40 }),
    ).rejects.toBeInstanceOf(PiRequestTimeoutError);
    await waitFor(
      () => fixture.diagnostics.some((d) => d.message.includes("Ignoring unexpected or duplicate Pi response id")),
      1_000,
      "late response diagnostic",
    );
    const state = await fixture.client.getState();
    expect(state.success).toBe(true);
  });

  it("returns Pi command errors as rejected requests", async () => {
    const fixture = createFixture();
    fixture.client.start();
    await fixture.client.getState();
    const first = await fixture.client.prompt("long run");
    expect(first.data?.disposition).toBe("started");
    await waitFor(() => fixture.events.some((event) => event.type === "agent_start"), 1_000);
    await expect(fixture.client.prompt("no behavior while streaming")).rejects.toBeInstanceOf(
      PiCommandError,
    );
    const aborted = await fixture.client.abort();
    expect(aborted.success).toBe(true);
    await waitFor(
      () => fixture.events.some((event) => event.type === "agent_settled" && event.aborted === true),
      1_500,
      "aborted settled",
    );
    const state = await fixture.client.getState();
    expect(state.data?.isStreaming).toBe(false);
  });

  it("surfaces startup failure without leaving a process behind", async () => {
    const fixture = createFixture({ FAKE_PI_EXIT_ON_START: "1" });
    fixture.client.start();
    await expect(fixture.client.getState()).rejects.toBeInstanceOf(PiProcessExitError);
    await waitFor(() => fixture.exits.length === 1, 1_000, "startup exit");
    expect(fixture.exits[0]?.code).toBe(42);
    expect(fixture.client.hasExited).toBe(true);
  });

  it("shuts down gracefully via stdin EOF", async () => {
    const fixture = createFixture();
    fixture.client.start();
    await fixture.client.getState();
    const pid = fixture.client.pid!;
    const exit = await fixture.client.shutdown({ graceMs: 500, termMs: 200, killMs: 200 });
    expect(exit.code).toBe(0);
    expect(pidExists(pid)).toBe(false);
  });

  it("escalates to SIGTERM when stdin EOF is ignored", async () => {
    const fixture = createFixture({ FAKE_PI_IGNORE_EOF: "1" });
    fixture.client.start();
    await fixture.client.getState();
    const pid = fixture.client.pid!;
    const started = Date.now();
    const exit = await fixture.client.shutdown({ graceMs: 50, termMs: 1_000, killMs: 200 });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(exit.signal).toBe("SIGTERM");
    expect(pidExists(pid)).toBe(false);
  });

  it("escalates to SIGKILL when graceful shutdown and SIGTERM are ignored", async () => {
    const fixture = createFixture({ FAKE_PI_IGNORE_EOF: "1", FAKE_PI_IGNORE_TERM: "1" });
    fixture.client.start();
    await fixture.client.getState();
    const pid = fixture.client.pid!;
    const exit = await fixture.client.shutdown({ graceMs: 40, termMs: 40, killMs: 1_000 });
    expect(exit.signal).toBe("SIGKILL");
    expect(pidExists(pid)).toBe(false);
  });
});
