import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
  buildWorkflowProjection,
  capturePublicationCandidate,
  createPublicationBundle,
  createBridgeConfig,
  createRemoteConfig,
} from "@agent-actions-console/runner-bridge";
import { createTestDatabase, type TestDatabase } from "../../apps/control-plane/test/db-helper.js";
import { FakeGitHubServer, sendGitHubFeedback } from "../fixtures/fake-github.js";
import { generateTestRsaKeyPair } from "../../apps/control-plane/test/security/fixtures.js";
import { DEV_OPERATOR_TOKEN, DEV_RUNNER_TOKEN, fetchJson, waitForCondition } from "./phase4-helpers.js";

const ROOT = resolve(import.meta.dirname, "../..");
const fakePi = join(ROOT, "tests/fixtures/fake-pi.ts");
const targetRepo = join(ROOT, "tests/fixtures/target-repo");
const feedbackSecret = "dedicated-iteration-test-secret-012345";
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

interface PublicationIntegrationHarness {
  db: TestDatabase;
  server: ControlPlaneServer;
  github: FakeGitHubServer;
  tempDir: string;
  targetDir: string;
  bareRemote: string;
  baseSha: string;
  headSha: string;
  artifactDir: string;
  sessionDir: string;
}

async function createIntegrationHarness(feedback = false): Promise<PublicationIntegrationHarness> {
  const db = await createTestDatabase();
  const tempDir = mkdtempSync(join(tmpdir(), "aac-pub-int-"));
  const dispatchKeys = generateTestRsaKeyPair("integration-dispatch-key");
  const publisherKeys = generateTestRsaKeyPair("integration-publisher-key");
  const github = new FakeGitHubServer({
    appPublicKeyPem: dispatchKeys.publicKeyPem,
    publisherAppId: "54321",
    publisherAppPublicKeyPem: publisherKeys.publicKeyPem,
  });
  await github.listen();
  github.setRepositoryInfo("acme", "target", { id: 42, fork: false });

  const targetDir = join(tempDir, "target");
  cpSync(targetRepo, targetDir, { recursive: true });
  git(targetDir, ["init", "--quiet", "--initial-branch=main"]);
  git(targetDir, ["remote", "add", "origin", "https://github.com/acme/target.git"]);
  git(targetDir, ["add", "."]);
  git(targetDir, ["commit", "--quiet", "-m", "initial"]);
  const baseSha = git(targetDir, ["rev-parse", "HEAD"]);
  git(targetDir, ["checkout", "--quiet", "-b", "feature/demo"]);
  writeFileSync(join(targetDir, "feature.txt"), "integration publication feature\n");
  git(targetDir, ["add", "."]);
  git(targetDir, ["commit", "--quiet", "-m", "feature candidate"]);
  const headSha = git(targetDir, ["rev-parse", "HEAD"]);

  const bareRemote = join(tempDir, "remote.git");
  git(tempDir, ["init", "--bare", "--quiet", bareRemote]);
  git(targetDir, ["push", "--quiet", bareRemote, "main:refs/heads/main"]);
  github.setGitRepo("acme", "target", bareRemote);

  const configOverrides: Partial<ControlPlaneConfigInput> = {
    databaseUrl: db.url,
    operatorToken: DEV_OPERATOR_TOKEN,
    runnerToken: DEV_RUNNER_TOKEN,
    host: "127.0.0.1",
    port: 0,
    heartbeatIntervalMs: 15_000,
    runnerOfflineTimeoutMs: 30_000,
    allowedRepositories: [{ owner: "acme", name: "target", id: 42 }],
    allowedModels: ["fake-model"],
    githubApp: {
      appId: "12345",
      privateKeyPem: dispatchKeys.privateKeyPem,
      apiBaseUrl: github.url,
    },
    githubPublisher: {
      appId: "54321",
      privateKeyPem: publisherKeys.privateKeyPem,
      apiBaseUrl: github.url,
    },
    publishingEnabled: true,
    ...(feedback ? {
      githubFeedback: {
        repositories: ["acme/target=42"], webhookSecret: feedbackSecret,
        ciRepositories: ["acme/target=42"], ciAppId: 200,
      },
    } : {}),
    publisherConcurrency: 1,
    publisherLeaseMs: 500,
    publisherTimeoutMs: 60_000,
    publisherMaxAttempts: 3,
    artifactStoreDir: join(tempDir, "artifact-store"),
    artifactEncryptionKey: randomBytes(32).toString("base64"),
    dispatchTimeoutMs: 5_000,
    maxRunsPerRepository: 10,
    maxDispatchesPerUserPerHour: 50,
  };
  const config = createControlPlaneConfig(configOverrides, ROOT);
  const server = new ControlPlaneServer({
    config,
    pool: db.pool,
    publisherRemoteUrlFor: () => bareRemote,
  });
  await server.listen();
  const artifactDir = join(tempDir, "artifacts");
  const sessionDir = join(tempDir, "sessions");
  const cleanup = async (): Promise<void> => {
    await server.close().catch(() => undefined);
    await github.close().catch(() => undefined);
    await db.cleanup().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);
  return {
    db,
    server,
    github,
    tempDir,
    targetDir,
    bareRemote,
    baseSha,
    headSha,
    artifactDir,
    sessionDir,
  };
}

function createRunner(
  harness: PublicationIntegrationHarness,
  input: { controlPlaneRunId: string; githubRunId: number; objective: string; ref?: string; resume?: boolean },
): RemoteRunner {
  const bridgeConfig = createBridgeConfig(
    {
      cwd: harness.targetDir,
      piBin: fakePi,
      sessionDir: harness.sessionDir,
      extensions: [join(ROOT, "packages/pi-extension/src/index.ts")],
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
      ref: input.ref ?? (input.resume ? harness.baseSha : "main"),
      sha: harness.baseSha,
      target: harness.targetDir,
      objective: input.objective,
      model: "fake-model",
      executionMode: "inline",
      startMode: input.resume ? "manual" : "automatic",
      supervisionPolicy: "factory_v1",
      artifactDir: harness.artifactDir,
      inactivityTimeoutMs: 0,
      finalAckTimeoutMs: 2_000,
      settleTimeoutMs: 2_000,
      publicationWaitTimeoutMs: 60_000,
      heartbeatIntervalMs: 5_000,
      reconnectBaseDelayMs: 30,
      reconnectMaxDelayMs: 100,
      // Deliberately leave remote finishPublishEnabled false: hosted control-plane
      // publication policy must drive the capability, not the runner config alone.
    },
    { CONTROL_PLANE_RUNNER_TOKEN: DEV_RUNNER_TOKEN },
    ROOT,
  );
  const runner = new RemoteRunner({ bridgeConfig, remoteConfig, env: {}, onLog: () => undefined });
  cleanups.push(async () => {
    await Promise.race([
      runner.cancel("test cleanup").catch(() => undefined),
      new Promise<void>((resolveCancel) => setTimeout(resolveCancel, 1_500)),
    ]);
  });
  return runner;
}

async function dispatchFactoryRun(
  harness: PublicationIntegrationHarness,
  input: { objective: string; idempotencyKey: string; targetRef?: string },
): Promise<string> {
  const response = await fetchJson<{ run: { id: string } }>(
    `${harness.server.url}/api/runs`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${DEV_OPERATOR_TOKEN}`,
        "Content-Type": "application/json",
        "Idempotency-Key": input.idempotencyKey,
      },
      body: JSON.stringify({
        repository: "acme/target",
        targetRef: input.targetRef ?? "main",
        objective: input.objective,
        model: "fake-model",
        executionMode: "inline",
        startMode: "automatic",
        supervisionPolicy: "factory_v1",
      }),
    },
  );
  expect(response.status).toBe(202);
  return response.body.run.id;
}

type CommandInput = {
  [K in BrowserCommand["type"]]: Omit<Extract<BrowserCommand, { type: K }>, "protocolVersion" | "commandId">;
}[BrowserCommand["type"]];

interface OperatorSocket {
  events: BridgeEvent[];
  ws: WebSocket;
  send(command: CommandInput, commandId: string): void;
  waitFor(predicate: (event: BridgeEvent) => boolean, timeoutMs?: number): Promise<BridgeEvent>;
  close(): Promise<void>;
}

let commandCounter = 0;
function nextCommandId(prefix = "op"): string {
  commandCounter += 1;
  return `${prefix}-${commandCounter}`;
}

async function connectOperator(
  harness: PublicationIntegrationHarness,
  runId: string,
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
    waitFor(predicate, timeoutMs = 60_000) {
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
                  .slice(-8)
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
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      await Promise.race([closed, new Promise<void>((resolveWait) => setTimeout(resolveWait, 300))]);
    },
  };
  cleanups.push(() => client.close());
  await client.waitFor((event) => event.type === "connection_state");
  const resumeId = nextCommandId("resume");
  client.send({ type: "resume", afterSequence: 0 }, resumeId);
  await client.waitFor(
    (event) => event.type === "command_ack" && event.payload.commandId === resumeId,
  );
  return client;
}

async function attachApprovalResponder(
  harness: PublicationIntegrationHarness,
  operator: OperatorSocket,
  runId: string,
  options: { finishChoice: "push_pr" | "keep_branch" },
): Promise<void> {
  const answered = new Set<string>();
  const respond = (event: BridgeEvent): void => {
    if (event.type !== "extension_ui_request") return;
    if (event.payload.method !== "select") return;
    const requestId = event.payload.requestId;
    if (answered.has(requestId)) return;
    const title = event.payload.title ?? "";
    if (title.startsWith("Design approval")) {
      answered.add(requestId);
      operator.send(
        { type: "dialog_response", requestId, response: { value: "Approve design" } },
        nextCommandId("dialog"),
      );
      return;
    }
    if (title.startsWith("Plan approval")) {
      answered.add(requestId);
      operator.send(
        { type: "dialog_response", requestId, response: { value: "Approve plan" } },
        nextCommandId("dialog"),
      );
      return;
    }
    if (title.startsWith("Finish approval")) {
      answered.add(requestId);
      void (async () => {
        const publication = await waitForPublication(harness, runId, "awaiting_approval");
        if (options.finishChoice === "keep_branch") {
          operator.send(
            {
              type: "dialog_response",
              requestId,
              response: { value: "Keep branch (no push)" },
            },
            nextCommandId("dialog"),
          );
          return;
        }
        if (
          publication === null ||
          publication.requestId === undefined ||
          publication.candidateHash === null
        ) {
          return;
        }
        operator.send(
          {
            type: "dialog_response",
            requestId,
            response: { value: "Push branch and create pull request" },
            publicationRequestId: String(publication.requestId),
            candidateHash: String(publication.candidateHash),
          },
          nextCommandId("dialog"),
        );
      })();
    }
  };
  operator.events.forEach(respond);
  operator.ws.on("message", (data) => {
    try {
      respond(JSON.parse(data.toString()) as BridgeEvent);
    } catch {
      // Ignore malformed test frames.
    }
  });
}

async function waitForPublication(
  harness: PublicationIntegrationHarness,
  runId: string,
  state: string,
): Promise<Record<string, unknown> | null> {
  let result: Record<string, unknown> | null = null;
  await waitForCondition(
    async () => {
      const response = await fetchJson<{ run: { publication?: Record<string, unknown> | null } }>(
        `${harness.server.url}/api/runs/${runId}`,
        { headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` } },
      );
      const publication = response.body.run.publication ?? null;
      if (publication !== null && publication.state === state) {
        result = publication;
        return true;
      }
      return false;
    },
    60_000,
    `publication state ${state}`,
  );
  return result;
}

describe("secure hosted GitHub PR publication end-to-end", () => {
  it("restores a blocked factory checkpoint at its pinned SHA and publishes to the original branch only after fresh approvals", async () => {
    const harness = await createIntegrationHarness();
    const objective = "factory:bad-verification factory:no-finish";
    const targetRef = "refs/heads/release/1";
    git(harness.bareRemote, ["update-ref", targetRef, harness.baseSha]);
    const sourceId = await dispatchFactoryRun(harness, { objective, targetRef, idempotencyKey: "checkpoint-source" });
    const source = await connectOperator(harness, sourceId);
    await attachApprovalResponder(harness, source, sourceId, { finishChoice: "push_pr" });
    const original = createRunner(harness, { controlPlaneRunId: sourceId, githubRunId: 9010, objective, ref: targetRef });
    original.start();
    await source.waitFor((event) => event.type === "agent_settled", 20_000);
    await waitForCondition(async () => {
      const snapshot = await harness.server.orchestrationRepo.snapshot(sourceId);
      return snapshot?.factoryState === "waiting_for_human_input" && snapshot.gates.verification === "failed";
    }, 5_000, "idle verification failure");
    const summary = await fetchJson<{ runs: unknown[] }>(`${harness.server.url}/api/runs`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(summary.body.runs).toContainEqual(expect.objectContaining({
      id: sourceId, verificationState: "failed", factoryStateReason: "workflow_incomplete: verification, finish",
    }));
    expect(await harness.server.publications.snapshotForRun(sourceId)).toBeNull();
    source.send({ type: "checkpoint" }, nextCommandId("checkpoint"));
    expect(await source.waitFor((event) => event.type === "run_finalized", 20_000)).toMatchObject({
      payload: { status: "checkpointed" },
    });
    expect((await original.stopped).exitCode).toBe(0);

    const resume = (key: string, overrides: Record<string, unknown> = {}) =>
      fetchJson<{ run: { id: string }; dispatch: { idempotentReplay: boolean } }>(`${harness.server.url}/api/runs`, {
        method: "POST",
        headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}`, "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ repository: "acme/target", resumeFromRunId: sourceId, ...overrides }),
      });
    expect((await resume("downgrade", { supervisionPolicy: "legacy" })).status).toBe(400);
    expect((await resume("redirect", { targetRef: "main" })).status).toBe(400);
    expect((await resume("spoof-base", { publicationBaseRef: "refs/heads/other" })).status).toBe(400);
    const attempts = await Promise.all(["resume-a", "resume-b"].map(async (key) => ({ key, response: await resume(key) })));
    expect(attempts.map(({ response }) => response.status).sort()).toEqual([202, 409]);
    const { key, response } = attempts.find(({ response }) => response.status === 202)!;
    const runId = response.body.run.id;
    expect(response.body.run).toMatchObject({
      ref: harness.baseSha, sha: harness.baseSha,
      orchestration: {
        supervisionPolicy: "factory_v1", bootstrapState: "skipped_resume", approvals: [], verificationException: null,
      },
    });
    expect((await resume(key, { supervisionPolicy: "factory_v1" })).body)
      .toMatchObject({ run: { id: runId }, dispatch: { idempotentReplay: true } });
    expect(harness.github.dispatchRequests).toHaveLength(2);
    expect(harness.github.dispatchRequests[1]?.inputs).toMatchObject({
      target_ref: harness.baseSha, start_mode: "manual", supervision_policy: "factory_v1", resume_from_run_id: sourceId,
    });

    // Reject a moving checkout ref before binding the GitHub attempt or exposing the checkpoint.
    const wrongRef = createRunner(harness, { controlPlaneRunId: runId, githubRunId: 9020, objective, ref: targetRef, resume: true });
    wrongRef.start();
    expect((await wrongRef.stopped).exitCode).toBe(1);
    expect((await harness.server.runs.findById(runId))?.githubRunId).toBeNull();

    // The fresh checkout has no copy of feature/demo. Only the encrypted Git bundle contains it.
    const targetDir = join(harness.tempDir, "restore");
    git(harness.tempDir, ["clone", "--quiet", "--no-checkout", harness.bareRemote, targetDir]);
    git(targetDir, ["remote", "set-url", "origin", "https://github.com/acme/target.git"]);
    git(targetDir, ["checkout", "--quiet", "--detach", harness.baseSha]);
    const operator = await connectOperator(harness, runId);
    const runner = createRunner({
      ...harness, targetDir, sessionDir: join(harness.tempDir, "new-sessions"), artifactDir: join(harness.tempDir, "new-artifacts"),
    }, { controlPlaneRunId: runId, githubRunId: 9011, objective, resume: true });
    runner.start();
    await waitForCondition(() => runner.currentRunId === runId, 10_000, "resume registration");
    operator.send({ type: "start" }, nextCommandId("start"));
    await operator.waitFor((event) => event.type === "checkpoint_restored", 15_000);
    expect(git(targetDir, ["rev-parse", "HEAD"])).toBe(harness.headSha);
    expect(await harness.server.orchestrationRepo.snapshot(runId)).toMatchObject({
      approvals: [], gates: { bootstrap: "skipped_resume", designApproval: "none", planApproval: "none", finish: "none", verification: "none" },
    });
    expect(operator.events.some((event) => event.type === "message_completed" && event.payload.role === "user")).toBe(false);
    expect(await harness.server.publications.snapshotForRun(runId)).toBeNull();
    expect(harness.github.pullCreateRequests).toHaveLength(0);
    await attachApprovalResponder(harness, operator, runId, { finishChoice: "push_pr" });
    operator.send({ type: "prompt", message: "factory:push" }, nextCommandId("continue"));
    await operator.waitFor((event) => event.type === "agent_settled", 20_000);
    expect(await waitForPublication(harness, runId, "verified")).toMatchObject({
      receipt: { runId, baseRef: targetRef, baseSha: harness.baseSha, branch: "feature/demo", headSha: harness.headSha },
    });
    operator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    expect(await operator.waitFor((event) => event.type === "run_finalized")).toMatchObject({
      payload: { status: "completed", finishOption: "push_pr", publicationReceipt: { prNumber: 1 } },
    });
    expect((await runner.stopped).exitCode).toBe(0);
    expect(harness.github.pullCreateRequests).toHaveLength(1);
    expect((await harness.server.runs.findById(sourceId))?.status).toBe("checkpointed");
  }, 105_000);

  it("blocks a premature finish before candidate capture, then publishes once after the missing execution report", async () => {
    const harness = await createIntegrationHarness();
    const objective = "factory:active-execution";
    const runId = await dispatchFactoryRun(harness, { objective, idempotencyKey: "publication-retry-execution" });
    const operator = await connectOperator(harness, runId);
    await attachApprovalResponder(harness, operator, runId, { finishChoice: "push_pr" });
    const runner = createRunner(harness, { controlPlaneRunId: runId, githubRunId: 9005, objective });
    runner.start();
    const first = await operator.waitFor((event) => event.type === "agent_settled", 20_000);
    const dialogs = () => operator.events.flatMap((event) =>
      event.type === "extension_ui_request" && event.payload.title ? [event.payload.title] : [],
    );
    expect(dialogs()).toEqual(["Design approval: Approve factory design", "Plan approval: Approve factory plan"]);
    expect(operator.events.some((event) => event.type === "tool_end" &&
      event.payload.toolCallId === "tc-factory-finish" && String(event.payload.result).includes("missing:execution"))).toBe(true);
    expect(await harness.server.publications.snapshotForRun(runId)).toBeNull();
    expect(await harness.server.orchestrationRepo.snapshot(runId)).toMatchObject({
      gates: { execution: "pending", review: "completed", verification: "passed", finish: "none" },
    });
    expect(harness.github.pullCreateRequests).toHaveLength(0);

    operator.send({ type: "prompt", message: "factory:retry-finish factory:complete-execution" }, nextCommandId("retry"));
    await operator.waitFor((event) => event.type === "agent_settled" && event.sequence > first.sequence, 20_000);
    expect(dialogs().filter((title) => title.startsWith("Finish approval"))).toHaveLength(1);
    await waitForPublication(harness, runId, "verified");
    operator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    expect(await operator.waitFor((event) => event.type === "run_finalized")).toMatchObject({
      payload: { status: "completed", reason: "normal_completion", finishOption: "push_pr" },
    });
    expect((await runner.stopped).exitCode).toBe(0);
    expect(harness.github.pullCreateRequests).toHaveLength(1);
  }, 105_000);

  it("publishes one verified PR and advances that PR only after independent approval of a child", async () => {
    const harness = await createIntegrationHarness(true);
    const runId = await dispatchFactoryRun(harness, {
      objective: "factory:push",
      idempotencyKey: "publication-push-1",
    });
    const operator = await connectOperator(harness, runId);
    await attachApprovalResponder(harness, operator, runId, { finishChoice: "push_pr" });
    const runner = createRunner(harness, {
      controlPlaneRunId: runId,
      githubRunId: 9001,
      objective: "factory:push",
    });
    runner.start();
    await waitForCondition(() => runner.currentRunId === runId, 30_000, "runner registration");
    await operator.waitFor(
      (event) =>
        event.type === "workflow_report" &&
        event.payload.reportType === "phase" &&
        event.payload.phase === "complete",
      60_000,
    );
    await waitForCondition(async () => {
      const snapshot = await harness.server.publications.snapshotForRun(runId);
      return snapshot?.state === "verified";
    }, 60_000, "publication verified");

    const snapshot = await harness.server.publications.snapshotForRun(runId);
    expect(snapshot).toMatchObject({
      state: "verified",
      receipt: {
        runId,
        branch: "feature/demo",
        headSha: harness.headSha,
        baseSha: harness.baseSha,
        prNumber: 1,
        prUrl: "https://github.com/acme/target/pull/1",
        verificationSource: "github_api",
        prState: "open",
      },
    });
    expect(git(harness.bareRemote, ["rev-parse", "refs/heads/feature/demo"])).toBe(harness.headSha);
    expect(harness.github.pulls).toHaveLength(1);
    expect(harness.github.pullCreateRequests).toHaveLength(1);
    const publisherTokens = harness.github.installationTokenRequests.filter(
      (request) => request.appId === "54321",
    );
    expect(publisherTokens).toHaveLength(1);
    expect(publisherTokens[0]).toMatchObject({
      appId: "54321",
      permissions: { contents: "write", pull_requests: "write" },
    });
    expect(
      harness.github.installationTokenRequests.some((request) => request.appId === "12345"),
    ).toBe(true);

    operator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    const finalized = await operator.waitFor(
      (event) => event.type === "run_finalized",
      60_000,
    );
    expect(finalized).toMatchObject({
      type: "run_finalized",
      payload: {
        status: "completed",
        reason: "normal_completion",
        finishOption: "push_pr",
        branch: "feature/demo",
        commit: harness.headSha,
        pullRequest: {
          url: "https://github.com/acme/target/pull/1",
          number: 1,
          verified: true,
          source: "verified",
        },
        publicationReceipt: {
          runId,
          branch: "feature/demo",
          headSha: harness.headSha,
          candidateHash: snapshot?.candidateHash,
          prNumber: 1,
          prUrl: "https://github.com/acme/target/pull/1",
          verificationSource: "github_api",
        },
      },
    });
    const result = await Promise.race([
      runner.stopped,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("runner did not exit")), 30_000),
      ),
    ]);
    expect(result.exitCode).toBe(0);

    const persisted = (await harness.server.runs.findById(runId))!.result!;
    expect(persisted.publicationReceipt).not.toHaveProperty("revision");
    expect(persisted.artifacts.map(({ path }) => path).sort()).toEqual(["events.jsonl", "run-summary.json"]);
    for (const artifact of persisted.artifacts) {
      const data = readFileSync(join(harness.artifactDir, artifact.path));
      expect(artifact.bytes).toBe(data.byteLength);
      expect(artifact.sha256).toBe(createHash("sha256").update(data).digest("hex"));
    }

    const detail = await fetchJson<{
      run: {
        status: string;
        pullRequest: { url: string; number: number; verified?: boolean } | null;
        result: { finishOption?: string | null; publicationReceipt?: { prNumber: number } | null };
        orchestration: {
          factoryState: string;
          gates: { finishOption: string | null; publication: string };
        };
      };
    }>(`${harness.server.url}/api/runs/${runId}`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(detail.body.run.status).toBe("completed");
    expect(detail.body.run.pullRequest).toMatchObject({
      url: "https://github.com/acme/target/pull/1",
      number: 1,
      verified: true,
    });
    expect(detail.body.run.result).toMatchObject({
      finishOption: "push_pr",
      publicationReceipt: { prNumber: 1 },
    });
    expect(detail.body.run.orchestration).toMatchObject({
      factoryState: "completed",
      gates: { finishOption: "push_pr", publication: "verified" },
    });

    // No tokens/bundle bytes in durable events, audit, commands, or browser events.
    const dbRows = await Promise.all([
      harness.db.pool.query<{ payload: unknown }>("SELECT payload FROM run_events WHERE run_id = $1", [runId]),
      harness.db.pool.query<{ details: unknown }>("SELECT details FROM audit_log WHERE run_id = $1", [runId]),
      harness.db.pool.query<{ request: unknown }>("SELECT request FROM commands WHERE run_id = $1", [runId]),
    ]);
    for (const rows of dbRows) {
      const text = JSON.stringify(rows.rows);
      expect(text).not.toContain("inst-token-");
      expect(text).not.toContain("BEGIN PRIVATE KEY");
      expect(text).not.toContain("integration publication feature");
    }
    const operatorText = JSON.stringify(operator.events);
    expect(operatorText).not.toContain("inst-token-");
    expect(operatorText).not.toContain("integration publication feature");

    // Admit a fresh child, then drive its host-side handoff with new evidence.
    const { server, targetDir } = harness;
    const prior = (await server.publications.receiptForRun(runId))!;
    // Fail one automatic attempt per head, on either side of the manual update.
    // The second notification comes via Actions, not a replay of the first suite.
    const feedback = server.feedbackService!;
    await feedback.close();
    const failRepair = async (event: "check_suite" | "workflow_run", headSha: string, suiteId: number) => {
      const suite = { id: suiteId, head_sha: headSha, status: "completed", conclusion: "failure", app: { id: 200 } };
      const workflow = { ...suite, id: 404, check_suite_id: suiteId };
      const check = { ...suite, id: 405, name: "lint", output: { summary: `private-lint-output ${feedbackSecret}` } };
      const { github, db } = harness;
      github.setFeedbackResponse("acme", "target", `commits/${headSha}/check-runs`, { total_count: 1, check_runs: [check] });
      github.setFeedbackResponse("acme", "target", `check-suites/${suiteId}`, suite);
      github.setFeedbackResponse("acme", "target", "actions/runs/404", workflow);
      const before = github.dispatchRequests.length;
      expect((await sendGitHubFeedback(server.url, feedbackSecret, event, {
        repository: { id: 42, full_name: "acme/target" }, sender: { id: 99 }, action: "completed",
        [event]: event === "check_suite" ? suite : workflow,
      })).status).toBe(202);
      await feedback.tick();
      expect(github.dispatchRequests).toHaveLength(before + 1);
      const inputs = github.dispatchRequests.at(-1)!.inputs;
      expect(inputs.target_ref).toBe(headSha);
      expect(JSON.stringify([inputs, await server.audit.listRecent()])).not.toContain("private-lint-output");
      const repairId = inputs.control_plane_run_id!;
      const repair = await server.runs.findById(repairId);
      expect(repair?.objective).toContain("private-lint-output");
      expect(repair?.objective).not.toContain(feedbackSecret);
      await db.pool.query("UPDATE runs SET status='failed', ended_at=now() WHERE id=$1", [repairId]);
    };
    await failRepair("check_suite", prior.headSha, 401);
    const childId = await feedback.iterate(runId, {
      type: "operator", id: "123", login: "initiator",
    }, "publication-followup-1");
    const { followup } = await server.publications.policyForRun(childId);
    if (!followup) throw new Error("missing iteration target");
    const timestamp = new Date().toISOString();
    await harness.db.pool.query(
      `UPDATE runs SET status='runner_connecting', latest_workflow_projection=$2 WHERE id=$1`,
      [childId, {
        ...buildWorkflowProjection([]),
        phases: ["execution", "review"].map((phase) => ({ phase, status: "completed", summary: "done", source: "reported", updatedAt: timestamp })),
        verifications: [{ id: "delta", command: "node --test", suite: null, outcome: "passed", evidence: "pass",
          source: "observed", independentlyVerified: true, timestamp }],
      }],
    );
    await server.orchestrationRepo.update(childId, { bootstrapState: "prompt_accepted" });
    const child = (await server.runs.findById(childId))!;
    writeFileSync(join(targetDir, "fix.txt"), "review fix\n");
    git(targetDir, ["add", "fix.txt"]);
    git(targetDir, ["commit", "-qm", "fix review feedback"]);
    const candidate = await capturePublicationCandidate({
      cwd: targetDir, runId: childId, repository: prior.repository, baseRef: prior.baseRef, baseSha: prior.baseSha, followup,
    });
    expect(candidate.diff.files.map(({ path }) => path)).toEqual(["fix.txt"]);
    const { snapshot: request } = await server.publications.createCandidateForRun(child, { candidate, toolCallId: "fix" });
    const selectedChoice = "Update existing pull request";
    const approval = await server.orchestrationRepo.upsertApproval({
      runId: childId, kind: "finish", outcome: "approved", approved: true, selectedChoice,
      structuredApprovalId: "approval:fix", dialogRequestId: "finish-fix", toolCallId: "fix",
      actorId: "456", actorType: "operator", actorRole: "approver", actorLogin: "reviewer",
    });
    await server.publications.handleApprovalDecision(childId, approval, {
      protocolVersion: PROTOCOL_VERSION, commandId: nextCommandId(), type: "dialog_response", requestId: "finish-fix",
      response: { value: selectedChoice }, publicationRequestId: request.requestId, candidateHash: request.candidateHash!,
    });
    const bundle = await createPublicationBundle({ cwd: targetDir, candidate });
    await server.publications.storeBundle(child, request.requestId, {
      candidate, bundle: { bytes: bundle.bytes, sha256: bundle.sha256, data: bundle.data.toString("base64") },
    });
    await server.publications.drain();
    const updated = (await server.publications.receiptForRun(childId))!;
    expect(updated.prNumber).toBe(prior.prNumber);
    expect(updated).toMatchObject({ revision: 2, previousReceiptId: prior.receiptId, prUrl: prior.prUrl,
      headSha: candidate.headSha, baseSha: prior.baseSha });
    expect(await server.publications.receiptForRun(runId)).toEqual(prior);
    expect(git(harness.bareRemote, ["rev-parse", `refs/heads/${prior.branch}`])).toBe(candidate.headSha);
    await harness.db.pool.query("UPDATE runs SET status='completed', ended_at=now() WHERE id=$1", [childId]);
    await failRepair("workflow_run", updated.headSha, 402);
    const budget = await harness.db.pool.query("SELECT ci_repair_rounds, ci_repair_heads FROM github_feedback_prs");
    expect(budget.rows).toEqual([{ ci_repair_rounds: 2, ci_repair_heads: [prior.headSha, updated.headSha] }]);
    expect(harness.github.pullCreateRequests).toHaveLength(1);
  }, 180_000);

  it("keep_branch completes without publication, and changed candidate after approval fails closed", async () => {
    const harness = await createIntegrationHarness();
    const keepRunId = await dispatchFactoryRun(harness, {
      objective: "factory:keep",
      idempotencyKey: "publication-keep-1",
    });
    const operator = await connectOperator(harness, keepRunId);
    await attachApprovalResponder(harness, operator, keepRunId, { finishChoice: "keep_branch" });
    const keepRunner = createRunner(harness, {
      controlPlaneRunId: keepRunId,
      githubRunId: 9002,
      objective: "factory:keep",
    });
    keepRunner.start();
    await waitForCondition(() => keepRunner.currentRunId === keepRunId, 30_000, "keep runner");
    await waitForCondition(async () => {
      const snapshot = await harness.server.publications.snapshotForRun(keepRunId);
      return snapshot?.state === "cancelled";
    }, 60_000, "keep publication candidate cancelled");
    operator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    const keepFinalized = await operator.waitFor(
      (event) => event.type === "run_finalized",
      60_000,
    );
    expect(keepFinalized).toMatchObject({
      payload: {
        status: "completed",
        finishOption: "keep_branch",
        pullRequest: null,
      },
    });
    const keepRunnerResult = await Promise.race([
      keepRunner.stopped,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("keep runner stuck")), 30_000)),
    ]);
    expect(keepRunnerResult.exitCode).toBe(0);
    const keepReceipts = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM publication_receipts WHERE run_id = $1",
      [keepRunId],
    );
    expect(keepReceipts.rows[0]?.count).toBe("0");
    const keepRequests = await harness.db.pool.query<{ status: string }>(
      "SELECT status FROM publication_requests WHERE run_id = $1",
      [keepRunId],
    );
    expect(keepRequests.rows.every((row) => row.status === "cancelled")).toBe(true);
    expect(
      harness.github.installationTokenRequests.filter((request) => request.appId === "54321"),
    ).toHaveLength(0);
    expect(harness.github.pulls).toHaveLength(0);
    expect(git(harness.bareRemote, ["branch", "--list", "feature/demo"])).toBe("");
    const keepDetail = await fetchJson<{
      run: { orchestration: { gates: { publication: string; finishOption: string | null } } };
    }>(`${harness.server.url}/api/runs/${keepRunId}`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(keepDetail.body.run.orchestration.gates.publication).toBe("not_required");

    // Changed candidate after approval: capture old candidate, modify HEAD, approve old binding.
    const changeRunId = await dispatchFactoryRun(harness, {
      objective: "factory:push",
      idempotencyKey: "publication-change-1",
    });
    const changeOperator = await connectOperator(harness, changeRunId);
    const changeRunner = createRunner(harness, {
      controlPlaneRunId: changeRunId,
      githubRunId: 9003,
      objective: "factory:push",
    });
    let finishDialogRequestId: string | null = null;
    const respond = (event: BridgeEvent): void => {
      if (event.type !== "extension_ui_request" || event.payload.method !== "select") return;
      const title = event.payload.title ?? "";
      if (title.startsWith("Design approval")) {
        changeOperator.send(
          { type: "dialog_response", requestId: event.payload.requestId, response: { value: "Approve design" } },
          nextCommandId("dialog"),
        );
      } else if (title.startsWith("Plan approval")) {
        changeOperator.send(
          { type: "dialog_response", requestId: event.payload.requestId, response: { value: "Approve plan" } },
          nextCommandId("dialog"),
        );
      } else if (title.startsWith("Finish approval")) {
        finishDialogRequestId = event.payload.requestId;
      }
    };
    changeOperator.events.forEach(respond);
    changeOperator.ws.on("message", (data) => {
      try {
        respond(JSON.parse(data.toString()) as BridgeEvent);
      } catch {
        // Ignore.
      }
    });
    changeRunner.start();
    await waitForCondition(() => changeRunner.currentRunId === changeRunId, 30_000, "change runner");
    await waitForCondition(() => finishDialogRequestId !== null, 60_000, "finish dialog requested");
    let awaiting: Record<string, unknown> | null = null;
    await waitForCondition(async () => {
      const snapshot = await harness.server.publications.snapshotForRun(changeRunId);
      if (snapshot?.state === "awaiting_approval") {
        awaiting = snapshot as unknown as Record<string, unknown>;
        return true;
      }
      return false;
    }, 60_000, "awaiting approval candidate");
    // Mutate HEAD after the host captured/displayed the candidate, before approval is sent.
    writeFileSync(join(harness.targetDir, "changed-after-approval.txt"), "changed\n");
    git(harness.targetDir, ["add", "."]);
    git(harness.targetDir, ["commit", "--quiet", "-m", "changed after candidate capture"]);
    expect(awaiting).not.toBeNull();
    changeOperator.send(
      {
        type: "dialog_response",
        requestId: finishDialogRequestId!,
        response: { value: "Push branch and create pull request" },
        publicationRequestId: String(awaiting!.requestId),
        candidateHash: String(awaiting!.candidateHash),
      },
      nextCommandId("dialog"),
    );
    await waitForCondition(async () => {
      const snapshot = await harness.server.publications.snapshotForRun(changeRunId);
      return snapshot?.state === "failed";
    }, 60_000, "changed candidate failure");
    expect(await harness.server.publications.snapshotForRun(changeRunId)).toMatchObject({
      state: "failed",
      failure: { code: "candidate_changed" },
    });
    expect(harness.github.pulls).toHaveLength(0);
    expect(git(harness.bareRemote, ["branch", "--list", "feature/demo"])).toBe("");
    changeOperator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    const changeFinalized = await changeOperator.waitFor(
      (event) => event.type === "run_finalized",
      60_000,
    );
    expect(changeFinalized).toMatchObject({
      payload: {
        status: "failed",
        reason: "publication_failed",
        finishOption: "push_pr",
        pullRequest: null,
        publicationReceipt: null,
      },
    });
    const changeRunnerResult = await Promise.race([
      changeRunner.stopped,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("change runner stuck")), 30_000),
      ),
    ]);
    expect(changeRunnerResult.exitCode).toBe(1);
  }, 180_000);
});
