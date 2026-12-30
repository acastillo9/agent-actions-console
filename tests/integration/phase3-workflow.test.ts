import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  WorkflowProjectionSnapshotSchema,
  validateBridgeEvent,
  type BridgeEvent,
  type BrowserCommand,
} from "@agent-actions-console/protocol";
import {
  ControlPlaneServer,
  createControlPlaneConfig,
  type ControlPlaneConfig,
} from "@agent-actions-console/control-plane";
import {
  RemoteRunner,
  buildWorkflowProjection,
  createBridgeConfig,
  createRemoteConfig,
  type RemoteRunnerConfig,
} from "@agent-actions-console/runner-bridge";
import { createTestDatabase, type TestDatabase } from "../../apps/control-plane/test/db-helper.js";

const fakePi = resolve(process.cwd(), "tests/fixtures/fake-pi.ts");
const targetRepo = resolve(process.cwd(), "tests/fixtures/target-repo");
const dialogExtension = resolve(process.cwd(), "tests/fixtures/extensions/rpc-dialogs.ts");
const companionExtension = resolve(process.cwd(), "packages/pi-extension/src/index.ts");
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type CommandInput = DistributiveOmit<BrowserCommand, "protocolVersion" | "commandId">;

interface OperatorRecord {
  event: BridgeEvent;
}

class OperatorClient {
  readonly events: BridgeEvent[] = [];
  private waiters: Array<{
    predicate: (record: OperatorRecord) => boolean;
    resolve: (record: OperatorRecord) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    after: number;
  }> = [];
  onEvent?: (event: BridgeEvent) => void;

  private constructor(readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const text = data.toString("utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      const validated = validateBridgeEvent(parsed);
      if (!validated.ok) throw new Error(`Invalid bridge event: ${validated.error}`);
      this.events.push(validated.event);
      this.onEvent?.(validated.event);
      for (const waiter of [...this.waiters]) {
        if (this.events.length <= waiter.after) continue;
        if (!waiter.predicate({ event: validated.event })) continue;
        clearTimeout(waiter.timer);
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        waiter.resolve({ event: validated.event });
      }
    });
  }

  static async connect(url: string, token: string): Promise<OperatorClient> {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    const client = new OperatorClient(ws);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.once("open", () => resolveOpen());
      ws.once("error", rejectOpen);
    });
    return client;
  }

  send(command: CommandInput, commandId: string): void {
    this.ws.send(
      JSON.stringify({
        ...command,
        protocolVersion: PROTOCOL_VERSION,
        commandId,
      }),
    );
  }

  waitFor(
    predicate: (event: BridgeEvent) => boolean,
    options: { timeoutMs?: number; after?: number } = {},
  ): Promise<BridgeEvent> {
    const after = options.after ?? 0;
    const existing = this.events.slice(after).find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<BridgeEvent>((resolveEvent, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for operator event after: ${this.events
              .slice(-8)
              .map((event) => `${event.sequence}:${event.type}:${JSON.stringify(event.payload).slice(0, 200)}`)
              .join(" | ")}`,
          ),
        );
      }, options.timeoutMs ?? 60_000);
      this.waiters.push({
        predicate: (record) => predicate(record.event),
        resolve: (record) => resolveEvent(record.event),
        reject,
        timer,
        after,
      });
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close();
    }
  }
}

async function fetchJson<T>(url: string, token: string): Promise<T> {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return (await response.json()) as T;
}

async function fetchAllEvents(
  baseUrl: string,
  token: string,
  runId: string,
): Promise<BridgeEvent[]> {
  const events: BridgeEvent[] = [];
  let after = 0;
  for (let page = 0; page < 50; page += 1) {
    const body = await fetchJson<{
      events: BridgeEvent[];
      hasMore: boolean;
    }>(`${baseUrl}/api/runs/${runId}/events?after=${after}&limit=200`, token);
    for (const raw of body.events) {
      const validated = validateBridgeEvent(raw);
      expect(validated.ok).toBe(true);
      if (validated.ok) events.push(validated.event);
    }
    const last = body.events.at(-1)?.sequence;
    if (!body.hasMore || last === undefined) break;
    after = last;
  }
  return events;
}

describe("Phase 3 full supervised workflow (fake Pi + real control plane/PostgreSQL)", () => {
  it("runs brainstorming/design approval -> plan -> execution -> tasks/review/verify -> finish PR with durable replay", async () => {
    const db: TestDatabase = await createTestDatabase();
    cleanups.push(db.cleanup);
    const operatorToken = "phase3-operator-token-0123456789abcdef";
    const runnerToken = "phase3-runner-token-0123456789abcdefghij";
    const config: ControlPlaneConfig = createControlPlaneConfig(
      {
        databaseUrl: db.url,
        operatorToken,
        runnerToken,
        host: "127.0.0.1",
        port: 0,
        heartbeatIntervalMs: 5_000,
        runnerOfflineTimeoutMs: 30_000,
        defaultPageLimit: 200,
        maxPageLimit: 500,
      },
      process.cwd(),
    );
    let server = new ControlPlaneServer({ config, pool: db.pool });
    await server.listen();
    cleanups.push(async () => server.close().catch(() => undefined));

    const tempDir = mkdtempSync(join(tmpdir(), "aac-phase3-int-"));
    const targetDir = join(tempDir, "target");
    cpSync(targetRepo, targetDir, { recursive: true });
    git(targetDir, ["init", "--quiet", "--initial-branch=main"]);
    git(targetDir, ["add", "."]);
    git(targetDir, ["commit", "--quiet", "-m", "initial"]);
    writeFileSync(join(targetDir, "untracked-preserved.txt"), "keep this file\n");
    const headBefore = git(targetDir, ["rev-parse", "HEAD"]).trim();
    const artifactDir = join(tempDir, "artifacts");
    const piArgvLog = join(tempDir, "fake-pi-argv.jsonl");
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));

    const bridgeConfig = createBridgeConfig(
      {
        cwd: targetDir,
        piBin: fakePi,
        sessionDir: join(tempDir, "sessions"),
        extensions: [dialogExtension, companionExtension],
        port: 0,
        shutdownGraceMs: 100,
        shutdownTermMs: 200,
        shutdownKillMs: 200,
        requestTimeoutMs: 2_000,
        startupTimeoutMs: 2_000,
      },
      process.cwd(),
    );
    const remoteConfig: RemoteRunnerConfig = createRemoteConfig(
      {
        controlPlaneUrl: server.url,
        repositoryOwner: "acme",
        repositoryName: "target",
        repositoryId: 42,
        githubRunId: 9001,
        githubRunAttempt: 1,
        ref: "main",
        sha: headBefore,
        target: targetDir,
        objective: "Phase 3 supervised workflow",
        model: "fake-model",
        executionMode: "inline",
        artifactDir,
        inactivityTimeoutMs: 0,
        finalAckTimeoutMs: 5_000,
        settleTimeoutMs: 2_000,
        heartbeatIntervalMs: 5_000,
        reconnectBaseDelayMs: 30,
        reconnectMaxDelayMs: 100,
        finishPublishEnabled: true,
      },
      { CONTROL_PLANE_RUNNER_TOKEN: runnerToken },
      process.cwd(),
    );
    const runner = new RemoteRunner({
      bridgeConfig,
      remoteConfig,
      env: { FAKE_PI_ARGV_LOG: piArgvLog },
      onLog: () => undefined,
    });
    runner.start();
    cleanups.push(async () => {
      await Promise.race([
        runner.cancel("test-cleanup").catch(() => undefined),
        new Promise<void>((resolveWait) => setTimeout(resolveWait, 1_000)),
      ]);
    });

    // Wait for the outbound runner to register and create the durable run.
    let runId: string | null = null;
    let runnerReady = false;
    for (let attempt = 0; attempt < 200 && !runnerReady; attempt += 1) {
      const list = await fetchJson<{
        runs: Array<{ id: string; githubRunId: number; status: string; runnerConnected: boolean }>;
      }>(`${server.url}/api/runs`, operatorToken);
      const found = list.runs.find((run) => run.githubRunId === 9001);
      if (found) {
        runId = found.id;
        if (found.runnerConnected && found.status === "ready") {
          runnerReady = true;
          break;
        }
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
    expect(runId).not.toBeNull();
    expect(runnerReady).toBe(true);
    const id = runId!;

    const operator = await OperatorClient.connect(
      `${server.wsUrl}?runId=${encodeURIComponent(id)}`,
      operatorToken,
    );
    cleanups.push(() => operator.close());
    operator.send({ type: "resume", afterSequence: 0 }, "cmd-resume");
    await operator.waitFor((event) => event.type === "command_ack" && event.payload.commandId === "cmd-resume");
    operator.send({ type: "start" }, "cmd-start");
    await operator.waitFor(
      (event) =>
        event.type === "run_state" &&
        event.payload.status === "ready",
      { after: 0 },
    );
    const launchedArgv = readFileSync(piArgvLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { argv: string[] }).argv);
    expect(launchedArgv).toHaveLength(1);
    const modelFlagIndex = launchedArgv[0]?.indexOf("--model") ?? -1;
    expect(modelFlagIndex).toBeGreaterThanOrEqual(0);
    expect(launchedArgv[0]?.[modelFlagIndex + 1]).toBe("fake-model");

    let dialogCounter = 0;
    const respondedTitles: string[] = [];
    operator.onEvent = (event) => {
      if (event.type !== "extension_ui_request") return;
      if (event.payload.method !== "select") return;
      const title = event.payload.title ?? "";
      let value: string | null = null;
      if (title.startsWith("Design approval")) value = "Approve design";
      else if (title.startsWith("Plan approval")) value = "Approve plan";
      else if (title === "Choose execution mode") value = "Execute inline";
      else if (title.startsWith("Finish approval")) value = "Push branch and create pull request";
      if (value === null) return;
      dialogCounter += 1;
      respondedTitles.push(title);
      operator.send(
        {
          type: "dialog_response",
          requestId: event.payload.requestId,
          response: { value },
        },
        `cmd-dialog-${dialogCounter}`,
      );
    };

    operator.send({ type: "prompt", message: "phase3 workflow" }, "cmd-prompt");
    await operator.waitFor(
      (event) => event.type === "command_ack" && event.payload.commandId === "cmd-prompt",
    );
    await operator.waitFor((event) => event.type === "agent_settled", { timeoutMs: 60_000 });
    expect(respondedTitles).toEqual([
      "Design approval: Approve the demo design",
      "Plan approval: Approve demo plan",
      "Choose execution mode",
      "Finish approval: Approve finish action",
    ]);

    operator.send({ type: "shutdown" }, "cmd-shutdown");
    const finalized = await operator.waitFor(
      (event) => event.type === "run_finalized",
      { timeoutMs: 60_000 },
    );
    if (finalized.type !== "run_finalized") throw new Error("not finalized");
    expect(finalized.payload).toMatchObject({
      status: "completed",
      reason: "normal_completion",
      branch: "main",
      commit: headBefore,
      pullRequest: { url: "https://github.com/acme/target/pull/7" },
    });
    expect(finalized.payload.error).toBeNull();
    expect(finalized.payload.artifacts.map((artifact) => artifact.name)).toEqual([
      "events.jsonl",
      "run-summary.json",
    ]);

    // Durable history is contiguous, unique, validates, and ends at run_finalized.
    const durable = await fetchAllEvents(server.url, operatorToken, id);
    const sequences = durable.map((event) => event.sequence);
    expect(sequences).toEqual(Array.from({ length: durable.length }, (_, index) => index + 1));
    expect(durable.at(-1)?.type).toBe("run_finalized");
    const types = new Set(durable.map((event) => event.type));
    expect(types.has("workflow_report")).toBe(true);
    expect(types.has("workflow_artifact")).toBe(true);
    expect(types.has("workflow_projection")).toBe(true);

    const projections = durable.filter(
      (event): event is Extract<BridgeEvent, { type: "workflow_projection" }> =>
        event.type === "workflow_projection",
    );
    const lastProjection = projections.at(-1)?.payload;
    expect(lastProjection).toBeDefined();
    expect(WorkflowProjectionSnapshotSchema.safeParse(lastProjection).success).toBe(true);
    const rebuild = buildWorkflowProjection(durable, {
      detachedCi: true,
      finishPublishEnabled: true,
      executionMode: "inline",
      companionConfigured: true,
      subagentAvailable: false,
      taskToolAvailable: false,
    });
    expect(rebuild).toEqual(lastProjection);
    expect(rebuild.currentPhase).toBe("complete");
    expect(rebuild.approvals.map((approval) => [approval.kind, approval.status])).toEqual([
      ["design", "approved"],
      ["plan", "approved"],
      ["finish", "approved"],
    ]);
    expect(rebuild.finish).toMatchObject({
      environment: "detached_ci",
      selectedOption: "push_pr",
      approved: true,
      branch: "main",
      commit: headBefore,
      pullRequest: { url: "https://github.com/acme/target/pull/7" },
      parked: ["Minor naming nit — Ruling: keep public name"],
      deferred: ["Add more examples"],
    });
    expect(rebuild.tasks.some((task) => task.status === "completed")).toBe(true);
    expect(rebuild.tasks.length).toBeGreaterThanOrEqual(4);
    expect(rebuild.findings.map((finding) => finding.status)).toEqual(
      expect.arrayContaining(["parked", "deferred"]),
    );
    expect(rebuild.verifications.map((record) => [record.command, record.outcome, record.source])).toEqual(
      expect.arrayContaining([
        ["node --test greeting.test.mjs", "passed", "reported"],
        ["node --test greeting.test.mjs", "passed", "observed"],
      ]),
    );
    const artifactPaths = rebuild.artifacts.map((artifact) => `${artifact.kind}:${artifact.path}`);
    expect(artifactPaths).toEqual(
      expect.arrayContaining([
        "spec:docs/superpowers/specs/2026-12-20-demo-design.md",
        "plan:docs/superpowers/plans/2026-12-20-demo-plan.md",
        "ledger:.superpowers/sdd/demo-plan/progress.md",
        "diff:.agent-actions-console/git-diff.patch",
      ]),
    );
    const specEvent = durable.find(
      (event) =>
        event.type === "workflow_artifact" &&
        event.payload.path === "docs/superpowers/specs/2026-12-20-demo-design.md",
    );
    expect(
      specEvent?.type === "workflow_artifact" ? specEvent.payload.content : null,
    ).toContain("Add a greeting flag");

    // HTTP detail exposes result/branch/PR and excludes tokens.
    const detail = await fetchJson<{ run: Record<string, unknown> }>(
      `${server.url}/api/runs/${id}`,
      operatorToken,
    );
    expect(detail.run.status).toBe("completed");
    expect(detail.run.branch).toBe("main");
    expect(detail.run.pullRequest).toEqual({
      url: "https://github.com/acme/target/pull/7",
      verified: false,
      source: "reported",
    });
    expect((detail.run.result as Record<string, unknown>).commit).toBe(headBefore);
    const detailText = JSON.stringify(detail);
    expect(detailText).not.toContain(operatorToken);
    expect(detailText).not.toContain(runnerToken);

    // Target repo is not cleaned/checked out/reset; untracked marker preserved, HEAD unchanged.
    expect(readFileSync(join(targetDir, "untracked-preserved.txt"), "utf8")).toBe(
      "keep this file\n",
    );
    expect(git(targetDir, ["rev-parse", "HEAD"]).trim()).toBe(headBefore);
    expect(git(targetDir, ["branch", "--format=%(refname:short)"]).trim()).toBe("main");
    expect(git(targetDir, ["remote"]).trim()).toBe("");
    expect(git(targetDir, ["status", "--porcelain=v1"]).trim().length).toBeGreaterThan(0);
    // No push/PR/merge commands were executed by the bridge; the reported PR URL is metadata only.
    expect(
      durable.some(
        (event) =>
          event.type === "workflow_artifact" &&
          artifactPaths.includes("merge_local:merge"),
      ),
    ).toBe(false);

    // Durable history/result survive a control-plane restart.
    await server.close();
    server = new ControlPlaneServer({ config, pool: db.pool });
    await server.listen();
    const restartedDetail = await fetchJson<{ run: Record<string, unknown> }>(
      `${server.url}/api/runs/${id}`,
      operatorToken,
    );
    expect(restartedDetail.run.status).toBe("completed");
    expect(restartedDetail.run.branch).toBe("main");
    expect(restartedDetail.run.pullRequest).toEqual({
      url: "https://github.com/acme/target/pull/7",
      verified: false,
      source: "reported",
    });
    const restartedEvents = await fetchAllEvents(server.url, operatorToken, id);
    expect(restartedEvents).toEqual(durable);
  }, 120_000);
});
