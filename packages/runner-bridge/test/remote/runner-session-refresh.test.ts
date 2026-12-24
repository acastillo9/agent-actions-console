import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  type ControlToRunnerFrame,
  type RunnerToControlFrame,
} from "@agent-actions-console/protocol";
import { createBridgeConfig, createRemoteConfig, RemoteRunner } from "../../src/index.js";

const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const targetRepo = join(ROOT, "tests/fixtures/target-repo");
const RUNNER_TOKEN = "runner-token-0123456789abcdefghij";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await Promise.resolve(cleanup()).catch(() => undefined);
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 3_000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("remote runner HTTP session refresh", () => {
  it("refreshes an expired session token once and retries a failed runner HTTP request", async () => {
    const runId = randomUUID();
    const tempDir = mkdtempSync(join(tmpdir(), "aac-runner-session-refresh-"));
    const targetDir = join(tempDir, "target");
    cpSync(targetRepo, targetDir, { recursive: true });
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));

    const requests: Array<{ authorization: string | undefined; body: string }> = [];
    let wsConnections = 0;
    const server = createServer(async (request, response) => {
      if (request.method !== "POST" || request.url !== "/api/runner/publication/candidates") {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "NOT_FOUND" }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const authorization = request.headers.authorization;
      requests.push({ authorization, body: Buffer.concat(chunks).toString("utf8") });
      if (authorization === "Bearer aac_rs_old_session_11111111111111111111111111111111") {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "UNAUTHORIZED" }));
        return;
      }
      if (authorization === "Bearer aac_rs_new_session_22222222222222222222222222222222") {
        response.writeHead(201, { "content-type": "application/json" });
        response.end(JSON.stringify({ publication: { state: "candidate_pending" } }));
        return;
      }
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "UNAUTHORIZED" }));
    });
    const wss = new WebSocketServer({ server, path: "/runner" });
    wss.on("connection", (socket) => {
      wsConnections += 1;
      const connection = wsConnections;
      socket.on("error", () => undefined);
      socket.on("message", (data) => {
        const frame = JSON.parse(data.toString()) as RunnerToControlFrame;
        if (frame.type !== "runner_register") return;
        socket.send(
          JSON.stringify({
            protocolVersion: PROTOCOL_VERSION,
            type: "runner_registered",
            runId,
            lastPersistedSequence: 0,
            heartbeatIntervalMs: 1_000,
            sessionToken: connection === 1 ? "aac_rs_old_session_11111111111111111111111111111111" : "aac_rs_new_session_22222222222222222222222222222222",
          } satisfies ControlToRunnerFrame),
        );
      });
    });
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolveListen());
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no address");
    cleanups.push(async () => {
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    });

    const bridgeConfig = createBridgeConfig(
      {
        cwd: targetDir,
        piBin: join(ROOT, "tests/fixtures/fake-pi.ts"),
        sessionDir: join(tempDir, "sessions"),
        port: 0,
        shutdownGraceMs: 100,
        shutdownTermMs: 200,
        shutdownKillMs: 200,
        requestTimeoutMs: 2_000,
        startupTimeoutMs: 2_000,
      },
      ROOT,
    );
    const remoteConfig = createRemoteConfig(
      {
        controlPlaneUrl: `http://127.0.0.1:${address.port}`,
        repositoryOwner: "acme",
        repositoryName: "target",
        repositoryId: 42,
        githubRunId: 7000,
        githubRunAttempt: 1,
        ref: "main",
        sha: "a".repeat(40),
        target: targetDir,
        model: "fake-model",
        executionMode: "inline",
        startMode: "manual",
        supervisionPolicy: "legacy",
        artifactDir: join(tempDir, "artifacts"),
        inactivityTimeoutMs: 0,
        finalAckTimeoutMs: 1_000,
        settleTimeoutMs: 1_000,
        heartbeatIntervalMs: 5_000,
        reconnectBaseDelayMs: 10,
        reconnectMaxDelayMs: 20,
      },
      { CONTROL_PLANE_RUNNER_TOKEN: RUNNER_TOKEN },
      ROOT,
    );
    const logs: string[] = [];
    const runner = new RemoteRunner({
      bridgeConfig,
      remoteConfig,
      env: {},
      onLog: (line) => logs.push(line),
    });
    cleanups.push(async () => {
      await Promise.race([
        runner.cancel("cleanup").catch(() => undefined),
        new Promise<void>((resolveWait) => setTimeout(resolveWait, 500)),
      ]);
    });
    runner.start();
    try {
      await waitFor(() => runner.currentRunId === runId, 3_000, "runner registration");
    } catch (error) {
      throw new Error(`${(error as Error).message}; logs=${logs.join("|")}; wsConnections=${wsConnections}`);
    }

    const result = await (
      runner as unknown as {
        runnerFetch: (path: string, init: RequestInit, timeoutMs: number) => Promise<unknown>;
      }
    ).runnerFetch(
      "/api/runner/publication/candidates",
      { method: "POST", body: JSON.stringify({ toolCallId: "tc-1" }) },
      3_000,
    );

    expect(result).toEqual({ publication: { state: "candidate_pending" } });
    expect(requests.map((entry) => entry.authorization)).toEqual([
      "Bearer aac_rs_old_session_11111111111111111111111111111111",
      "Bearer aac_rs_new_session_22222222222222222222222222222222",
    ]);
    expect(requests[1]?.body).toBe(JSON.stringify({ toolCallId: "tc-1" }));
    expect(wsConnections).toBe(2);
    expect(logs.join("\n")).not.toContain("Publication candidate capture error");
  });
});
