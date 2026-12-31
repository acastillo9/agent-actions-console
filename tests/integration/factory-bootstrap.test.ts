import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  type BridgeEvent,
  type BrowserCommand,
} from "@agent-actions-console/protocol";
import {
  ControlPlaneServer,
  createControlPlaneConfig,
  type ControlPlaneConfigInput,
} from "@agent-actions-console/control-plane";
import {
  RemoteRunner,
  createBridgeConfig,
  createRemoteConfig,
} from "@agent-actions-console/runner-bridge";
import { createTestDatabase, type TestDatabase } from "../../apps/control-plane/test/db-helper.js";
import { FakeGitHubServer } from "../fixtures/fake-github.js";
import { generateTestRsaKeyPair } from "../../apps/control-plane/test/security/fixtures.js";
import {
  DEV_OPERATOR_TOKEN,
  DEV_RUNNER_TOKEN,
  fetchJson,
  waitForCondition,
} from "./phase4-helpers.js";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const fakePi = join(ROOT, "tests/fixtures/fake-pi.ts");
const targetRepo = join(ROOT, "tests/fixtures/target-repo");
const dialogExtension = join(ROOT, "tests/fixtures/extensions/rpc-dialogs.ts");
const companionExtension = join(ROOT, "packages/pi-extension/src/index.ts");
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
    if (cleanup) await Promise.resolve(cleanup()).catch(() => undefined);
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { env: gitEnv, encoding: "utf8" }).trim();
}

interface FactoryHarness {
  db: TestDatabase;
  server: ControlPlaneServer;
  github: FakeGitHubServer;
  tempDir: string;
  targetDir: string;
  baseSha: string;
  artifactDir: string;
  sessionDir: string;
  cleanup: () => Promise<void>;
}

async function createHarness(
  configOverrides: Partial<ControlPlaneConfigInput> = {},
): Promise<FactoryHarness> {
  const db = await createTestDatabase();
  const tempDir = mkdtempSync(join(tmpdir(), "aac-factory-int-"));
  const appKeys = generateTestRsaKeyPair("app-key-factory");
  const github = new FakeGitHubServer({ appPublicKeyPem: appKeys.publicKeyPem });
  await github.listen();
  github.setRepositoryInfo("acme", "target", { id: 42, fork: false });
  const config = createControlPlaneConfig(
    {
      databaseUrl: db.url,
      operatorToken: DEV_OPERATOR_TOKEN,
      runnerToken: DEV_RUNNER_TOKEN,
      host: "127.0.0.1",
      port: 0,
      heartbeatIntervalMs: 15_000,
      runnerOfflineTimeoutMs: 30_000,
      allowedRepositories: [{ owner: "acme", name: "target", id: 42 }],
      allowedModels: ["fake-model", "kimi-k3.1-pro"],
      githubApp: {
        appId: "12345",
        privateKeyPem: appKeys.privateKeyPem,
        apiBaseUrl: github.url,
      },
      artifactStoreDir: join(tempDir, "artifact-store"),
      artifactEncryptionKey: randomBytes(32).toString("base64"),
      dispatchTimeoutMs: 5_000,
      maxRunsPerRepository: 10,
      maxDispatchesPerUserPerHour: 50,
      ...configOverrides,
    },
    ROOT,
  );
  const server = new ControlPlaneServer({ config, pool: db.pool });
  await server.listen();
  const targetDir = join(tempDir, "target");
  cpSync(targetRepo, targetDir, { recursive: true });
  git(targetDir, ["init", "--quiet", "--initial-branch=main"]);
  git(targetDir, ["add", "."]);
  git(targetDir, ["commit", "--quiet", "-m", "initial"]);
  const baseSha = git(targetDir, ["rev-parse", "HEAD"]);
  const artifactDir = join(tempDir, "artifacts");
  const sessionDir = join(tempDir, "sessions");
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await server.close().catch(() => undefined);
    await github.close().catch(() => undefined);
    await db.cleanup().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);
  return { db, server, github, tempDir, targetDir, baseSha, artifactDir, sessionDir, cleanup };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type CommandInput = DistributiveOmit<BrowserCommand, "protocolVersion" | "commandId">;

interface OperatorSocket {
  events: BridgeEvent[];
  ws: WebSocket;
  send(command: CommandInput, commandId: string): void;
  waitFor(
    predicate: (event: BridgeEvent) => boolean,
    timeoutMs?: number,
  ): Promise<BridgeEvent>;
  close(): Promise<void>;
}

let commandCounter = 0;
function nextCommandId(prefix = "op"): string {
  commandCounter += 1;
  return `${prefix}-${commandCounter}`;
}

async function connectOperator(
  harness: FactoryHarness,
  runId: string,
  onEvent?: (event: BridgeEvent) => void,
): Promise<OperatorSocket> {
  const ws = new WebSocket(
    `${harness.server.wsUrl}?runId=${encodeURIComponent(runId)}`,
    { headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` } },
  );
  const events: BridgeEvent[] = [];
  const waiters = new Set<{
    predicate: (event: BridgeEvent) => boolean;
    resolve: (event: BridgeEvent) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  ws.on("message", (data) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString());
    } catch {
      return;
    }
    const event = parsed as BridgeEvent;
    events.push(event);
    onEvent?.(event);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(event)) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.resolve(event);
      }
    }
  });
  await new Promise<void>((resolveOpen, reject) => {
    ws.once("open", () => resolveOpen());
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
  const closed = new Promise<void>((resolveClose) => ws.once("close", () => resolveClose()));
  const client: OperatorSocket = {
    events,
    ws,
    send(command, commandId) {
      ws.send(
        JSON.stringify({
          ...command,
          protocolVersion: PROTOCOL_VERSION,
          commandId,
        }),
      );
    },
    waitFor(predicate, timeoutMs = 15_000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<BridgeEvent>((resolveEvent, reject) => {
        const waiter = {
          predicate,
          resolve: resolveEvent,
          reject,
          timer: setTimeout(() => {
            waiters.delete(waiter);
            reject(
              new Error(
                `Timed out waiting for operator event. Saw: ${events
                  .slice(-10)
                  .map((event) => `${event.sequence}:${event.type}`)
                  .join(",")}`,
              ),
            );
          }, timeoutMs),
        };
        waiters.add(waiter);
      });
    },
    async close() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
      await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 300))]);
    },
  };
  cleanups.push(() => client.close());
  await client.waitFor((event) => event.type === "connection_state");
  const resumeId = nextCommandId("resume");
  client.send({ type: "resume", afterSequence: 0 }, resumeId);
  await client.waitFor(
    (event) =>
      event.type === "command_ack" && event.payload.commandId === resumeId,
  );
  return client;
}

function createRemoteRunner(
  harness: FactoryHarness,
  input: {
    controlPlaneRunId: string;
    githubRunId: number;
    objective: string;
    bridgeConfig?: ReturnType<typeof createBridgeConfig>;
    sessionDir?: string;
    artifactDir?: string;
  },
): RemoteRunner {
  const bridgeConfig =
    input.bridgeConfig ??
    createBridgeConfig(
      {
        cwd: harness.targetDir,
        piBin: fakePi,
        sessionDir: input.sessionDir ?? harness.sessionDir,
        extensions: [dialogExtension, companionExtension],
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
      controlPlaneUrl: harness.server.url,
      controlPlaneRunId: input.controlPlaneRunId,
      repositoryOwner: "acme",
      repositoryName: "target",
      repositoryId: 42,
      githubRunId: input.githubRunId,
      githubRunAttempt: 1,
      ref: "main",
      sha: harness.baseSha,
      target: harness.targetDir,
      objective: input.objective,
      model: "fake-model",
      executionMode: "inline",
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      artifactDir: input.artifactDir ?? harness.artifactDir,
      inactivityTimeoutMs: 0,
      finalAckTimeoutMs: 2_000,
      settleTimeoutMs: 2_000,
      heartbeatIntervalMs: 5_000,
      reconnectBaseDelayMs: 30,
      reconnectMaxDelayMs: 100,
      finishPublishEnabled: true,
    },
    { CONTROL_PLANE_RUNNER_TOKEN: DEV_RUNNER_TOKEN },
    ROOT,
  );
  const runner = new RemoteRunner({
    bridgeConfig,
    remoteConfig,
    env: {},
    onLog: () => undefined,
  });
  cleanups.push(async () => {
    await Promise.race([
      runner.cancel("test cleanup").catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
    ]);
  });
  return runner;
}

async function dispatchFactoryRun(
  harness: FactoryHarness,
  input: { objective: string; idempotencyKey: string },
): Promise<{ runId: string; run: Record<string, unknown> }> {
  const response = await fetchJson<{
    run: Record<string, unknown> & { id: string };
    dispatch: { state: string; idempotentReplay: boolean };
  }>(`${harness.server.url}/api/runs`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${DEV_OPERATOR_TOKEN}`,
      "Content-Type": "application/json",
      "Idempotency-Key": input.idempotencyKey,
    },
    body: JSON.stringify({
      repository: "acme/target",
      targetRef: "main",
      objective: input.objective,
      model: "fake-model",
      executionMode: "inline",
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
    }),
  });
  expect(response.status).toBe(202);
  return { runId: response.body.run.id, run: response.body.run };
}

function attachDialogResponder(operator: OperatorSocket): string[] {
  const answered: string[] = [];
  let busy = false;
  const respond = (event: BridgeEvent): void => {
    if (event.type !== "extension_ui_request") return;
    if (event.payload.method !== "select") return;
    const title = event.payload.title ?? "";
    let value: string | null = null;
    if (title.startsWith("Design approval")) value = "Approve design";
    else if (title.startsWith("Plan approval")) value = "Approve plan";
    else if (title.startsWith("Finish approval")) value = "Keep branch (no push)";
    if (value === null) return;
    busy = true;
    answered.push(title);
    operator.send(
      {
        type: "dialog_response",
        requestId: event.payload.requestId,
        response: { value },
      },
      nextCommandId("dialog"),
    );
    busy = false;
    void busy;
  };
  operator.events.forEach(respond);
  operator.ws.on("message", (data) => {
    try {
      const parsed = JSON.parse(data.toString()) as BridgeEvent;
      respond(parsed);
    } catch {
      // Ignore.
    }
  });
  return answered;
}

describe("automatic factory_v1 dispatch and runner end-to-end", () => {
  it("bootstraps once, records durable approvals, completes keep_branch finish, and preserves durable orchestration", async () => {
    const harness = await createHarness();
    const invalidStart = await fetchJson<{ error: string }>(
      `${harness.server.url}/api/runs`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${DEV_OPERATOR_TOKEN}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "factory-invalid-1",
        },
        body: JSON.stringify({
          repository: "acme/target",
          targetRef: "main",
          objective: "invalid policy",
          startMode: "always",
        }),
      },
    );
    expect(invalidStart.status).toBe(400);
    const invalidJiraField = await fetchJson<{ error: string }>(
      `${harness.server.url}/api/runs`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${DEV_OPERATOR_TOKEN}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "factory-invalid-2",
        },
        body: JSON.stringify({
          repository: "acme/target",
          targetRef: "main",
          objective: "invalid jira field",
          jiraIssueKey: "DEMO-1",
        }),
      },
    );
    expect(invalidJiraField.status).toBe(400);
    const { runId, run } = await dispatchFactoryRun(harness, {
      objective: "factory:keep",
      idempotencyKey: "factory-success-1",
    });
    expect(run).toMatchObject({
      status: "queued",
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      bootstrapState: "pending",
    });
    expect(harness.github.dispatchRequests).toHaveLength(1);
    expect(harness.github.dispatchRequests[0]).toMatchObject({
      owner: "acme",
      name: "target",
      workflow: "superpowers-agent.yml",
      ref: "main",
      inputs: {
        target_ref: "main",
        objective: "factory:keep",
        model: "fake-model",
        execution_mode: "inline",
        start_mode: "automatic",
        supervision_policy: "factory_v1",
        control_plane_run_id: runId,
      },
    });
    // Before runner correlation/registration no bootstrap commands exist.
    const beforeCommands = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM commands WHERE run_id = $1",
      [runId],
    );
    expect(beforeCommands.rows[0]?.count).toBe("0");

    const operator = await connectOperator(harness, runId);
    // Operator reconnect/connect before runner registration must not bootstrap.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(
      (
        await harness.db.pool.query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM commands WHERE run_id = $1",
          [runId],
        )
      ).rows[0]?.count,
    ).toBe("0");
    const answered = attachDialogResponder(operator);

    const runner = createRemoteRunner(harness, {
      controlPlaneRunId: runId,
      githubRunId: 8101,
      objective: "factory:keep",
    });
    runner.start();
    await waitForCondition(() => runner.currentRunId === runId, 12_000, "runner registration");
    await waitForCondition(
      () => harness.server.registry.getRunner(runId) !== undefined,
      12_000,
      "runner connected",
    );
    await operator.waitFor(
      (event) =>
        event.type === "workflow_report" &&
        event.payload.reportType === "phase" &&
        event.payload.phase === "complete",
      20_000,
    );
    await operator.waitFor(
      (event) => event.type === "agent_settled" && event.payload.aborted === false,
      20_000,
    );
    await waitForCondition(async () => {
      const detail = await fetchJson<{
        run: { factoryState: string; bootstrapState: string };
      }>(`${harness.server.url}/api/runs/${runId}`, {
        headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
      });
      return detail.body.run.bootstrapState === "prompt_accepted" &&
        detail.body.run.factoryState === "ready_for_finish";
    }, 12_000, "factory ready_for_finish");
    expect(answered).toEqual([
      "Design approval: Approve factory design",
      "Plan approval: Approve factory plan",
      "Finish approval: Approve finish action",
    ]);

    // Automatic bootstrap produced exactly one start and one objective prompt.
    const commands = await harness.db.pool.query<{
      command_id: string;
      command_type: string;
      sender_type: string;
      state: string;
      request: { type: string; message?: string };
    }>(
      `SELECT command_id, command_type, sender_type, state, request FROM commands
       WHERE run_id = $1 AND sender_type = 'system' ORDER BY created_at ASC`,
      [runId],
    );
    expect(commands.rows).toHaveLength(2);
    expect(commands.rows[0]).toMatchObject({
      command_type: "start",
      sender_type: "system",
      state: "completed",
    });
    expect(commands.rows[1]).toMatchObject({
      command_type: "prompt",
      sender_type: "system",
      state: "completed",
      request: { type: "prompt", message: "factory:keep" },
    });
    const userPromptEvents = operator.events.filter(
      (event) =>
        event.type === "message_completed" &&
        event.payload.role === "user" &&
        event.payload.text === "factory:keep",
    );
    expect(userPromptEvents).toHaveLength(1);

    const detail = await fetchJson<{
      run: {
        id: string;
        status: string;
        bootstrapState: string;
        factoryState: string;
        orchestration: {
          startMode: string;
          supervisionPolicy: string;
          bootstrapState: string;
          bootstrapStartCommandId: string | null;
          bootstrapPromptCommandId: string | null;
          factoryState: string;
          gates: {
            bootstrap: string;
            designApproval: string;
            planApproval: string;
            execution: string;
            review: string;
            verification: string;
            finish: string;
            finishOption: string | null;
            publication: string;
          };
          approvals: Array<{
            kind: string;
            outcome: string;
            approved: boolean;
            selectedChoice: string | null;
            actorLogin: string | null;
            actorRole: string | null;
            dialogRequestId: string | null;
            candidateRevision: string | null;
          }>;
        };
      };
    }>(`${harness.server.url}/api/runs/${runId}`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(detail.body.run).toMatchObject({
      status: "ready",
      bootstrapState: "prompt_accepted",
      factoryState: "ready_for_finish",
    });
    expect(detail.body.run.orchestration).toMatchObject({
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      bootstrapState: "prompt_accepted",
      bootstrapStartCommandId: `bootstrap:start:${runId}`,
      bootstrapPromptCommandId: `bootstrap:prompt:${runId}`,
      factoryState: "ready_for_finish",
      gates: {
        bootstrap: "satisfied",
        designApproval: "approved",
        planApproval: "approved",
        execution: "completed",
        review: "completed",
        verification: "passed",
        finish: "selected",
        finishOption: "keep_branch",
        publication: "not_required",
      },
    });
    expect(detail.body.run.orchestration.approvals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "design",
          outcome: "approved",
          approved: true,
          selectedChoice: "Approve design",
          actorLogin: "dev-operator",
          actorRole: "admin",
        }),
        expect.objectContaining({
          kind: "plan",
          outcome: "approved",
          approved: true,
          selectedChoice: "Approve plan",
        }),
        expect.objectContaining({
          kind: "finish",
          outcome: "answered",
          approved: false,
          selectedChoice: "Keep branch (no push)",
          actorLogin: "dev-operator",
          actorRole: "admin",
        }),
      ]),
    );

    operator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    const finalized = await operator.waitFor(
      (event) => event.type === "run_finalized",
      20_000,
    );
    expect(finalized).toMatchObject({
      type: "run_finalized",
      payload: {
        status: "completed",
        reason: "normal_completion",
        finishOption: "keep_branch",
        pullRequest: null,
      },
    });
    const result = await Promise.race([
      runner.stopped,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("runner did not exit")), 15_000),
      ),
    ]);
    expect(result.exitCode).toBe(0);
    const finalDetail = await fetchJson<{
      run: {
        status: string;
        result: { finishOption?: string | null; reason: string };
        orchestration: { factoryState: string; gates: { finishOption: string } };
      };
    }>(`${harness.server.url}/api/runs/${runId}`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(finalDetail.body.run.status).toBe("completed");
    expect(finalDetail.body.run.result).toMatchObject({
      reason: "normal_completion",
      finishOption: "keep_branch",
    });
    expect(finalDetail.body.run.orchestration).toMatchObject({
      factoryState: "completed",
      gates: { finishOption: "keep_branch" },
    });
  }, 60_000);

  it("completes after an observed database-configured test retry and a named report", async () => {
    const harness = await createHarness();
    const objective = "factory:retry-verification";
    const { runId } = await dispatchFactoryRun(harness, { objective, idempotencyKey: "factory-retry" });
    const operator = await connectOperator(harness, runId);
    attachDialogResponder(operator);
    const runner = createRemoteRunner(harness, { controlPlaneRunId: runId, githubRunId: 8102, objective });
    runner.start();
    await operator.waitFor((event) => event.type === "agent_settled");
    const checks = operator.events.flatMap((event) =>
      event.type === "workflow_report" && event.payload.reportType === "verification"
        ? [event.payload] : [],
    );
    expect(checks).toMatchObject([
      { command: "pnpm test", source: "observed", outcome: "failed", suite: null },
      { command: "pnpm test", source: "observed", outcome: "passed", suite: null },
      { command: "pnpm test", source: "reported", outcome: "passed", suite: "unit-and-ops-tests" },
    ]);
    expect(JSON.stringify(operator.events)).not.toContain("db-retry-canary");
    operator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    expect(await operator.waitFor((event) => event.type === "run_finalized")).toMatchObject({
      payload: { status: "completed", reason: "normal_completion" },
    });
    expect((await runner.stopped).exitCode).toBe(0);
    expect(await harness.server.orchestrationRepo.snapshot(runId)).toMatchObject({
      factoryState: "completed",
      gates: { verification: "passed" },
      verificationFailures: [],
      verificationException: null,
    });
  });

  it("returns workflow_incomplete for unmet verification and keeps an authorized exception visibly distinct", async () => {
    const harness = await createHarness();
    const incomplete = await dispatchFactoryRun(harness, {
      objective: "factory:bad-verification",
      idempotencyKey: "factory-incomplete-1",
    });
    const operator = await connectOperator(harness, incomplete.runId);
    const incompleteAnswers = attachDialogResponder(operator);
    const incompleteRunner = createRemoteRunner(harness, {
      controlPlaneRunId: incomplete.runId,
      githubRunId: 8201,
      objective: "factory:bad-verification",
    });
    incompleteRunner.start();
    await waitForCondition(
      () => incompleteRunner.currentRunId === incomplete.runId,
      12_000,
      "incomplete runner registration",
    );
    await operator.waitFor(
      (event) => event.type === "agent_settled" && event.payload.aborted === false,
      20_000,
    );
    await waitForCondition(async () => {
      const detail = await fetchJson<{ run: { factoryState: string } }>(
        `${harness.server.url}/api/runs/${incomplete.runId}`,
        { headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` } },
      );
      return detail.body.run.factoryState === "waiting_for_human_input";
    }, 12_000, "incomplete run settled waiting for human");
    const preFinal = await fetchJson<{
      run: {
        orchestration: {
          gates: { verification: string };
          verificationFailures: string[];
        };
      };
    }>(`${harness.server.url}/api/runs/${incomplete.runId}`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(preFinal.body.run.orchestration.gates.verification).toBe("failed");
    expect(incompleteAnswers.some((title) => title.startsWith("Finish approval"))).toBe(false);
    expect(preFinal.body.run.orchestration.verificationFailures).toContain(
      "node --test failing.test.mjs",
    );

    operator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    const failedFinal = await operator.waitFor(
      (event) => event.type === "run_finalized",
      20_000,
    );
    expect(failedFinal).toMatchObject({
      type: "run_finalized",
      payload: { status: "failed", reason: "workflow_incomplete" },
    });
    const incompleteResult = await Promise.race([
      incompleteRunner.stopped,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("incomplete runner did not exit")), 15_000),
      ),
    ]);
    expect(incompleteResult.exitCode).toBe(1);

    // Authorized verification exception remains visibly distinct and allows a
    // clean factory finish even when no passing verification was reported.
    const exceptionRun = await dispatchFactoryRun(harness, {
      objective: "factory:no-verification",
      idempotencyKey: "factory-exception-1",
    });
    const exceptionOperator = await connectOperator(harness, exceptionRun.runId);
    const exceptionAnswers = attachDialogResponder(exceptionOperator);
    const exceptionRunner = createRemoteRunner(harness, {
      controlPlaneRunId: exceptionRun.runId,
      githubRunId: 8202,
      objective: "factory:no-verification",
      sessionDir: join(harness.tempDir, "sessions-exception"),
      artifactDir: join(harness.tempDir, "artifacts-exception"),
    });
    exceptionRunner.start();
    await waitForCondition(
      () => exceptionRunner.currentRunId === exceptionRun.runId,
      12_000,
      "exception runner registration",
    );
    const firstSettle = await exceptionOperator.waitFor(
      (event) => event.type === "agent_settled" && event.payload.aborted === false,
      20_000,
    );
    expect(exceptionAnswers.some((title) => title.startsWith("Finish approval"))).toBe(false);
    const exceptionResponse = await fetchJson<{
      run: {
        orchestration: {
          gates: { verification: string };
          verificationException: { reason: string; actorRole: string | null } | null;
        };
      };
    }>(`${harness.server.url}/api/runs/${exceptionRun.runId}/verification-exception`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${DEV_OPERATOR_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ reason: "Authorized integration-test verification exception" }),
    });
    expect(exceptionResponse.status).toBe(200);
    expect(exceptionResponse.body.run.orchestration.gates.verification).toBe("exception");
    expect(exceptionResponse.body.run.orchestration.verificationException).toMatchObject({
      reason: "Authorized integration-test verification exception",
      actorRole: "admin",
    });
    await waitForCondition(async () => {
      const detail = await fetchJson<{ run: { factoryState: string } }>(
        `${harness.server.url}/api/runs/${exceptionRun.runId}`,
        { headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` } },
      );
      return detail.body.run.factoryState === "ready_for_finish";
    }, 12_000, "exception run ready");
    // The exception only clears verification. A fresh, explicit finish decision is still required.
    exceptionOperator.send({ type: "prompt", message: "factory:retry-finish" }, nextCommandId("retry"));
    await exceptionOperator.waitFor((event) => event.type === "agent_settled" && event.sequence > firstSettle.sequence);
    expect(exceptionAnswers.filter((title) => title.startsWith("Finish approval"))).toHaveLength(1);
    exceptionOperator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    const exceptionFinal = await exceptionOperator.waitFor(
      (event) => event.type === "run_finalized",
      20_000,
    );
    expect(exceptionFinal).toMatchObject({
      type: "run_finalized",
      payload: {
        status: "completed",
        reason: "normal_completion",
        finishOption: "keep_branch",
      },
    });
    const exceptionResult = await Promise.race([
      exceptionRunner.stopped,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("exception runner did not exit")), 15_000),
      ),
    ]);
    expect(exceptionResult.exitCode).toBe(0);
    const exceptionDetail = await fetchJson<{
      run: {
        status: string;
        orchestration: {
          factoryState: string;
          gates: { verification: string; finishOption: string };
          verificationException: { reason: string } | null;
        };
      };
    }>(`${harness.server.url}/api/runs/${exceptionRun.runId}`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(exceptionDetail.body.run.status).toBe("completed");
    expect(exceptionDetail.body.run.orchestration).toMatchObject({
      factoryState: "completed",
      gates: { verification: "exception", finishOption: "keep_branch" },
      verificationException: { reason: "Authorized integration-test verification exception" },
    });
  }, 90_000);
});
