// Linux-only gate run explicitly after build, including before the trusted job
// obtains its credentials. The upstream transport is an in-memory fixture.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { Readable } from "node:stream";
import { test } from "node:test";
import { URL } from "node:url";
import { createBridgeConfig, LocalRun } from "../../packages/runner-bridge/dist/index.js";
import { openSandbox } from "../../packages/runner-bridge/dist/sandbox/launch.js";

test("a remote Actions CLI cannot start an unsandboxed bridge", () => {
  const result = spawnSync(process.execPath, ["packages/runner-bridge/dist/cli.js", "--remote"], {
    encoding: "utf8", timeout: 5000,
    env: {
      GITHUB_ACTIONS: "true", CONTROL_PLANE_URL: "http://127.0.0.1:1", CONTROL_PLANE_RUNNER_TOKEN: "private-canary-token",
      RUN_REPOSITORY_OWNER: "example", RUN_REPOSITORY_NAME: "target", RUN_REPOSITORY_ID: "1",
      RUN_GITHUB_RUN_ID: "1", RUN_GITHUB_RUN_ATTEMPT: "1", RUN_REF: "main", RUN_SHA: "a".repeat(40),
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /require --sandbox/);
  assert.doesNotMatch(result.stdout + result.stderr, /private-canary/);
});

test("bubblewrap isolates Pi and its tools; only the proxy can authorize inference", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aac-canary-"));
  const cwd = join(dir, "target");
  const sessionDir = join(dir, "sessions");
  const piBin = join(dir, "sandbox-pi.mjs");
  const fake = join(dir, "fake-pi.ts");
  const host = createServer((socket) => socket.destroy());
  const secret = `private-canary-${randomUUID()}`;
  let run;
  let config;
  t.after(async () => {
    await run?.shutdownDirect();
    config?.sandbox?.close();
    host.close();
    rmSync(dir, { recursive: true, force: true });
  });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
  writeFileSync(join(cwd, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(dir, "private"), secret);
  writeFileSync(join(cwd, "host.json"), JSON.stringify({
    net: readlinkSync("/proc/self/ns/net"), pid: readlinkSync("/proc/self/ns/pid"), port: host.address().port,
  }));
  copyFileSync(new URL("../fixtures/sandbox-pi.mjs", import.meta.url), piBin);
  copyFileSync(new URL("../fixtures/fake-pi.ts", import.meta.url), fake);
  chmodSync(piBin, 0o755);
  const model = "opencode-go/kimi-k3.1-pro";
  config = createBridgeConfig({ cwd, piBin, sessionDir, model, extensions: [fake], startupTimeoutMs: 45_000 });
  const authJson = JSON.stringify({ "opencode-go": { type: "api_key", key: secret } });
  const calls = [];
  config.sandbox = await openSandbox(config, {
    model, authJson, publicUrl: "https://console.example.test", pgBin: process.env.SANDBOX_PG_BIN,
  }, async ({ hostname, headers }) => {
    calls.push(hostname);
    const provider = hostname === "opencode.ai";
    assert.ok(provider ? headers.authorization === `Bearer ${secret}` : headers.authorization === undefined);
    return {
      status: 200, headers: { "content-type": "application/json" },
      body: Readable.from([Buffer.from(provider ? `ok ${secret}` : "healthy")]),
    };
  });
  run = new LocalRun({ config, env: {
    PI_AUTH_JSON: authJson, ACTIONS_ID_TOKEN_REQUEST_TOKEN: secret, CONTROL_PLANE_RUNNER_TOKEN: secret,
    GITHUB_OUTPUT: secret, OTHER_VALUE: secret,
  } });
  try {
    await run.start();
  } catch (error) {
    const reason = run.eventsSnapshot().filter((e) => e.type === "diagnostic")
      .map((e) => e.payload.message.match(/Sandbox canary failed: [a-z -]+|Runner sandbox startup failed|^bwrap: [^:]+/)?.[0])
      .find(Boolean);
    throw new Error(reason ?? "Sandbox probe did not start", { cause: error });
  }
  assert.deepEqual(calls, ["opencode.ai", "console.example.test"]);
  const events = run.eventsSnapshot();
  assert.ok(!JSON.stringify(events).includes(secret));
  const denials = events.filter((e) => e.type === "diagnostic" && e.payload.message.includes("egress denied"));
  assert.deepEqual(denials.map((e) => e.payload.message), ["Sandbox egress denied (destination)"]);
  assert.equal(readFileSync(join(cwd, "workspace-check"), "utf8"), "ok");
  assert.equal(readFileSync(join(sessionDir, "session-check"), "utf8"), "ok");
  assert.equal(execFileSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8" }).trim(), "feature/canary");
});
