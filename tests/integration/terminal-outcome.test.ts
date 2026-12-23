import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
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

interface TerminalOutcomeHarness {
  db: TestDatabase;
  server: ControlPlaneServer;
  github: FakeGitHubServer;
  tempDir: string;
  targetDir: string;
  baseSha: string;
  headSha: string;
  bareRemote: string;
  artifactDir: string;
  sessionDir: string;
}

async function createHarness(options: { publishing?: boolean } = {}): Promise<TerminalOutcomeHarness> {
  const db = await createTestDatabase();
  const tempDir = mkdtempSync(join(tmpdir(), "aac-terminal-outcome-"));
  const dispatchKeys = generateTestRsaKeyPair("terminal-dispatch-key");
  const publisherKeys = generateTestRsaKeyPair("terminal-publisher-key");
  const github = new FakeGitHubServer({
    appPublicKeyPem: dispatchKeys.publicKeyPem,
    ...(options.publishing === true
      ? {
          publisherAppId: "54321",
          publisherAppPublicKeyPem: publisherKeys.publicKeyPem,
        }
      : {}),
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
  let headSha = baseSha;
  const bareRemote = join(tempDir, "remote.git");
  if (options.publishing === true) {
    git(targetDir, ["checkout", "--quiet", "-b", "feature/demo"]);
    cpSync(join(targetRepo, "greeting.mjs"), join(targetDir, "feature-fixture.txt"));
    git(targetDir, ["add", "."]);
    git(targetDir, ["commit", "--quiet", "-m", "feature candidate"]);
    headSha = git(targetDir, ["rev-parse", "HEAD"]);
    git(tempDir, ["init", "--bare", "--quiet", bareRemote]);
    git(targetDir, ["push", "--quiet", bareRemote, "main:refs/heads/main"]);
    github.setGitRepo("acme", "target", bareRemote);
  }

  const configInput: Partial<ControlPlaneConfigInput> = {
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
    ...(options.publishing === true
      ? {
          githubPublisher: {
            appId: "54321",
            privateKeyPem: publisherKeys.privateKeyPem,
            apiBaseUrl: github.url,
          },
          publishingEnabled: true,
          publisherConcurrency: 1,
          publisherLeaseMs: 500,
          publisherTimeoutMs: 60_000,
          publisherMaxAttempts: 3,
          artifactStoreDir: join(tempDir, "artifact-store"),
          artifactEncryptionKey: randomBytes(32).toString("base64"),
        }
      : {}),
    dispatchTimeoutMs: 5_000,
    maxRunsPerRepository: 10,
    maxDispatchesPerUserPerHour: 50,
  };
  const config = createControlPlaneConfig(configInput, ROOT);
  const server = new ControlPlaneServer({
    config,
    pool: db.pool,
    ...(options.publishing === true
      ? { publisherRemoteUrlFor: () => bareRemote }
      : {}),
  });
  await server.listen();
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
  return {
    db,
    server,
    github,
    tempDir,
    targetDir,
    baseSha,
    headSha,
    bareRemote,
    artifactDir,
    sessionDir,
  };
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
  harness: TerminalOutcomeHarness,
  runId: string,
): Promise<OperatorSocket> {
  const ws = new WebSocket(
    `${harness.server.wsUrl}?runId=${encodeURIComponent(runId)}`,
    { headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` } },
  );
  await new Promise<void>((resolveOpen, reject) => {
    ws.once("open", () => resolveOpen());
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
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
    waitFor(predicate, timeoutMs = 30_000) {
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
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
      await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 300))]);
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

async function dispatchFactoryRun(
  harness: TerminalOutcomeHarness,
  input: { objective: string; idempotencyKey: string },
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
        targetRef: "main",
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

function createRemoteRunner(
  harness: TerminalOutcomeHarness,
  input: {
    controlPlaneRunId: string;
    githubRunId: number;
    objective: string;
    publicationWaitTimeoutMs?: number;
    controlPlaneUrl?: string;
    onLog?: (line: string) => void;
  },
): RemoteRunner {
  const bridgeConfig = createBridgeConfig(
    {
      cwd: harness.targetDir,
      piBin: fakePi,
      sessionDir: harness.sessionDir,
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
      controlPlaneUrl: input.controlPlaneUrl ?? harness.server.url,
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
      artifactDir: harness.artifactDir,
      inactivityTimeoutMs: 0,
      finalAckTimeoutMs: 2_000,
      settleTimeoutMs: 2_000,
      publicationWaitTimeoutMs: input.publicationWaitTimeoutMs ?? 30_000,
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
    onLog: input.onLog ?? (() => undefined),
  });
  cleanups.push(async () => {
    await Promise.race([
      runner.cancel("test cleanup").catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
    ]);
  });
  return runner;
}

function attachDialogResponder(
  harness: TerminalOutcomeHarness,
  operator: OperatorSocket,
  runId: string,
  options: { finishChoice: "keep_branch" | "push_pr" },
): string[] {
  const answered: string[] = [];
  const responded = new Set<string>();
  const respond = (event: BridgeEvent): void => {
    if (event.type !== "extension_ui_request") return;
    if (event.payload.method !== "select") return;
    if (responded.has(event.payload.requestId)) return;
    const title = event.payload.title ?? "";
    const requestId = event.payload.requestId;
    if (title.startsWith("Design approval")) {
      responded.add(requestId);
      answered.push(title);
      operator.send(
        {
          type: "dialog_response",
          requestId,
          response: { value: "Approve design" },
        },
        nextCommandId("dialog"),
      );
      return;
    }
    if (title.startsWith("Plan approval")) {
      responded.add(requestId);
      answered.push(title);
      operator.send(
        {
          type: "dialog_response",
          requestId,
          response: { value: "Approve plan" },
        },
        nextCommandId("dialog"),
      );
      return;
    }
    if (!title.startsWith("Finish approval")) return;
    responded.add(requestId);
    answered.push(title);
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
    void (async () => {
      const published = await waitForPublication(harness, runId, "awaiting_approval");
      if (
        published === null ||
        typeof published.requestId !== "string" ||
        typeof published.candidateHash !== "string"
      ) {
        return;
      }
      operator.send(
        {
          type: "dialog_response",
          requestId,
          response: { value: "Push branch and create pull request" },
          publicationRequestId: published.requestId,
          candidateHash: published.candidateHash,
        },
        nextCommandId("dialog"),
      );
    })();
  };
  operator.events.forEach(respond);
  operator.ws.on("message", (data) => {
    try {
      respond(JSON.parse(data.toString()) as BridgeEvent);
    } catch {
      // Ignore malformed test frames.
    }
  });
  return answered;
}

async function waitForPublication(
  harness: TerminalOutcomeHarness,
  runId: string,
  state: string,
): Promise<Record<string, unknown> | null> {
  let found: Record<string, unknown> | null = null;
  await waitForCondition(
    async () => {
      const snapshot = await harness.server.publications.snapshotForRun(runId);
      if (snapshot?.state === state) {
        found = snapshot as unknown as Record<string, unknown>;
        return true;
      }
      return false;
    },
    30_000,
    `publication state ${state}`,
  );
  return found;
}

async function startAckDroppingProxy(targetRunnerWsUrl: string): Promise<{
  controlPlaneUrl: string;
  connections: () => number;
  finalEventsObserved: () => number;
  droppedFinalAcks: () => number;
}> {
  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    path: "/runner",
    // Match the real control plane: a revoked runner session token is
    // rejected during the handshake with 401 so the client refreshes auth.
    verifyClient: (info, callback) => {
      const authorization = info.req.headers.authorization;
      if (typeof authorization === "string" && authorization.includes("aac_rs_")) {
        callback(false, 401, "Unauthorized");
        return;
      }
      callback(true);
    },
  });
  await new Promise<void>((resolveListen, reject) => {
    wss.once("listening", () => resolveListen());
    wss.once("error", reject);
  });
  let connections = 0;
  let finalEventsObserved = 0;
  let droppedFinalAcks = 0;
  let finalAckDroppedOnce = false;
  wss.on("connection", (runnerSocket, request) => {
    connections += 1;
    const authorization = request.headers.authorization;
    const upstream = new WebSocket(targetRunnerWsUrl, {
      ...(authorization !== undefined
        ? { headers: { Authorization: authorization } }
        : {}),
    });
    const pendingToUpstream: string[] = [];
    let sawFinal = false;
    let finalSequence: number | null = null;
    const flushPending = (): void => {
      if (upstream.readyState !== WebSocket.OPEN) return;
      for (const message of pendingToUpstream.splice(0)) upstream.send(message);
    };
    upstream.on("open", flushPending);
    runnerSocket.on("message", (data) => {
      const text = data.toString();
      try {
        const frame = JSON.parse(text) as {
          type?: string;
          event?: { type?: string; sequence?: number };
        };
        if (frame.type === "runner_event" && frame.event?.type === "run_finalized") {
          sawFinal = true;
          finalSequence = frame.event.sequence ?? null;
          finalEventsObserved += 1;
        }
      } catch {
        // Forward malformed frames unchanged to exercise the real control plane.
      }
      if (upstream.readyState === WebSocket.OPEN) upstream.send(text);
      else pendingToUpstream.push(text);
    });
    upstream.on("message", (data) => {
      const text = data.toString();
      try {
        const frame = JSON.parse(text) as {
          type?: string;
          sequence?: number;
          acceptedOutcome?: unknown;
        };
        if (
          !finalAckDroppedOnce &&
          sawFinal &&
          frame.type === "runner_event_ack" &&
          frame.sequence === finalSequence &&
          frame.acceptedOutcome !== undefined
        ) {
          finalAckDroppedOnce = true;
          droppedFinalAcks += 1;
          // Drop the first canonical final acknowledgment and drop the socket,
          // forcing the real runner to reconnect and replay its final event.
          runnerSocket.close();
          upstream.close();
          return;
        }
      } catch {
        // Forward malformed frames unchanged.
      }
      if (runnerSocket.readyState === WebSocket.OPEN) runnerSocket.send(text);
    });
    runnerSocket.on("close", () => {
      if (upstream.readyState === WebSocket.OPEN) upstream.close();
    });
    upstream.on("close", () => {
      if (runnerSocket.readyState === WebSocket.OPEN) runnerSocket.close();
    });
    runnerSocket.on("error", () => undefined);
    upstream.on("error", () => undefined);
  });
  const address = wss.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  cleanups.push(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
  });
  return {
    controlPlaneUrl: `http://127.0.0.1:${port}`,
    connections: () => connections,
    finalEventsObserved: () => finalEventsObserved,
    droppedFinalAcks: () => droppedFinalAcks,
  };
}

describe("accepted final outcome consistency", () => {
  it("reproduces keep_branch runner-local workflow_incomplete recovered by durable host evidence", async () => {
    const harness = await createHarness();
    const runId = await dispatchFactoryRun(harness, {
      objective: "factory:no-verification",
      idempotencyKey: "terminal-keep-mismatch-1",
    });
    const operator = await connectOperator(harness, runId);
    attachDialogResponder(harness, operator, runId, { finishChoice: "keep_branch" });
    const logs: string[] = [];
    const runner = createRemoteRunner(harness, {
      controlPlaneRunId: runId,
      githubRunId: 9501,
      objective: "factory:no-verification",
      onLog: (line) => logs.push(line),
    });
    runner.start();
    await waitForCondition(() => runner.currentRunId === runId, 20_000, "runner registration");
    await operator.waitFor(
      (event) => event.type === "agent_settled" && event.payload.aborted === false,
      30_000,
    );
    await waitForCondition(async () => {
      const detail = await fetchJson<{ run: { factoryState: string } }>(
        `${harness.server.url}/api/runs/${runId}`,
        { headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` } },
      );
      return detail.body.run.factoryState === "waiting_for_human_input";
    }, 15_000, "runner waiting for human input");

    // Host-owned durable evidence recorded while the runner does not receive a
    // policy refresh, reproducing the production local/durable disagreement.
    await harness.server.orchestrationRepo.createVerificationException({
      runId,
      reason: "Authorized durable verification exception",
      actorType: "operator",
      actorId: "operator-durable",
      actorLogin: "durable-operator",
      actorRole: "admin",
      candidateRevision: null,
    });

    // A Jira-linked work item must consume the accepted durable outcome, not
    // the runner's stale local failure payload.
    const workItemId = randomUUID();
    await harness.server.jiraRepo.insertWorkItem({
      id: workItemId,
      siteKey: "primary",
      siteUrl: "https://jira.example.com",
      issueId: "10001",
      issueKey: "PROJ-1001",
      projectKey: "PROJ",
      repository: { owner: "acme", name: "target", id: 42 },
      sourceActorId: null,
      sourceActorLogin: null,
      deliveryId: null,
      receiptId: null,
      readyTransitionId: "101",
      issueRevision: "1",
      objective: "factory:no-verification",
      objectiveHash: "a".repeat(64),
      snapshotHash: "b".repeat(64),
      mappingSnapshot: {
        siteKey: "primary",
        siteUrl: "https://jira.example.com",
        projectKey: "PROJ",
        repository: { owner: "acme", name: "target", id: 42 },
        baseRef: "refs/heads/main",
        model: "fake-model",
        executionMode: "inline",
        startMode: "automatic",
        supervisionPolicy: "factory_v1",
        acceptanceCriteriaFieldId: "customfield_10042",
        workflowRef: null,
      },
    });
    await harness.db.pool.query(
      "UPDATE work_items SET state = 'dispatched', run_id = $2, dispatched_at = now(), updated_at = now() WHERE id = $1",
      [workItemId, runId],
    );

    operator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    const finalized = await operator.waitFor(
      (event) => event.type === "run_finalized",
      30_000,
    );
    expect(finalized).toMatchObject({
      type: "run_finalized",
      payload: {
        status: "completed",
        reason: "normal_completion",
        finishOption: "keep_branch",
        pullRequest: null,
        publicationReceipt: null,
      },
    });
    const result = await Promise.race([
      runner.stopped,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("runner did not exit")), 20_000),
      ),
    ]);
    expect(result.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("Run finalized (completed)");

    const summary = JSON.parse(
      readFileSync(join(harness.artifactDir, "run-summary.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(summary).toMatchObject({
      status: "completed",
      reason: "normal_completion",
      finishOption: "keep_branch",
      attemptedOutcome: {
        status: "failed",
        reason: "workflow_incomplete",
      },
      acceptedOutcome: {
        status: "completed",
        reason: "normal_completion",
        finishOption: "keep_branch",
      },
    });
    const eventsText = readFileSync(join(harness.artifactDir, "events.jsonl"), "utf8");
    expect(eventsText).toContain('"type":"run_finalized"');
    expect(eventsText).toContain('"status":"failed"');

    const detail = await fetchJson<{
      run: {
        status: string;
        result: { status: string; reason: string; finishOption: string | null };
      };
    }>(`${harness.server.url}/api/runs/${runId}`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(detail.body.run.status).toBe("completed");
    expect(detail.body.run.result).toMatchObject({
      status: "completed",
      reason: "normal_completion",
      finishOption: "keep_branch",
    });
    await waitForCondition(async () => {
      const row = await harness.db.pool.query<{
        desired_state: string;
        desired_snapshot: { reasonCode: string };
      }>(
        "SELECT desired_state, desired_snapshot FROM jira_work_item_sync_states WHERE work_item_id = $1",
        [workItemId],
      );
      return (
        row.rows[0]?.desired_state === "completed" &&
        row.rows[0]?.desired_snapshot.reasonCode === "keep_branch"
      );
    }, 10_000, "jira desired sync uses accepted keep_branch outcome");
    const syncStates = await harness.db.pool.query<{ desired_state: string }>(
      "SELECT desired_state FROM jira_work_item_sync_states WHERE work_item_id = $1",
      [workItemId],
    );
    expect(syncStates.rows.map((row) => row.desired_state)).toEqual(["completed"]);
    const failedSyncOps = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM jira_outbox_operations WHERE work_item_id = $1 AND desired_state = 'failed'",
      [workItemId],
    );
    expect(failedSyncOps.rows[0]?.count).toBe("0");
    const publicationRows = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM publication_requests WHERE run_id = $1",
      [runId],
    );
    expect(publicationRows.rows[0]?.count).toBe("0");
    const receiptRows = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM publication_receipts WHERE run_id = $1",
      [runId],
    );
    expect(receiptRows.rows[0]?.count).toBe("0");
  }, 120_000);

  it("reproduces verified push_pr runner-local publication_failed recovered by the persisted receipt", async () => {
    const harness = await createHarness({ publishing: true });
    const runId = await dispatchFactoryRun(harness, {
      objective: "factory:push",
      idempotencyKey: "terminal-push-mismatch-1",
    });
    const operator = await connectOperator(harness, runId);
    attachDialogResponder(harness, operator, runId, { finishChoice: "push_pr" });

    // Simulate a lost runner_publication(verified) frame: the durable control
    // plane receipt is authoritative while the runner's local view times out.
    const publicationService = harness.server.publications as unknown as {
      sendRunnerUpdate: (record: { state: string }, connection?: unknown) => Promise<void>;
    };
    const originalSendUpdate = publicationService.sendRunnerUpdate.bind(
      harness.server.publications,
    );
    let suppressedVerifiedUpdates = 0;
    publicationService.sendRunnerUpdate = async (record, connection) => {
      if (record.state === "verified") {
        suppressedVerifiedUpdates += 1;
        return;
      }
      return originalSendUpdate(record, connection);
    };

    const logs: string[] = [];
    const runner = createRemoteRunner(harness, {
      controlPlaneRunId: runId,
      githubRunId: 9502,
      objective: "factory:push",
      publicationWaitTimeoutMs: 100,
      onLog: (line) => logs.push(line),
    });
    runner.start();
    await waitForCondition(() => runner.currentRunId === runId, 20_000, "runner registration");
    const verified = await waitForPublication(harness, runId, "verified");
    expect(verified).toMatchObject({
      state: "verified",
      receipt: {
        runId,
        branch: "feature/demo",
        headSha: harness.headSha,
        baseSha: harness.baseSha,
        prNumber: 1,
        prUrl: "https://github.com/acme/target/pull/1",
        verificationSource: "github_api",
      },
    });
    expect(suppressedVerifiedUpdates).toBeGreaterThanOrEqual(1);
    expect(harness.github.pulls).toHaveLength(1);

    operator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    const finalized = await operator.waitFor(
      (event) => event.type === "run_finalized",
      30_000,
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
          prNumber: 1,
          prUrl: "https://github.com/acme/target/pull/1",
          verificationSource: "github_api",
        },
      },
    });
    const result = await Promise.race([
      runner.stopped,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("runner did not exit")), 20_000),
      ),
    ]);
    expect(result.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("Run finalized (completed)");

    const summaryText = readFileSync(join(harness.artifactDir, "run-summary.json"), "utf8");
    const summary = JSON.parse(summaryText) as Record<string, unknown>;
    expect(summary).toMatchObject({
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
      attemptedOutcome: {
        status: "failed",
        reason: "publication_failed",
      },
      acceptedOutcome: {
        status: "completed",
        reason: "normal_completion",
        finishOption: "push_pr",
      },
    });
    const eventsText = readFileSync(join(harness.artifactDir, "events.jsonl"), "utf8");
    expect(eventsText).toContain('"reason":"publication_failed"');
    for (const text of [summaryText, eventsText]) {
      expect(text).not.toContain("inst-token-");
      expect(text).not.toContain("BEGIN PRIVATE KEY");
    }

    const detail = await fetchJson<{
      run: {
        status: string;
        result: {
          status: string;
          reason: string;
          finishOption: string;
          publicationReceipt: { prNumber: number } | null;
        };
      };
    }>(`${harness.server.url}/api/runs/${runId}`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(detail.body.run.status).toBe("completed");
    expect(detail.body.run.result).toMatchObject({
      status: "completed",
      reason: "normal_completion",
      finishOption: "push_pr",
      publicationReceipt: { prNumber: 1 },
    });
    const finalRows = await harness.db.pool.query<{ payload: { status: string; reason: string } }>(
      "SELECT payload FROM run_events WHERE run_id = $1 AND type = 'run_finalized' ORDER BY sequence DESC",
      [runId],
    );
    expect(finalRows.rows).toHaveLength(1);
    expect(finalRows.rows[0]?.payload).toMatchObject({
      status: "completed",
      reason: "normal_completion",
    });
  }, 180_000);

  it("reconnects after an uncertain final acknowledgment without duplicate terminal events or contradictory exit results", async () => {
    const harness = await createHarness();
    const runId = await dispatchFactoryRun(harness, {
      objective: "factory:no-verification",
      idempotencyKey: "terminal-reconnect-mismatch-1",
    });
    const operator = await connectOperator(harness, runId);
    attachDialogResponder(harness, operator, runId, { finishChoice: "keep_branch" });
    const proxy = await startAckDroppingProxy(harness.server.runnerWsUrl);
    const logs: string[] = [];
    const runner = createRemoteRunner(harness, {
      controlPlaneRunId: runId,
      githubRunId: 9503,
      objective: "factory:no-verification",
      controlPlaneUrl: proxy.controlPlaneUrl,
      onLog: (line) => logs.push(line),
    });
    runner.start();
    await waitForCondition(() => runner.currentRunId === runId, 20_000, "runner registration");
    await operator.waitFor(
      (event) => event.type === "agent_settled" && event.payload.aborted === false,
      30_000,
    );
    await waitForCondition(async () => {
      const detail = await fetchJson<{ run: { factoryState: string } }>(
        `${harness.server.url}/api/runs/${runId}`,
        { headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` } },
      );
      return detail.body.run.factoryState === "waiting_for_human_input";
    }, 15_000, "runner waiting for human input");
    await harness.server.orchestrationRepo.createVerificationException({
      runId,
      reason: "Authorized durable verification exception",
      actorType: "operator",
      actorId: "operator-durable",
      actorLogin: "durable-operator",
      actorRole: "admin",
      candidateRevision: null,
    });

    operator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    const finalized = await operator.waitFor(
      (event) => event.type === "run_finalized",
      30_000,
    );
    expect(finalized).toMatchObject({
      type: "run_finalized",
      payload: {
        status: "completed",
        reason: "normal_completion",
        finishOption: "keep_branch",
      },
    });
    const result = await Promise.race([
      runner.stopped,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("runner did not exit after reconnect")), 20_000),
      ),
    ]);
    expect(
      result.exitCode,
      `logs=${logs.join(" | ")} connections=${proxy.connections()} dropped=${proxy.droppedFinalAcks()} finals=${proxy.finalEventsObserved()}`,
    ).toBe(0);
    expect(proxy.droppedFinalAcks()).toBe(1);
    expect(proxy.connections()).toBeGreaterThanOrEqual(2);
    expect(proxy.finalEventsObserved()).toBe(2);
    expect(logs.join("\n")).toContain("Run finalized (completed)");
    expect(logs.join("\n")).not.toContain("Run finalized (failed)");

    const finalRows = await harness.db.pool.query<{ payload: { status: string; reason: string } }>(
      "SELECT payload FROM run_events WHERE run_id = $1 AND type = 'run_finalized'",
      [runId],
    );
    expect(finalRows.rows).toHaveLength(1);
    expect(finalRows.rows[0]?.payload).toMatchObject({
      status: "completed",
      reason: "normal_completion",
    });
    const summary = JSON.parse(
      readFileSync(join(harness.artifactDir, "run-summary.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(summary).toMatchObject({
      status: "completed",
      reason: "normal_completion",
      acceptedOutcome: {
        status: "completed",
        reason: "normal_completion",
        finishOption: "keep_branch",
      },
      attemptedOutcome: {
        status: "failed",
        reason: "workflow_incomplete",
      },
    });
  }, 120_000);
});
