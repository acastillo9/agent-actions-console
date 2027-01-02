import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PROTOCOL_VERSION,
  type BridgeEvent,
  type BrowserCommand,
  type JiraSyncTarget,
  type JiraSyncCategory,
  type ThinkingLevel,
} from "@agent-actions-console/protocol";
import {
  ControlPlaneServer,
  JiraSyncService,
  createControlPlaneConfig,
  type ControlPlaneConfig,
  type ControlPlaneConfigInput,
  type JiraConfigInput,
} from "@agent-actions-console/control-plane";
import {
  RemoteRunner,
  createBridgeConfig,
  createRemoteConfig,
} from "@agent-actions-console/runner-bridge";
import { createTestDatabase, type TestDatabase } from "../../apps/control-plane/test/db-helper.js";
import { generateTestRsaKeyPair } from "../../apps/control-plane/test/security/fixtures.js";
import { FakeGitHubServer, sendGitHubFeedback } from "../fixtures/fake-github.js";
import {
  FakeJiraServer,
  sendJiraWebhook,
  type FakeJiraActor,
  type FakeJiraHistory,
  type FakeJiraStatus,
} from "../fixtures/fake-jira.js";
import { DEV_OPERATOR_TOKEN, DEV_RUNNER_TOKEN, fetchJson, waitForCondition } from "./phase4-helpers.js";

const ROOT = resolve(import.meta.dirname, "../..");
const fakePi = join(ROOT, "tests/fixtures/fake-pi.ts");
const targetRepo = join(ROOT, "tests/fixtures/target-repo");
const companionExtension = join(ROOT, "packages/pi-extension/src/index.ts");
const WEBHOOK_SECRET = "jira-webhook-secret-0123456789abcdef";
const API_TOKEN = "jira-api-token-0123456789abcdef";
const SERVICE_EMAIL = "jira-service@example.com";
const ACCEPTANCE_FIELD = "customfield_10042";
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

const STATUS: Record<string, FakeJiraStatus> = {
  todo: { id: "10000", name: "To Do" },
  ready: { id: "10001", name: "Ready for Agent" },
  queued: { id: "10010", name: "Agent Queued" },
  inProgress: { id: "10011", name: "In Progress" },
  waiting: { id: "10012", name: "Waiting for Human" },
  paused: { id: "10013", name: "Agent Paused" },
  cancelled: { id: "10014", name: "Cancelled" },
  failed: { id: "10015", name: "Agent Failed" },
  completed: { id: "10016", name: "Completed" },
  inReview: { id: "10017", name: "In Review" },
};

const SYNC_TRANSITIONS: Array<{ id: string; name: string; to?: FakeJiraStatus }> = [
  { id: "11", name: "Mark Ready", to: STATUS.ready },
  { id: "21", name: "Queue", to: STATUS.queued },
  { id: "22", name: "Start Progress", to: STATUS.inProgress },
  { id: "23", name: "Wait", to: STATUS.waiting },
  { id: "24", name: "Pause", to: STATUS.paused },
  { id: "25", name: "Cancel", to: STATUS.cancelled },
  { id: "26", name: "Fail", to: STATUS.failed },
  { id: "27", name: "Complete", to: STATUS.completed },
  { id: "28", name: "Review", to: STATUS.inReview },
  { id: "29", name: "Reset To Do", to: STATUS.todo },
];

const SYNC_TARGETS: Record<JiraSyncCategory, JiraSyncTarget> = {
  queued: { statusName: STATUS.queued!.name, statusId: STATUS.queued!.id, transitionId: "21" },
  in_progress: {
    statusName: STATUS.inProgress!.name,
    statusId: STATUS.inProgress!.id,
    transitionId: "22",
  },
  waiting_for_human: {
    statusName: STATUS.waiting!.name,
    statusId: STATUS.waiting!.id,
    transitionId: "23",
  },
  checkpointed: { statusName: STATUS.paused!.name, statusId: STATUS.paused!.id, transitionId: "24" },
  cancelled: {
    statusName: STATUS.cancelled!.name,
    statusId: STATUS.cancelled!.id,
    transitionId: "25",
  },
  failed: { statusName: STATUS.failed!.name, statusId: STATUS.failed!.id, transitionId: "26" },
  completed: {
    statusName: STATUS.completed!.name,
    statusId: STATUS.completed!.id,
    transitionId: "27",
  },
  in_review: { statusName: STATUS.inReview!.name, statusId: STATUS.inReview!.id, transitionId: "28" },
};

const defaultActor: FakeJiraActor = {
  accountId: "user-1",
  displayName: "Alice",
  emailAddress: "alice@example.com",
};

interface LifecycleHarnessOptions {
  configOverrides?: Partial<ControlPlaneConfigInput>;
  jiraOverrides?: Partial<JiraConfigInput>;
  syncMode?: "disabled" | "dry_run" | "enabled";
  dryRun?: boolean;
  maxRunsPerRepository?: number;
  jiraTransitions?: Array<{ id: string; name: string; to?: FakeJiraStatus }>;
}

interface LifecycleHarness {
  db: TestDatabase;
  config: ControlPlaneConfig;
  github: FakeGitHubServer;
  jira: FakeJiraServer;
  tempDir: string;
  targetDir: string;
  bareRemote: string;
  baseSha: string;
  headSha: string;
  artifactDir: string;
  sessionDir: string;
  servers: ControlPlaneServer[];
  get server(): ControlPlaneServer;
  spawnServer: (configOverride?: ControlPlaneConfig) => Promise<ControlPlaneServer>;
  cleanup: () => Promise<void>;
}

function prepareGitRepo(tempDir: string): {
  targetDir: string;
  bareRemote: string;
  baseSha: string;
  headSha: string;
} {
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
  return { targetDir, bareRemote, baseSha, headSha };
}

async function createLifecycleHarness(
  options: LifecycleHarnessOptions = {},
): Promise<LifecycleHarness> {
  const db = await createTestDatabase();
  const tempDir = mkdtempSync(join(tmpdir(), "aac-jira-lifecycle-"));
  const dispatchKeys = generateTestRsaKeyPair("lifecycle-dispatch-key");
  const publisherKeys = generateTestRsaKeyPair("lifecycle-publisher-key");
  const github = new FakeGitHubServer({
    appPublicKeyPem: dispatchKeys.publicKeyPem,
    publisherAppId: "54321",
    publisherAppPublicKeyPem: publisherKeys.publicKeyPem,
  });
  await github.listen();
  github.setRepositoryInfo("acme", "target", { id: 42, fork: false });
  const { targetDir, bareRemote, baseSha, headSha } = prepareGitRepo(tempDir);
  github.setGitRepo("acme", "target", bareRemote);
  const jira = new FakeJiraServer({
    serviceAccountEmail: SERVICE_EMAIL,
    apiToken: API_TOKEN,
    readyStatus: STATUS.ready,
    toDoStatus: STATUS.todo,
    transitions: options.jiraTransitions ?? SYNC_TRANSITIONS,
  });
  await jira.listen();
  const config = createControlPlaneConfig(
    {
      databaseUrl: db.url,
      operatorToken: DEV_OPERATOR_TOKEN,
      runnerToken: DEV_RUNNER_TOKEN,
      host: "127.0.0.1",
      port: 0,
      publicUrl: "http://127.0.0.1:4318",
      heartbeatIntervalMs: 15_000,
      runnerOfflineTimeoutMs: 30_000,
      allowedRepositories: [{ owner: "acme", name: "target", id: 42 }],
      allowedWorkflowRefs: ["refs/heads/main"],
      allowedModels: ["kimi-k3.1-pro", "fake-model"],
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
      publisherConcurrency: 1,
      publisherLeaseMs: 500,
      publisherTimeoutMs: 60_000,
      publisherMaxAttempts: 3,
      artifactStoreDir: join(tempDir, "artifact-store"),
      artifactEncryptionKey: randomBytes(32).toString("base64"),
      dispatchTimeoutMs: 5_000,
      maxRunsPerRepository: options.maxRunsPerRepository ?? 10,
      maxDispatchesPerUserPerHour: 50,
      jira: {
        enabled: true,
        siteKey: "primary",
        siteUrl: jira.url,
        webhookSecret: WEBHOOK_SECRET,
        serviceAccountEmail: SERVICE_EMAIL,
        apiToken: API_TOKEN,
        readyStatusName: STATUS.ready!.name,
        readyStatusId: STATUS.ready!.id,
        allowedIssueTypes: ["Task", "Story", "Bug"],
        projectMappings: [
          {
            projectKey: "PROJ",
            repository: "acme/target",
            baseRef: "refs/heads/main",
            model: "kimi-k3.1-pro",
            executionMode: "inline",
            acceptanceCriteriaFieldId: ACCEPTANCE_FIELD,
          },
        ],
        schedulerIntervalMs: 50,
        schedulerLeaseMs: 1_000,
        retryBaseDelayMs: 50,
        retryMaxDelayMs: 150,
        maxIntakeAttempts: 4,
        maxDispatchAttempts: 8,
        reconcileIntervalMs: 60_000,
        dryRun: options.dryRun ?? false,
        syncMode: options.syncMode ?? "enabled",
        syncTargets: SYNC_TARGETS,
        syncIntervalMs: 50,
        syncLeaseMs: 1_000,
        syncConcurrency: 2,
        syncMaxAttempts: 3,
        syncRetryBaseDelayMs: 50,
        syncRetryMaxDelayMs: 150,
        ...options.jiraOverrides,
      },
      ...options.configOverrides,
    },
    ROOT,
  );
  const servers: ControlPlaneServer[] = [];
  const spawnServer = async (configOverride?: ControlPlaneConfig): Promise<ControlPlaneServer> => {
    const server = new ControlPlaneServer({
      config: configOverride ?? config,
      pool: db.pool,
      publisherRemoteUrlFor: () => bareRemote,
    });
    await server.listen();
    servers.push(server);
    return server;
  };
  await spawnServer();
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    for (const instance of [...servers].reverse()) {
      await instance.close().catch(() => undefined);
    }
    await jira.close().catch(() => undefined);
    await github.close().catch(() => undefined);
    await db.cleanup().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);
  const harness: LifecycleHarness = {
    db,
    config,
    github,
    jira,
    tempDir,
    targetDir,
    bareRemote,
    baseSha,
    headSha,
    artifactDir: join(tempDir, "artifacts"),
    sessionDir: join(tempDir, "sessions"),
    servers,
    get server() {
      return servers.at(-1) as ControlPlaneServer;
    },
    spawnServer,
    cleanup,
  };
  return harness;
}

function addIssue(
  harness: LifecycleHarness,
  options: {
    key?: string;
    ready?: boolean;
    summary?: string;
    description?: unknown;
    acceptanceCriteria?: unknown;
    actor?: FakeJiraActor;
    historyId?: string;
  } = {},
): {
  issueId: string;
  key: string;
  actor: FakeJiraActor;
  history: FakeJiraHistory | null;
} {
  const key = options.key ?? `PROJ-${Math.floor(Math.random() * 1_000_000)}`;
  const added = harness.jira.addIssue({
    key,
    projectKey: "PROJ",
    issueType: "Task",
    summary: options.summary ?? "Implement the requested lifecycle change",
    description: options.description ?? "Bounded description text.",
    extraFields: {
      [ACCEPTANCE_FIELD]: options.acceptanceCriteria ?? "Given the change, tests pass.",
    },
  });
  const actor = options.actor ?? defaultActor;
  let history: FakeJiraHistory | null = null;
  if (options.ready !== false) {
    history = harness.jira.transitionIssue(added.id, STATUS.ready!, actor, {
      ...(options.historyId !== undefined ? { historyId: options.historyId } : {}),
    });
  }
  return { issueId: added.id, key: added.key, actor, history };
}

async function sendReadyWebhook(
  harness: LifecycleHarness,
  issue: { issueId: string; actor: FakeJiraActor; history: FakeJiraHistory | null },
  deliveryId: string = randomUUID(),
): Promise<{ status: number; body: unknown; text: string }> {
  const payload = harness.jira.buildIssueUpdatedPayload(issue.issueId, {
    actor: issue.actor,
    ...(issue.history !== null ? { history: issue.history } : {}),
  });
  return sendJiraWebhook(harness.server.url, {
    secret: WEBHOOK_SECRET,
    deliveryId,
    payload,
  });
}

async function waitForWorkItem(
  harness: LifecycleHarness,
  issueId: string,
  predicate: (row: Record<string, unknown>) => boolean,
  timeoutMs = 10_000,
): Promise<Record<string, unknown>> {
  let found: Record<string, unknown> | undefined;
  await waitForCondition(
    async () => {
      const result = await harness.db.pool.query<Record<string, unknown>>(
        "SELECT * FROM work_items WHERE issue_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1",
        [issueId],
      );
      found = result.rows[0];
      return found !== undefined && predicate(found);
    },
    timeoutMs,
    `work item for ${issueId}`,
  );
  return found as Record<string, unknown>;
}

async function waitForSyncState(
  harness: LifecycleHarness,
  workItemId: string,
  predicate: (row: Record<string, unknown>) => boolean,
  timeoutMs = 10_000,
): Promise<Record<string, unknown>> {
  let found: Record<string, unknown> | undefined;
  await waitForCondition(
    async () => {
      const result = await harness.db.pool.query<Record<string, unknown>>(
        "SELECT * FROM jira_work_item_sync_states WHERE work_item_id = $1",
        [workItemId],
      );
      found = result.rows[0];
      return found !== undefined && predicate(found);
    },
    timeoutMs,
    `sync state for ${workItemId}`,
  );
  return found as Record<string, unknown>;
}

async function waitForIssueStatus(
  harness: LifecycleHarness,
  issueId: string,
  statusName: string,
  timeoutMs = 15_000,
): Promise<void> {
  await waitForCondition(
    () => harness.jira.issueStatus(issueId)?.name === statusName,
    timeoutMs,
    `Jira issue ${issueId} status ${statusName}`,
  );
}


function createLifecycleRunner(
  harness: LifecycleHarness,
  input: { runId: string; githubRunId: number; objective: string; pin?: string; thinkingLevel?: ThinkingLevel },
): RemoteRunner {
  const bridgeConfig = createBridgeConfig(
    {
      cwd: harness.targetDir,
      piBin: fakePi,
      sessionDir: harness.sessionDir,
      extensions: [companionExtension],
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
      controlPlaneRunId: input.runId,
      repositoryOwner: "acme",
      repositoryName: "target",
      repositoryId: 42,
      githubRunId: input.githubRunId,
      githubRunAttempt: 1,
      ref: input.pin ?? "main",
      sha: input.pin ?? harness.baseSha,
      ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
      target: harness.targetDir,
      objective: input.objective,
      model: "kimi-k3.1-pro",
      executionMode: "inline",
      startMode: "automatic",
      supervisionPolicy: "factory_v1",
      artifactDir: harness.artifactDir,
      inactivityTimeoutMs: 0,
      finalAckTimeoutMs: 2_000,
      settleTimeoutMs: 2_000,
      publicationWaitTimeoutMs: 60_000,
      heartbeatIntervalMs: 5_000,
      reconnectBaseDelayMs: 30,
      reconnectMaxDelayMs: 100,
    },
    { CONTROL_PLANE_RUNNER_TOKEN: DEV_RUNNER_TOKEN },
    ROOT,
  );
  const env = input.pin ? { FAKE_PI_FOLLOWUP_CWD: harness.targetDir } : {};
  const runner = new RemoteRunner({ bridgeConfig, remoteConfig, env, onLog: () => undefined });
  cleanups.push(async () => {
    await Promise.race([
      runner.cancel("test cleanup").catch(() => undefined),
      new Promise<void>((resolveCancel) => setTimeout(resolveCancel, 1_500)),
    ]);
  });
  return runner;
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
  harness: LifecycleHarness,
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

async function waitForPublicationState(
  harness: LifecycleHarness,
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

async function attachApprovalResponder(
  harness: LifecycleHarness,
  operator: OperatorSocket,
  runId: string,
  issueId: string,
  options: { finishChoice: "push_pr" | "keep_branch"; observeWaiting?: boolean },
): Promise<void> {
  const answered = new Set<string>();
  let waitingObserved = false;
  const respond = (event: BridgeEvent): void => {
    if (event.type !== "extension_ui_request") return;
    if (event.payload.method !== "select") return;
    const requestId = event.payload.requestId;
    if (answered.has(requestId)) return;
    const title = event.payload.title ?? "";
    if (title.startsWith("Design approval")) {
      answered.add(requestId);
      void (async () => {
        if (options.observeWaiting === true && !waitingObserved) {
          await waitForIssueStatus(harness, issueId, "Waiting for Human", 20_000);
          waitingObserved = true;
        }
        operator.send(
          { type: "dialog_response", requestId, response: { value: "Approve design" } },
          nextCommandId("dialog"),
        );
      })();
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
        const publication = await waitForPublicationState(harness, runId, "awaiting_approval");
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

describe("Jira lifecycle synchronization and rollout", () => {
  it("reserves database capacity for runner and operator requests at maximum sync concurrency", async () => {
    const harness = await createLifecycleHarness({ jiraOverrides: { syncConcurrency: 10, syncIntervalMs: 60_000 } });
    const { jiraSyncService, jiraOutbox } = harness.server;
    await jiraSyncService?.tick();
    const claim = vi.spyOn(jiraOutbox, "claimDue");
    await jiraSyncService?.tick();
    const limit = claim.mock.calls[0]?.[3];
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThanOrEqual(harness.db.pool.options.max - 2);
  });

  it("syncs queued to in-progress transitions with one bounded comment", async () => {
    const harness = await createLifecycleHarness({ maxRunsPerRepository: 1 });
    // Occupy the only repository slot so intake remains durably queued.
    await harness.db.pool.query(
      `INSERT INTO runs (id, repository_owner, repository_name, repository_id,
         workflow_repository_owner, workflow_repository_name, workflow_repository_id,
         ref, sha, status)
       VALUES ($1, 'acme', 'target', 42, 'acme', 'target', 42, 'refs/heads/main', $2, 'running')`,
      [randomUUID(), "b".repeat(40)],
    );
    const issue = addIssue(harness, { key: "PROJ-201" });
    const sent = await sendReadyWebhook(harness, issue, "delivery-lifecycle-1");
    expect(sent.status).toBe(202);
    const workItem = await waitForWorkItem(harness, issue.issueId, (row) => row.state === "queued");
    await waitForIssueStatus(harness, issue.issueId, "Agent Queued");
    const state = await waitForSyncState(
      harness,
      String(workItem.id),
      (row) => row.applied_state === "queued",
    );
    expect(state.desired_state).toBe("queued");
    const comments = harness.jira.issueComments(issue.issueId);
    expect(comments).toHaveLength(1);
    const commentText = JSON.stringify(comments[0]!.body);
    expect(commentText).toContain("http://127.0.0.1:4318/");
    expect(commentText).not.toContain("Bounded description text");
    expect(commentText).not.toContain("objectionable-secret");

    // Capacity becomes available; exactly one dispatch and one in-progress transition.
    await harness.db.pool.query(
      "UPDATE runs SET status = 'completed', ended_at = now(), updated_at = now() WHERE status = 'running'",
    );
    const dispatched = await waitForWorkItem(harness, issue.issueId, (row) => row.state === "dispatched");
    await waitForIssueStatus(harness, issue.issueId, "In Progress");
    await waitForSyncState(harness, String(workItem.id), (row) => row.applied_state === "in_progress");
    expect(harness.github.dispatchRequests).toHaveLength(1);
    expect(String(dispatched.run_id)).toMatch(/^[0-9a-f-]+$/);
    expect(harness.jira.issueComments(issue.issueId)).toHaveLength(1);
    const detail = await fetchJson<{
      run: { jiraSync?: Record<string, unknown>; source?: { issueKey: string } };
    }>(`${harness.server.url}/api/runs/${String(dispatched.run_id)}`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(detail.body.run.source?.issueKey).toBe("PROJ-201");
    expect(detail.body.run.jiraSync).toMatchObject({
      desiredState: "in_progress",
      appliedState: "in_progress",
      mode: "enabled",
    });
  }, 60_000);

  it("leaves two pool clients available while a full batch of Jira mutations is delayed", async () => {
    const harness = await createLifecycleHarness({ jiraOverrides: { syncConcurrency: 10, syncLeaseMs: 30_000 } });
    const { db, server, jira } = harness;
    // Drive one worker by hand: no timers should consume the ten test operations.
    await server.jiraService!.close();
    await server.jiraSyncService!.close();
    const deps = server.jiraSyncService!["deps"];
    const sync = new JiraSyncService(deps);
    for (let index = 0; index < 10; index++) {
      const issue = addIssue(harness, { key: `PROJ-${900 + index}` });
      await db.pool.query(
        `INSERT INTO work_items (id,site_key,site_url,issue_id,issue_key,project_key,repository_owner,repository_name,
           repository_id,issue_revision,objective_hash,snapshot_hash,mapping_snapshot,state,active)
         VALUES (gen_random_uuid(),'primary',$1,$2,$3,'PROJ','acme','target',42,'1','','','{}','completed',false)`,
        [jira.url, issue.issueId, issue.key],
      );
    }
    let batchSize = 0;
    const claim = deps.outbox.claimDue.bind(deps.outbox);
    vi.spyOn(deps.outbox, "claimDue").mockImplementationOnce(async (...args) => {
      const rows = await claim(...args);
      batchSize = rows.length;
      return rows;
    });
    let inFlight = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const post = deps.client.transitionIssue.bind(deps.client);
    vi.spyOn(deps.client, "transitionIssue").mockImplementation(async (...args) => {
      inFlight++;
      try {
        await barrier;
        await post(...args);
      } finally {
        inFlight--;
      }
    });
    const tick = sync.tick();
    try {
      await waitForCondition(() => batchSize > 0 && inFlight === batchSize, 5_000, "all leased mutations in flight");
      expect(inFlight).toBeLessThanOrEqual(8);
      const first = await db.pool.connect();
      try {
        await first.query("SELECT 1");
        expect((await db.pool.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
      } finally {
        first.release();
      }
    } finally {
      release();
      await tick;
    }
    await sync.tick();
    expect(jira.transitionPosts).toHaveLength(10);
    expect((await db.pool.query("SELECT 1 FROM jira_outbox_operations WHERE state='completed'")).rowCount).toBe(10);
  }, 60_000);

  it.each(["transition", "comment"])("fences parent Jira %s after child admission during a remote read", async (stage) => {
    const harness = await createLifecycleHarness({
      configOverrides: {
        githubFeedback: { repositories: ["acme/target=42"], webhookSecret: randomBytes(32).toString("hex") },
        dispatchTimeoutMs: 60_000,
      },
      jiraOverrides: { syncLeaseMs: 30_000 },
    });
    const { server, db, jira, github, baseSha, headSha } = harness;
    const issue = addIssue(harness);
    expect((await sendReadyWebhook(harness, issue)).status).toBe(202);
    const item = await waitForWorkItem(harness, issue.issueId, (row) => row.state === "dispatched");
    await waitForSyncState(harness, String(item.id), (row) => row.applied_state === "in_progress");
    await server.jiraService!.close();
    const runId = String(item.run_id);
    const base = {
      repository: { owner: "acme", name: "target", id: 42 }, runId, branch: "feature/demo", baseRef: "refs/heads/main",
      baseSha, headSha, candidateHash: "a".repeat(64), idempotencyKey: "b".repeat(64),
    };
    const request = await server.publications.repo.create({ ...base, state: "verified", publishable: true });
    git(harness.bareRemote, ["fetch", "-q", harness.targetDir, `${base.branch}:refs/heads/${base.branch}`]);
    const pr = github.addPullRequest({ owner: "acme", name: "target", headRef: base.branch, headSha, baseRef: "main", baseSha });
    const client = server.jiraSyncService!["deps"].client;
    let child: string | undefined;
    const admit = async () => {
      child = await server.feedbackService!.iterate(runId, { type: "operator", id: "77", login: "alice" }, randomUUID());
    };
    if (stage === "transition") {
      const get = client.getTransitions.bind(client);
      vi.spyOn(client, "getTransitions").mockImplementationOnce(async (id) => {
        const transitions = await get(id);
        await admit();
        return transitions;
      });
    } else {
      const list = client.listIssueComments.bind(client);
      vi.spyOn(client, "listIssueComments").mockImplementationOnce(async (id, limit) => {
        const comments = await list(id, limit);
        await admit();
        return comments;
      });
    }
    const tx = await db.pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query("UPDATE runs SET status='completed', ended_at=now() WHERE id=$1", [runId]);
      await server.publications.repo.insertReceipt({
        ...base, requestId: request.id, prNumber: pr.number, prUrl: pr.html_url, verifiedAt: new Date().toISOString(),
      }, tx);
      await tx.query("COMMIT");
    } finally {
      await tx.query("ROLLBACK");
      tx.release();
    }
    await waitForCondition(async () => !!child && (await db.pool.query(
      `SELECT 1 FROM jira_outbox_operations WHERE run_id=$1 AND desired_state='in_review' AND state='superseded'`, [runId],
    )).rowCount === 1, 10_000, "superseded parent sync");
    expect(jira.transitionPosts.filter((post) => post.targetStatus?.name === "In Review")).toHaveLength(stage === "comment" ? 1 : 0);
    expect(JSON.stringify(jira.issueComments(issue.issueId))).not.toContain(pr.html_url);
    expect(await server.jiraOutbox.findSyncState(String(item.id))).toMatchObject({
      desiredState: "in_progress", desiredSnapshot: { runId: child, publication: null }, appliedState: "in_progress",
    });
  }, 60_000);

  it("takes a signed review through a pinned child, fresh finish and the same verified Jira PR", async () => {
    const webhookSecret = "dedicated-review-webhook-secret-for-jira";
    const harness = await createLifecycleHarness({
      configOverrides: {
        githubFeedback: { repositories: ["acme/target=42"], webhookSecret },
        dispatchTimeoutMs: 60_000,
      },
      jiraOverrides: { effortFieldId: "customfield_10043" },
    });
    const { server, github, jira, bareRemote, tempDir } = harness;
    // Drive the worker explicitly so the negative identity case cannot race the next delivery.
    const feedback = server.feedbackService!;
    await feedback.close();
    const issue = addIssue(harness, { summary: "factory:push supervised revision" });
    jira.setExtraField(issue.issueId, "customfield_10043", "high");
    expect((await sendReadyWebhook(harness, issue)).status).toBe(202);
    const item = await waitForWorkItem(harness, issue.issueId, (row) => row.state === "dispatched");
    const parentId = String(item.run_id);
    const parentOperator = await connectOperator(harness, parentId);
    await attachApprovalResponder(harness, parentOperator, parentId, issue.issueId, { finishChoice: "push_pr" });
    const transport = {
      model: "kimi-k3.1-pro", thinking_level: "high", execution_mode: "inline",
      start_mode: "automatic", supervision_policy: "factory_v1",
    };
    const initial = github.dispatchRequests[0]!.inputs;
    expect(initial).toMatchObject({ ...transport, control_plane_run_id: parentId });
    const parent = createLifecycleRunner(harness, {
      runId: parentId, githubRunId: 9401, objective: initial.objective!, thinkingLevel: "high",
    });
    parent.start();
    await waitForPublicationState(harness, parentId, "verified");
    parentOperator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    await parentOperator.waitFor((event) => event.type === "run_finalized");
    expect((await parent.stopped).exitCode).toBe(0);
    const prior = (await server.publications.receiptForRun(parentId))!;
    const states: string[] = [];
    const observe = async (state: JiraSyncCategory, status: string) => {
      await waitForIssueStatus(harness, issue.issueId, status);
      const sync = await waitForSyncState(harness, String(item.id), (row) => row.applied_state === state);
      states.push(String(sync.applied_state));
    };
    await observe("in_review", "In Review");

    const user = { id: 77, login: "reviewer", type: "User" };
    const review = {
      id: 91, user, commit_id: prior.headSha, state: "CHANGES_REQUESTED",
      body: `@agent-actions-console private-review-fix ${webhookSecret}`,
      pull_request_url: `https://api.github.com/repos/acme/target/pulls/${prior.prNumber}`,
    };
    const payload = {
      repository: { id: 42, full_name: "acme/target" }, sender: user,
      pull_request: { number: prior.prNumber, head: { sha: prior.headSha } },
    };
    github.setFeedbackResponse("acme", "target", "collaborators/reviewer/permission", { user, permission: "write" });
    // A signed inline request whose live author differs is not authorization.
    github.setFeedbackResponse("acme", "target", "pulls/comments/91", { ...review, user: { ...user, id: 78 } });
    expect((await sendGitHubFeedback(server.url, webhookSecret, "pull_request_review_comment", {
      ...payload, action: "created", comment: review,
    })).status).toBe(202);
    await feedback.tick();
    expect(github.dispatchRequests).toHaveLength(1);
    const ignored = await harness.db.pool.query("SELECT state, result_code FROM github_feedback_deliveries");
    expect(ignored.rows).toEqual([{ state: "ignored", result_code: "unverified" }]);
    github.setFeedbackResponse("acme", "target", `pulls/${prior.prNumber}/reviews/91`, review);
    expect((await sendGitHubFeedback(server.url, webhookSecret, "pull_request_review", {
      ...payload, action: "submitted", review,
    })).status).toBe(202);
    await feedback.tick();
    expect(github.dispatchRequests).toHaveLength(2);
    const inputs = github.dispatchRequests[1]!.inputs;
    const childId = inputs.control_plane_run_id!;
    expect(childId).not.toBe(parentId);
    expect(inputs).toMatchObject({
      ...transport, target_ref: prior.headSha, objective: "Address verified pull request feedback",
    });
    const child = await harness.db.pool.query(
      `SELECT objective, feedback_actor_id, feedback_trigger, parent_run_id, publication_receipt_id, work_item_id
       FROM runs WHERE id=$1`, [childId],
    );
    expect(child.rows[0]).toMatchObject({
      feedback_actor_id: "77", feedback_trigger: "mention", parent_run_id: parentId,
      publication_receipt_id: prior.receiptId, work_item_id: item.id,
      objective: expect.stringContaining("private-review-fix"),
    });
    expect(child.rows[0].objective).not.toContain(webhookSecret);
    expect(JSON.stringify([inputs, await server.audit.listRecent()])).not.toContain("private-review-fix");
    await observe("in_progress", "In Progress");

    const targetDir = join(tempDir, "followup");
    git(tempDir, ["clone", "--quiet", "--no-checkout", bareRemote, targetDir]);
    git(targetDir, ["checkout", "--quiet", "--detach", inputs.target_ref!]);
    git(targetDir, ["remote", "set-url", "origin", "https://github.com/acme/target.git"]);
    const operator = await connectOperator(harness, childId);
    const runner = createLifecycleRunner({
      ...harness, targetDir, sessionDir: join(tempDir, "child-sessions"), artifactDir: join(tempDir, "child-artifacts"),
    }, {
      runId: childId, githubRunId: 9402, objective: inputs.objective!, pin: inputs.target_ref!, thinkingLevel: "high",
    });
    runner.start();
    const dialog = await operator.waitFor((event) => event.type === "extension_ui_request" && event.payload.method === "select");
    if (dialog.type !== "extension_ui_request") throw new Error("Expected a finish dialog");
    const choice = "Update existing pull request";
    expect(dialog.payload).toMatchObject({ title: expect.stringMatching(/^Finish approval/), options: [choice, "Keep branch (no push)"] });
    const prompts = await harness.db.pool.query(
      "SELECT request->>'message' AS message FROM commands WHERE run_id=$1 AND command_type='prompt' AND sender='bootstrap'",
      [childId],
    );
    expect(prompts.rows).toEqual([{ message: child.rows[0].objective }]);
    await waitForPublicationState(harness, childId, "awaiting_approval");
    const pending = (await server.publications.snapshotForRun(childId))!;
    expect(pending.candidate?.followup).toMatchObject({ publicationReceiptId: prior.receiptId, priorHeadSha: prior.headSha });
    expect(pending.candidate?.diff.files.map((file) => file.path)).toEqual(["review-fix.txt"]);
    expect(git(targetDir, ["branch", "--show-current"])).toBe(prior.branch);
    expect(git(targetDir, ["rev-parse", "HEAD^"])).toBe(prior.headSha);
    const remoteHead = () => git(bareRemote, ["rev-parse", `refs/heads/${prior.branch}`]);
    expect(remoteHead()).toBe(prior.headSha);
    expect(await server.publications.receiptForRun(childId)).toBeNull();
    const waiting = await waitForSyncState(harness, String(item.id), (row) =>
      row.desired_state === "waiting_for_human" && row.applied_version === row.desired_version);
    expect(waiting).toMatchObject({
      applied_state: "waiting_for_human", desired_snapshot: { runId: childId, publication: null },
    });
    expect(jira.transitionPosts.filter((post) => post.targetStatus?.name === "In Review")).toHaveLength(1);
    operator.send({
      type: "dialog_response", requestId: dialog.payload.requestId, response: { value: choice },
      publicationRequestId: pending.requestId, candidateHash: pending.candidateHash!,
    }, nextCommandId("update"));
    await operator.waitFor((event) => event.type === "workflow_report" && event.payload.reportType === "approval" &&
      event.payload.approvalKind === "finish" && event.payload.approved === true && event.payload.selectedChoice === choice);
    // Stop while waiting for publication, not after observing a receipt.
    operator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    expect(await operator.waitFor((event) => event.type === "run_finalized")).toMatchObject({
      payload: { status: "completed", finishOption: "push_pr", publicationReceipt: { runId: childId, prNumber: prior.prNumber } },
    });
    expect((await runner.stopped).exitCode).toBe(0);
    expect(await server.runs.findById(childId)).toMatchObject({ githubRunId: 9402, ref: prior.headSha, sha: prior.headSha });
    const orchestration = await server.orchestrationRepo.snapshot(childId);
    expect(orchestration).toMatchObject({
      supervisionPolicy: "factory_pr_followup_v1", factoryState: "completed", verificationException: null,
      gates: { bootstrap: "satisfied", execution: "completed", review: "completed", verification: "passed", publication: "verified" },
      approvals: [{
        kind: "finish", approved: true, selectedChoice: choice, actorId: "dev", dialogRequestId: dialog.payload.requestId,
        publicationRequestId: pending.requestId, candidateHash: pending.candidateHash, approvalConsumedAt: expect.any(String),
      }],
    });
    const originalDecision = await server.orchestrationRepo.findLatestFinishApproval(parentId);
    expect(originalDecision?.approved).toBe(true);
    expect(orchestration!.approvals[0]!.id).not.toBe(originalDecision!.id);
    expect(await server.publications.receiptForRun(parentId)).toEqual(prior);
    const updated = (await server.publications.receiptForRun(childId))!;
    expect(updated).toMatchObject({
      revision: 2, previousReceiptId: prior.receiptId, prNumber: prior.prNumber, prUrl: prior.prUrl,
      headSha: git(targetDir, ["rev-parse", "HEAD"]), baseSha: prior.baseSha, verificationSource: "github_api",
    });
    expect(remoteHead()).toBe(updated.headSha);
    expect(github.pullCreateRequests).toHaveLength(1);
    expect(github.pulls).toMatchObject([{ number: prior.prNumber, merged: false, state: "open" }]);
    await observe("in_review", "In Review");
    expect(states).toEqual(['in_review','in_progress','in_review']);
    await waitForWorkItem(harness, issue.issueId, (row) => row.run_id === childId && row.active === false);
    expect(await server.jiraOutbox.syncSnapshotForWorkItem(String(item.id))).toMatchObject({
      verifiedPublication: { receiptId: updated.receiptId, prUrl: prior.prUrl },
    });
    expect(jira.transitionPosts.filter((post) => post.targetStatus?.name === "In Review")).toHaveLength(2);
  }, 180_000);

  it(
    "runs To Do -> Ready -> supervised factory -> verified PR -> Jira In Review with no auto-merge or Done",
    async () => {
      const harness = await createLifecycleHarness({ configOverrides: {
        githubFeedback: { repositories: ["acme/target=42"], webhookSecret: "dedicated-feedback-secret-for-jira-test" },
        dispatchTimeoutMs: 60_000,
      } });
      const issue = addIssue(harness, {
        key: "PROJ-301",
        summary: "factory:push lifecycle delivery",
        description: "Build the requested feature safely.",
        acceptanceCriteria: "Feature works and tests pass.",
      });
      const sent = await sendReadyWebhook(harness, issue, "delivery-lifecycle-happy");
      expect(sent.status).toBe(202);
      const workItem = await waitForWorkItem(
        harness,
        issue.issueId,
        (row) => row.state === "dispatched",
        15_000,
      );
      const runId = String(workItem.run_id);
      const run = await harness.db.pool.query<{ objective: string }>(
        "SELECT objective FROM runs WHERE id = $1",
        [runId],
      );
      expect(harness.github.dispatchRequests).toHaveLength(1);
      expect(harness.github.dispatchRequests[0]?.inputs).toMatchObject({
        control_plane_run_id: runId,
        start_mode: "automatic",
        supervision_policy: "factory_v1",
      });
      await waitForIssueStatus(harness, issue.issueId, "In Progress");
      await waitForSyncState(harness, String(workItem.id), (row) => row.applied_state === "in_progress");

      const operator = await connectOperator(harness, runId);
      await attachApprovalResponder(harness, operator, runId, issue.issueId, {
        finishChoice: "push_pr",
        observeWaiting: true,
      });
      const runner = createLifecycleRunner(harness, {
        runId,
        githubRunId: 9301,
        objective: run.rows[0]!.objective,
      });
      runner.start();
      await waitForCondition(() => runner.currentRunId === runId, 30_000, "lifecycle runner");

      // Waiting-for-human approval maps to the configured Jira status with a bounded console link.
      await waitForIssueStatus(harness, issue.issueId, "Waiting for Human", 30_000);
      await waitForSyncState(
        harness,
        String(workItem.id),
        (row) => row.applied_state === "waiting_for_human",
      );
      await waitForCondition(
        () =>
          harness.jira
            .issueComments(issue.issueId)
            .some((comment) => JSON.stringify(comment.body).includes(`/runs/${runId}`)),
        10_000,
        "waiting-for-human comment",
      );
      await waitForCondition(async () => {
        const snapshot = await harness.server.publications.snapshotForRun(runId);
        return snapshot?.state === "verified";
      }, 60_000, "lifecycle publication verified");

      await waitForIssueStatus(harness, issue.issueId, "In Review", 20_000);
      await waitForCondition(async () => {
        const state = await harness.server.jiraOutbox.findSyncState(String(workItem.id));
        return state?.appliedState === "in_review";
      }, 20_000, "Jira In Review sync applied");
      const receipt = await harness.server.publications.receiptForRun(runId);
      expect(receipt).not.toBeNull();
      expect(receipt).toMatchObject({
        runId,
        branch: "feature/demo",
        headSha: harness.headSha,
        prUrl: "https://github.com/acme/target/pull/1",
        prState: "open",
        verificationSource: "github_api",
      });
      expect(harness.github.pulls).toHaveLength(1);
      expect(harness.github.pulls[0]?.merged).toBe(false);
      const transitions = harness.jira
        .issueComments(issue.issueId)
        .map((comment) => JSON.stringify(comment.body));
      expect(transitions.some((text) => text.includes("Pull request (GitHub-verified): https://github.com/acme/target/pull/1"))).toBe(true);
      const storedIssue = harness.jira.getIssue(issue.issueId);
      expect(storedIssue?.histories.some((history) =>
        history.items.some((item) => item.toString === "In Review"),
      )).toBe(true);
      expect(storedIssue?.histories.every((history) =>
        history.items.every((item) => item.toString !== "Done"),
      )).toBe(true);
      expect(harness.jira.transitionPosts.filter((post) => post.targetStatus?.name === "In Review")).toHaveLength(1);
      expect(harness.jira.commentCreateRequests.length).toBeGreaterThanOrEqual(2);

      // Complete the run and verify the terminal durable state stays In Review.
      operator.send({ type: "shutdown" }, nextCommandId("shutdown"));
      await operator.waitFor((event) => event.type === "run_finalized", 60_000);
      await waitForCondition(async () => {
        const result = await harness.db.pool.query<{ status: string }>(
          "SELECT status FROM runs WHERE id = $1",
          [runId],
        );
        return result.rows[0]?.status === "completed";
      }, 30_000, "run completed");
      await new Promise((resolveWait) => setTimeout(resolveWait, 200));
      expect(harness.jira.issueStatus(issue.issueId)?.name).toBe("In Review");
      expect(harness.github.pulls[0]?.merged).toBe(false);
      const detail = await fetchJson<{
        run: {
          jiraSync: {
            desiredState: string;
            appliedState: string;
            verifiedPublication: { prUrl: string; receiptId: string } | null;
          };
        };
      }>(`${harness.server.url}/api/runs/${runId}`, {
        headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
      });
      expect(detail.body.run.jiraSync).toMatchObject({
        desiredState: "in_review",
        appliedState: "in_review",
        verifiedPublication: {
          prUrl: "https://github.com/acme/target/pull/1",
          receiptId: receipt!.receiptId,
        },
      });

      // Service-account transition webhooks cannot create new work.
      const inReviewHistory = harness.jira
        .getIssue(issue.issueId)
        ?.histories.findLast((history) =>
          history.items.some((item) => item.toString === "In Review"),
        );
      expect(inReviewHistory).toBeDefined();
      const echo = await sendJiraWebhook(harness.server.url, {
        secret: WEBHOOK_SECRET,
        deliveryId: "delivery-service-account-echo",
        payload: harness.jira.buildIssueUpdatedPayload(issue.issueId, {
          history: inReviewHistory!,
        }),
      });
      expect(echo.status).toBe(202);
      await waitForCondition(async () => {
        const result = await harness.db.pool.query<{ state: string }>(
          "SELECT state FROM jira_webhook_receipts WHERE delivery_id = $1",
          ["delivery-service-account-echo"],
        );
        return result.rows[0]?.state !== undefined && result.rows[0].state !== "received" && result.rows[0].state !== "processing";
      }, 10_000, "service account echo receipt");
      const echoReceipt = await harness.db.pool.query<{ state: string; outcome_code: string }>(
        "SELECT state, outcome_code FROM jira_webhook_receipts WHERE delivery_id = $1",
        ["delivery-service-account-echo"],
      );
      expect(["rejected", "ignored", "superseded"]).toContain(echoReceipt.rows[0]?.state);
      const workItemCount = await harness.db.pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM work_items WHERE issue_id = $1",
        [issue.issueId],
      );
      expect(Number(workItemCount.rows[0]?.count)).toBe(1);

      // Human reentry cannot bypass an existing verified publication conflict.
      harness.jira.transitionIssue(issue.issueId, STATUS.todo!, defaultActor);
      const reentryHistory = harness.jira.transitionIssue(issue.issueId, STATUS.ready!, defaultActor);
      expect(
        (
          await sendJiraWebhook(harness.server.url, {
            secret: WEBHOOK_SECRET,
            deliveryId: "delivery-reentry-after-verified-pr",
            payload: harness.jira.buildIssueUpdatedPayload(issue.issueId, {
              history: reentryHistory,
              actor: defaultActor,
            }),
          })
        ).status,
      ).toBe(202);
      await waitForCondition(async () => {
        const result = await harness.db.pool.query<{ state: string; outcome_code: string }>(
          "SELECT state, outcome_code FROM jira_webhook_receipts WHERE delivery_id = $1",
          ["delivery-reentry-after-verified-pr"],
        );
        return (
          result.rows[0]?.state !== undefined &&
          result.rows[0].state !== "received" &&
          result.rows[0].state !== "processing"
        );
      }, 10_000, "verified publication conflict receipt");
      const conflictReceipt = await harness.db.pool.query<{
        state: string;
        outcome_code: string;
      }>(
        "SELECT state, outcome_code FROM jira_webhook_receipts WHERE delivery_id = $1",
        ["delivery-reentry-after-verified-pr"],
      );
      expect(conflictReceipt.rows[0]).toMatchObject({
        state: "rejected",
        outcome_code: "rejected_verified_publication_conflict",
      });
      const afterConflict = await harness.db.pool.query<{ work_items: string; runs: string }>(
        `SELECT
           (SELECT COUNT(*)::text FROM work_items WHERE issue_id = $1) AS work_items,
           (SELECT COUNT(*)::text FROM runs) AS runs`,
        [issue.issueId],
      );
      expect(afterConflict.rows[0]).toEqual({ work_items: "1", runs: "1" });

      // Queue the stale closure behind the admission's row lock. Both readers
      // see the finished parent until admission commits the child pointer.
      const { server, db } = harness;
      await server.jiraService!.close();
      await db.pool.query("UPDATE work_items SET active=true, state='dispatched' WHERE id=$1", [workItem.id]);
      const blocker = await db.pool.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT id FROM work_items WHERE id=$1 FOR UPDATE", [workItem.id]);
        const iterate = () => fetch(`${server.url}/api/runs/${runId}/iterate`, {
          method: "POST", headers: { authorization: `Bearer ${DEV_OPERATOR_TOKEN}`, "idempotency-key": randomUUID() },
        });
        const waiting = (count: number) => waitForCondition(async () => {
          const blocked = await db.pool.query(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
            AND wait_event_type='Lock' AND query LIKE '%work_items%'`);
          return blocked.rows.length >= count;
        }, 5_000, "work item lock wait");
        const iteration = iterate();
        await waiting(1);
        const staleClosure = server.jiraRepo.closeEndedWorkItems();
        await waiting(2);
        await blocker.query("COMMIT");
        const response = await iteration;
        expect(response.status).toBe(202);
        const { runId: child } = await response.json() as { runId: string };
        expect(await staleClosure).toBe(0);
        const linked = await server.jiraRepo.findWorkItemById(String(workItem.id));
        expect(linked).toMatchObject({ runId: child, active: true, publicationRef: null,
          priorPublicationRef: { receiptId: receipt!.receiptId } });
        expect((await server.runs.findById(child))?.workItemId).toBe(workItem.id);
        const { desiredState } = (await server.jiraOutbox.syncSnapshotForWorkItem(String(workItem.id)))!;
        expect(desiredState).toBe('in_progress');
        await db.pool.query("UPDATE runs SET status='failed', ended_at=now() WHERE id=$1", [child]);
        await server.jiraRepo.closeEndedWorkItems();
        expect((await iterate()).status).toBe(202);
      } finally {
        await blocker.query("ROLLBACK");
        blocker.release();
      }

      // No secrets, raw issue content, or credentials in DB/audit/outbox/comments.
      const scans = await Promise.all([
        harness.db.pool.query("SELECT row_to_json(o)::text AS text FROM jira_outbox_operations o"),
        harness.db.pool.query("SELECT row_to_json(w)::text AS text FROM jira_work_item_sync_states w"),
        harness.db.pool.query("SELECT row_to_json(a)::text AS text FROM audit_log a"),
        harness.db.pool.query("SELECT row_to_json(c)::text AS text FROM commands c"),
      ]);
      const allText = scans.map((scan) => scan.rows.map((row) => String(row.text)).join("\n")).join("\n");
      expect(allText).not.toContain(WEBHOOK_SECRET);
      expect(allText).not.toContain(API_TOKEN);
      const noRawContentScans = await Promise.all([
        harness.db.pool.query("SELECT row_to_json(o)::text AS text FROM jira_outbox_operations o"),
        harness.db.pool.query("SELECT row_to_json(w)::text AS text FROM jira_work_item_sync_states w"),
        harness.db.pool.query("SELECT row_to_json(a)::text AS text FROM audit_log a"),
      ]);
      const noRawContentText = noRawContentScans
        .map((scan) => scan.rows.map((row) => String(row.text)).join("\n"))
        .join("\n");
      expect(noRawContentText).not.toContain("Build the requested feature safely.");
      expect(noRawContentText).not.toContain("Feature works and tests pass.");
      for (const comment of harness.jira.issueComments(issue.issueId)) {
        const text = JSON.stringify(comment.body);
        expect(text).not.toContain("Build the requested feature safely.");
        expect(text).not.toContain(WEBHOOK_SECRET);
        expect(text).not.toContain(API_TOKEN);
      }
    },
    180_000,
  );

  it(
    "retries transient failures with Retry-After, dead-letters permanent failures, and keeps unrelated issues moving",
    async () => {
      const harness = await createLifecycleHarness({
        jiraOverrides: {
          syncMaxAttempts: 3,
          syncIntervalMs: 50,
          syncRetryBaseDelayMs: 600,
          syncRetryMaxDelayMs: 1_200,
        },
      });

      // Issue A: repeated 500s while issue B proceeds independently.
      const issueA = addIssue(harness, { key: "PROJ-401" });
      const issueB = addIssue(harness, { key: "PROJ-402" });
      harness.jira.failNextTransitionPosts(2, 500, { issueId: issueA.issueId });
      const [webhookA, webhookB] = await Promise.all([
        sendReadyWebhook(harness, issueA, "delivery-retry-a"),
        sendReadyWebhook(harness, issueB, "delivery-retry-b"),
      ]);
      expect(webhookA.status).toBe(202);
      expect(webhookB.status).toBe(202);
      const workA = await waitForWorkItem(harness, issueA.issueId, (row) => row.state === "dispatched");
      await waitForWorkItem(harness, issueB.issueId, (row) => row.state === "dispatched");
      await waitForIssueStatus(harness, issueB.issueId, "In Progress", 5_000);
      expect(harness.jira.issueStatus(issueA.issueId)?.name).not.toBe("In Progress");
      await waitForIssueStatus(harness, issueA.issueId, "In Progress", 15_000);
      await waitForCondition(async () => {
        const result = await harness.db.pool.query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM audit_log WHERE action = 'jira_sync_retry' AND details->>'issueKey' = 'PROJ-401'",
        );
        return Number(result.rows[0]?.count ?? 0) >= 1;
      }, 5_000, "issue A retry audit");
      await waitForCondition(async () => {
        const result = await harness.db.pool.query<{ state: string }>(
          "SELECT state FROM jira_outbox_operations WHERE work_item_id = $1 ORDER BY seq DESC LIMIT 1",
          [String(workA.id)],
        );
        return result.rows[0]?.state === "completed";
      }, 10_000, "issue A eventual completion");
      expect(harness.jira.transitionPosts.filter((post) => post.issueId === issueA.issueId && post.targetStatus?.name === "In Progress")).toHaveLength(1);

      // Issue C: 429 honors Retry-After before retrying.
      const issueC = addIssue(harness, { key: "PROJ-403" });
      harness.jira.failNextTransitionPosts(1, 429, {
        issueId: issueC.issueId,
        retryAfterSeconds: 1,
      });
      expect((await sendReadyWebhook(harness, issueC, "delivery-retry-c")).status).toBe(202);
      const workC = await waitForWorkItem(harness, issueC.issueId, (row) => row.state === "dispatched");
      await waitForCondition(async () => {
        const result = await harness.db.pool.query<{ delay_ms: string | null }>(
          `SELECT (details->>'delayMs')::text AS delay_ms
           FROM audit_log
           WHERE action = 'jira_sync_retry'
             AND details->>'issueKey' = 'PROJ-403'
             AND details->>'errorCategory' = 'rate_limited'
             AND (details->>'delayMs')::int >= 900
           LIMIT 1`,
        );
        return result.rows.length > 0;
      }, 8_000, "429 retry-after delay");
      await waitForIssueStatus(harness, issueC.issueId, "In Progress", 15_000);
      await waitForCondition(async () => {
        const result = await harness.db.pool.query<{ state: string }>(
          "SELECT state FROM jira_outbox_operations WHERE work_item_id = $1 ORDER BY seq DESC LIMIT 1",
          [String(workC.id)],
        );
        return result.rows[0]?.state === "completed";
      }, 15_000, "429 eventual completion");

      // Issue D: each HTTP/network error class follows permanent-vs-retry policy.
      const issueD = addIssue(harness, { key: "PROJ-404" });
      expect((await sendReadyWebhook(harness, issueD, "delivery-retry-d")).status).toBe(202);
      const workD = await waitForWorkItem(harness, issueD.issueId, (row) => row.state === "dispatched");
      const runD = String(workD.run_id);
      await waitForIssueStatus(harness, issueD.issueId, "In Progress", 10_000);
      const specs: Array<{
        status: number;
        expectedCategory: string;
        permanent: boolean;
        nextRunStatus: string;
        targetStatus: string;
        transitionId: string;
      }> = [
        { status: 401, expectedCategory: "auth", permanent: true, nextRunStatus: "waiting_for_input", targetStatus: "Waiting for Human", transitionId: "23" },
        { status: 403, expectedCategory: "auth", permanent: true, nextRunStatus: "running", targetStatus: "In Progress", transitionId: "22" },
        { status: 404, expectedCategory: "not_found", permanent: true, nextRunStatus: "waiting_for_input", targetStatus: "Waiting for Human", transitionId: "23" },
        { status: 409, expectedCategory: "conflict", permanent: false, nextRunStatus: "running", targetStatus: "In Progress", transitionId: "22" },
        { status: 422, expectedCategory: "validation", permanent: true, nextRunStatus: "waiting_for_input", targetStatus: "Waiting for Human", transitionId: "23" },
        { status: 429, expectedCategory: "rate_limited", permanent: false, nextRunStatus: "running", targetStatus: "In Progress", transitionId: "22" },
        { status: 500, expectedCategory: "server_error", permanent: false, nextRunStatus: "waiting_for_input", targetStatus: "Waiting for Human", transitionId: "23" },
        { status: 0, expectedCategory: "network", permanent: false, nextRunStatus: "running", targetStatus: "In Progress", transitionId: "22" },
      ];
      for (const spec of specs) {
        const beforeCount = await harness.db.pool.query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM jira_outbox_operations WHERE work_item_id = $1",
          [String(workD.id)],
        );
        harness.jira.failNextTransitionPosts(1, spec.status, { issueId: issueD.issueId });
        await harness.db.pool.query("UPDATE runs SET status = $2, updated_at = now() WHERE id = $1", [
          runD,
          spec.nextRunStatus,
        ]);
        await waitForCondition(async () => {
          const result = await harness.db.pool.query<{
            state: string;
            last_error_category: string | null;
            attempts: number;
          }>(
            `SELECT state, last_error_category, attempts
             FROM jira_outbox_operations
             WHERE work_item_id = $1
             ORDER BY seq DESC LIMIT 1`,
            [String(workD.id)],
          );
          const row = result.rows[0];
          if (!row) return false;
          if (spec.permanent) {
            return (
              row.state === "dead_letter" &&
              row.last_error_category === spec.expectedCategory &&
              Number(row.attempts) === 1
            );
          }
          return (
            row.state === "completed" &&
            Number(row.attempts) >= 2 &&
            Number(
              (
                await harness.db.pool.query<{ count: string }>(
                  "SELECT COUNT(*)::text AS count FROM jira_outbox_operations WHERE work_item_id = $1",
                  [String(workD.id)],
                )
              ).rows[0]?.count ?? 0,
            ) > Number(beforeCount.rows[0]?.count ?? 0)
          );
        }, 12_000, `Jira failure ${spec.status}`);
        if (spec.permanent) {
          const retry = await fetchJson<Record<string, unknown>>(
            `${harness.server.url}/api/runs/${runD}/jira-sync/retry`,
            {
              method: "POST",
              headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
            },
          );
          expect(retry.status).toBe(200);
          await waitForIssueStatus(harness, issueD.issueId, spec.targetStatus, 10_000);
          await waitForCondition(async () => {
            const result = await harness.db.pool.query<{ state: string }>(
              "SELECT state FROM jira_outbox_operations WHERE work_item_id = $1 ORDER BY seq DESC LIMIT 1",
              [String(workD.id)],
            );
            return result.rows[0]?.state === "completed";
          }, 10_000, `retry completion ${spec.status}`);
        } else {
          await waitForIssueStatus(harness, issueD.issueId, spec.targetStatus, 10_000);
        }
      }

      // Retry budget exhaustion becomes dead-letter and is recoverable via admin retry.
      const afterLoop = await harness.db.pool.query<{ state: string }>(
        "SELECT state FROM jira_outbox_operations WHERE work_item_id = $1 ORDER BY seq DESC LIMIT 1",
        [String(workD.id)],
      );
      expect(afterLoop.rows[0]?.state).toBe("completed");
      harness.jira.failNextTransitionPosts(3, 500, { issueId: issueD.issueId });
      await harness.db.pool.query("UPDATE runs SET status = 'waiting_for_input', updated_at = now() WHERE id = $1", [runD]);
      await waitForCondition(async () => {
        const result = await harness.db.pool.query<{
          state: string;
          last_error_category: string | null;
          attempts: number;
        }>(
          `SELECT state, last_error_category, attempts
           FROM jira_outbox_operations WHERE work_item_id = $1 ORDER BY seq DESC LIMIT 1`,
          [String(workD.id)],
        );
        const row = result.rows[0];
        return (
          row?.state === "dead_letter" &&
          row.last_error_category === "server_error" &&
          Number(row.attempts) === 3
        );
      }, 12_000, "retry exhaustion dead letter");
      const exhaustRetry = await fetchJson<Record<string, unknown>>(
        `${harness.server.url}/api/runs/${runD}/jira-sync/retry`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
        },
      );
      expect(exhaustRetry.status).toBe(200);
      await waitForIssueStatus(harness, issueD.issueId, "Waiting for Human", 10_000);

      // Metrics are content-free and cover retries/dead letters.
      const metrics = await fetchJson<{ metrics: { counters: Record<string, number> } }>(
        `${harness.server.url}/api/metrics`,
        { headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` } },
      );
      expect(metrics.body.metrics.counters.jira_sync_retries_total).toBeGreaterThan(0);
      expect(metrics.body.metrics.counters.jira_sync_dead_letters_total).toBeGreaterThan(0);
      const metricsText = JSON.stringify(metrics.body);
      expect(metricsText).not.toContain("PROJ-40");
      expect(metricsText).not.toContain(WEBHOOK_SECRET);
      expect(metricsText).not.toContain(API_TOKEN);
    },
    120_000,
  );

  it("deduplicates uncertain transition/comment retries and supersedes stale out-of-order operations", async () => {
    const harness = await createLifecycleHarness({
      maxRunsPerRepository: 1,
      jiraOverrides: {
        syncMaxAttempts: 5,
        syncIntervalMs: 50,
        syncRetryBaseDelayMs: 50,
        syncRetryMaxDelayMs: 100,
      },
    });
    await harness.db.pool.query(
      `INSERT INTO runs (id, repository_owner, repository_name, repository_id,
         workflow_repository_owner, workflow_repository_name, workflow_repository_id,
         ref, sha, status)
       VALUES ($1, 'acme', 'target', 42, 'acme', 'target', 42, 'refs/heads/main', $2, 'running')`,
      [randomUUID(), "c".repeat(40)],
    );
    const issue = addIssue(harness, { key: "PROJ-501" });
    harness.jira.failNextTransitionPosts(1, 500, {
      issueId: issue.issueId,
      applyFirst: true,
    });
    harness.jira.failNextCommentCreates(1, 500, {
      issueId: issue.issueId,
      createFirst: true,
    });
    const deliveryId = "delivery-uncertain-1";
    expect((await sendReadyWebhook(harness, issue, deliveryId)).status).toBe(202);
    const workItem = await waitForWorkItem(harness, issue.issueId, (row) => row.state === "queued");
    await waitForIssueStatus(harness, issue.issueId, "Agent Queued", 10_000);
    await waitForCondition(async () => {
      const result = await harness.db.pool.query<{ state: string; attempts: number }>(
        "SELECT state, attempts FROM jira_outbox_operations WHERE work_item_id = $1 ORDER BY seq DESC LIMIT 1",
        [String(workItem.id)],
      );
      return result.rows[0]?.state === "completed" && Number(result.rows[0]?.attempts) >= 3;
    }, 15_000, "uncertain retry completion");
    expect(harness.jira.issueComments(issue.issueId)).toHaveLength(1);
    expect(
      harness.jira.records.filter(
        (record) => record.method === "POST" && record.path.endsWith("/transitions"),
      ),
    ).toHaveLength(1);
    expect(
      harness.jira.records.filter(
        (record) => record.method === "POST" && record.path.endsWith("/comment"),
      ),
    ).toHaveLength(1);
    const retries = await harness.db.pool.query<{ details: Record<string, unknown> }>(
      "SELECT details FROM audit_log WHERE action = 'jira_sync_retry' AND details->>'issueKey' = 'PROJ-501'",
    );
    expect(retries.rows.length).toBeGreaterThanOrEqual(2);
    const lastOp = await harness.db.pool.query<{ external_result: Record<string, unknown> }>(
      "SELECT external_result FROM jira_outbox_operations WHERE work_item_id = $1 ORDER BY seq DESC LIMIT 1",
      [String(workItem.id)],
    );
    expect(lastOp.rows[0]?.external_result).toMatchObject({ commentReused: true });

    // Duplicate and repeated deliveries do not create work, transitions, or comments.
    const replay = await sendJiraWebhook(harness.server.url, {
      secret: WEBHOOK_SECRET,
      deliveryId,
      payload: harness.jira.buildIssueUpdatedPayload(issue.issueId, {
        actor: issue.actor,
        history: issue.history!,
      }),
    });
    expect(replay.status).toBe(202);
    expect(replay.body).toMatchObject({ duplicate: true });
    const second = await sendReadyWebhook(harness, issue, "delivery-uncertain-2");
    expect(second.status).toBe(202);
    await waitForCondition(async () => {
      const result = await harness.db.pool.query<{ state: string }>(
        "SELECT state FROM jira_webhook_receipts WHERE delivery_id = $1",
        ["delivery-uncertain-2"],
      );
      const state = result.rows[0]?.state;
      return state !== undefined && state !== "received" && state !== "processing";
    }, 10_000, "second delivery");
    const secondReceipt = await harness.db.pool.query<{ state: string; outcome_code: string }>(
      "SELECT state, outcome_code FROM jira_webhook_receipts WHERE delivery_id = $1",
      ["delivery-uncertain-2"],
    );
    expect(secondReceipt.rows[0]?.state).toBe("superseded");
    const countRows = await harness.db.pool.query<{ work_items: string; ops: string }>(
      `SELECT
         (SELECT COUNT(*)::text FROM work_items WHERE issue_id = $1) AS work_items,
         (SELECT COUNT(*)::text FROM jira_outbox_operations WHERE work_item_id = $2) AS ops`,
      [issue.issueId, String(workItem.id)],
    );
    expect(countRows.rows[0]).toMatchObject({ work_items: "1" });
    expect(harness.jira.issueComments(issue.issueId)).toHaveLength(1);
    expect(
      harness.jira.records.filter(
        (record) => record.method === "POST" && record.path.endsWith("/transitions"),
      ),
    ).toHaveLength(1);
    expect(
      harness.jira.records.filter(
        (record) => record.method === "POST" && record.path.endsWith("/comment"),
      ),
    ).toHaveLength(1);

    // Release capacity so the work item advances to In Progress.
    await harness.db.pool.query(
      "UPDATE runs SET status = 'completed', ended_at = now(), updated_at = now() WHERE status = 'running'",
    );
    await waitForWorkItem(harness, issue.issueId, (row) => row.state === "dispatched");
    await waitForIssueStatus(harness, issue.issueId, "In Progress", 10_000);
    await waitForSyncState(
      harness,
      String(workItem.id),
      (row) => row.applied_state === "in_progress",
    );
    expect(
      harness.jira.records.filter(
        (record) => record.method === "POST" && record.path.endsWith("/transitions"),
      ),
    ).toHaveLength(2);
    const opCountBeforeStale = await harness.db.pool.query<{ ops: string }>(
      "SELECT COUNT(*)::text AS ops FROM jira_outbox_operations WHERE work_item_id = $1",
      [String(workItem.id)],
    );

    // Requeueing an old source revision must be superseded, never applied backwards.
    const oldOp = await harness.db.pool.query<{ id: string }>(
      "SELECT id FROM jira_outbox_operations WHERE work_item_id = $1 ORDER BY seq ASC LIMIT 1",
      [String(workItem.id)],
    );
    await harness.db.pool.query(
      `UPDATE jira_outbox_operations SET
         state = 'pending',
         attempts = 0,
         lease_owner = NULL,
         lease_expires_at = NULL,
         next_attempt_at = now(),
         last_error_category = NULL,
         last_error_code = NULL,
         updated_at = now()
       WHERE id = $1`,
      [oldOp.rows[0]!.id],
    );
    await harness.server.jiraSyncService?.tick();
    await waitForCondition(async () => {
      const result = await harness.db.pool.query<{ state: string }>(
        "SELECT state FROM jira_outbox_operations WHERE id = $1",
        [oldOp.rows[0]!.id],
      );
      return result.rows[0]?.state === "superseded";
    }, 5_000, "stale operation superseded");
    expect(harness.jira.issueStatus(issue.issueId)?.name).toBe("In Progress");
    const opCountAfter = await harness.db.pool.query<{ ops: string }>(
      "SELECT COUNT(*)::text AS ops FROM jira_outbox_operations WHERE work_item_id = $1",
      [String(workItem.id)],
    );
    expect(Number(opCountAfter.rows[0]?.ops)).toBe(
      Number(opCountBeforeStale.rows[0]?.ops),
    );
    expect(
      harness.jira.records.filter(
        (record) => record.method === "POST" && record.path.endsWith("/transitions"),
      ),
    ).toHaveLength(2);
  }, 90_000);

  it("supports validation dry-run and staged enabled/dry-run/enabled rollout with restart recovery", async () => {
    const dryHarness = await createLifecycleHarness({ dryRun: true });
    const dryIssue = addIssue(dryHarness, { key: "PROJ-601" });
    expect((await sendReadyWebhook(dryHarness, dryIssue, "delivery-dry-1")).status).toBe(202);
    await waitForCondition(async () => {
      const result = await dryHarness.db.pool.query<{ state: string; outcome_code: string }>(
        "SELECT state, outcome_code FROM jira_webhook_receipts WHERE delivery_id = $1",
        ["delivery-dry-1"],
      );
      return result.rows[0]?.state === "completed" && result.rows[0]?.outcome_code === "dry_run_validated";
    }, 10_000, "dry-run receipt");
    const dryCounts = await dryHarness.db.pool.query<{ work_items: string; runs: string; ops: string }>(
      `SELECT
         (SELECT COUNT(*)::text FROM work_items) AS work_items,
         (SELECT COUNT(*)::text FROM runs) AS runs,
         (SELECT COUNT(*)::text FROM jira_outbox_operations) AS ops`,
    );
    expect(dryCounts.rows[0]).toEqual({ work_items: "0", runs: "0", ops: "0" });
    expect(dryHarness.github.dispatchRequests).toHaveLength(0);
    expect(dryHarness.jira.issueStatus(dryIssue.issueId)?.name).toBe("Ready for Agent");
    expect(dryHarness.jira.transitionPosts).toHaveLength(0);
    expect(dryHarness.jira.commentCreateRequests).toHaveLength(0);
    await waitForCondition(async () => {
      const result = await dryHarness.db.pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM audit_log WHERE action = 'jira_intake_dry_run'",
      );
      return Number(result.rows[0]?.count ?? 0) >= 1;
    }, 5_000, "dry-run audit");
    const drySession = await fetchJson<{ rollout: Record<string, unknown> }>(
      `${dryHarness.server.url}/api/session`,
      { headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` } },
    );
    expect(drySession.body.rollout).toMatchObject({
      jiraEnabled: true,
      jiraDryRun: true,
      jiraSyncMode: "dry_run",
      publishingEnabled: true,
    });

    const harness = await createLifecycleHarness({ syncMode: "disabled" });
    const issue = addIssue(harness, { key: "PROJ-602" });
    expect((await sendReadyWebhook(harness, issue, "delivery-staged-1")).status).toBe(202);
    const workItem = await waitForWorkItem(harness, issue.issueId, (row) => row.state === "dispatched");
    await waitForCondition(async () => {
      const result = await harness.db.pool.query<{ state: string; desired_state: string }>(
        `SELECT state, desired_state FROM jira_outbox_operations
         WHERE work_item_id = $1 ORDER BY seq DESC LIMIT 1`,
        [String(workItem.id)],
      );
      return (
        result.rows[0]?.state === "pending" &&
        result.rows[0]?.desired_state === "in_progress"
      );
    }, 10_000, "disabled sync pending operation");
    expect(harness.jira.issueStatus(issue.issueId)?.name).toBe("Ready for Agent");
    expect(harness.jira.transitionPosts).toHaveLength(0);
    const runBefore = await harness.db.pool.query<{ status: string; ended_at: Date | null }>(
      "SELECT status, ended_at FROM runs WHERE work_item_id = $1",
      [String(workItem.id)],
    );
    expect(runBefore.rows[0]?.status).toBe("queued");
    expect(runBefore.rows[0]?.ended_at).toBeNull();

    // Simulate a crashed worker lease while sync was disabled.
    const pendingOp = await harness.db.pool.query<{ id: string }>(
      `SELECT id FROM jira_outbox_operations
       WHERE work_item_id = $1 AND state = 'pending' ORDER BY seq DESC LIMIT 1`,
      [String(workItem.id)],
    );
    await harness.db.pool.query(
      `UPDATE jira_outbox_operations SET
         state = 'processing',
         lease_owner = 'crashed-worker',
         lease_expires_at = now() - interval '1 minute',
         attempts = 1
       WHERE id = $1`,
      [pendingOp.rows[0]!.id],
    );
    await harness.server.close();

    const dryRunConfig: ControlPlaneConfig = {
      ...harness.config,
      jira: { ...harness.config.jira!, syncMode: "dry_run", dryRun: false },
    };
    const dryRunServer = await harness.spawnServer(dryRunConfig);
    await waitForCondition(async () => {
      const result = await harness.db.pool.query<{
        state: string;
        external_result: Record<string, unknown> | null;
      }>(
        "SELECT state, external_result FROM jira_outbox_operations WHERE id = $1",
        [pendingOp.rows[0]!.id],
      );
      return (
        result.rows[0]?.state === "simulated" &&
        result.rows[0]?.external_result?.dryRun === true
      );
    }, 10_000, "sync dry-run simulation");
    expect(harness.jira.issueStatus(issue.issueId)?.name).toBe("Ready for Agent");
    expect(harness.jira.transitionPosts).toHaveLength(0);
    expect(harness.jira.commentCreateRequests).toHaveLength(0);
    const simOp = await harness.db.pool.query<{ external_result: Record<string, unknown> }>(
      "SELECT external_result FROM jira_outbox_operations WHERE id = $1",
      [pendingOp.rows[0]!.id],
    );
    expect(simOp.rows[0]?.external_result).toMatchObject({
      dryRun: true,
      desiredState: "in_progress",
      targetStatusName: "In Progress",
    });
    const runDuringDry = await harness.db.pool.query<{ status: string; ended_at: Date | null }>(
      "SELECT status, ended_at FROM runs WHERE work_item_id = $1",
      [String(workItem.id)],
    );
    expect(runDuringDry.rows[0]?.ended_at).toBeNull();
    await dryRunServer.close();

    // Disabling intake/sync entirely preserves persisted outbound metadata and active runs.
    const intakeDisabledConfig: ControlPlaneConfig = { ...harness.config };
    delete intakeDisabledConfig.jira;
    const intakeDisabledServer = await harness.spawnServer(intakeDisabledConfig);
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    expect(await harness.db.pool.query<{ state: string }>(
      "SELECT state FROM jira_outbox_operations WHERE id = $1",
      [pendingOp.rows[0]!.id],
    ).then((result) => result.rows[0]?.state)).toBe("simulated");
    expect(harness.jira.transitionPosts).toHaveLength(0);
    const runWhileDisabled = await harness.db.pool.query<{ ended_at: Date | null }>(
      "SELECT ended_at FROM runs WHERE work_item_id = $1",
      [String(workItem.id)],
    );
    expect(runWhileDisabled.rows[0]?.ended_at).toBeNull();
    await intakeDisabledServer.close();

    const enabledConfig: ControlPlaneConfig = {
      ...harness.config,
      jira: { ...harness.config.jira!, syncMode: "enabled" },
    };
    const enabledServer = await harness.spawnServer(enabledConfig);
    await waitForIssueStatus(harness, issue.issueId, "In Progress", 10_000);
    await waitForSyncState(
      harness,
      String(workItem.id),
      (row) => row.applied_state === "in_progress",
    );
    expect(harness.jira.transitionPosts).toHaveLength(1);
    expect(harness.jira.commentCreateRequests).toHaveLength(0);
    const opCountBeforeRestart = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM jira_outbox_operations WHERE work_item_id = $1",
      [String(workItem.id)],
    );
    await enabledServer.close();

    // Restart after a completed Jira transition: no replay/duplicate work.
    const restarted = await harness.spawnServer(enabledConfig);
    await restarted.jiraSyncService?.tick();
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    expect(harness.jira.issueStatus(issue.issueId)?.name).toBe("In Progress");
    expect(harness.jira.transitionPosts).toHaveLength(1);
    expect(harness.jira.commentCreateRequests).toHaveLength(0);
    expect(harness.github.dispatchRequests).toHaveLength(1);
    const opCountAfterRestart = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM jira_outbox_operations WHERE work_item_id = $1",
      [String(workItem.id)],
    );
    expect(opCountAfterRestart.rows[0]?.count).toBe(opCountBeforeRestart.rows[0]?.count);
    const runsAfterRestart = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM runs WHERE work_item_id = $1 AND ended_at IS NULL",
      [String(workItem.id)],
    );
    expect(Number(runsAfterRestart.rows[0]?.count)).toBe(1);
  }, 90_000);

  it("never turns withdrawal, cancellation, checkpoint, unverified PR, or publication failure into In Review", async () => {
    const harness = await createLifecycleHarness({
      maxRunsPerRepository: 1,
      jiraOverrides: {
        maxDispatchAttempts: 50,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 200,
      },
    });
    const blockerId = randomUUID();
    await harness.db.pool.query(
      `INSERT INTO runs (id, repository_owner, repository_name, repository_id,
         workflow_repository_owner, workflow_repository_name, workflow_repository_id,
         ref, sha, status)
       VALUES ($1, 'acme', 'target', 42, 'acme', 'target', 42, 'refs/heads/main', $2, 'running')`,
      [blockerId, "d".repeat(40)],
    );

    // 1. Ready withdrawal before dispatch cancels queued work and syncs Cancelled.
    const before = addIssue(harness, { key: "PROJ-701" });
    expect((await sendReadyWebhook(harness, before, "delivery-withdraw-before")).status).toBe(202);
    await waitForWorkItem(harness, before.issueId, (row) => row.state === "queued");
    await waitForIssueStatus(harness, before.issueId, "Agent Queued");
    const leaveHistory = harness.jira.transitionIssue(before.issueId, STATUS.todo!, defaultActor);
    expect(
      (
        await sendJiraWebhook(harness.server.url, {
          secret: WEBHOOK_SECRET,
          deliveryId: "delivery-withdraw-before-leave",
          payload: harness.jira.buildIssueUpdatedPayload(before.issueId, {
            history: leaveHistory,
            actor: defaultActor,
          }),
        })
      ).status,
    ).toBe(202);
    await waitForWorkItem(harness, before.issueId, (row) => row.state === "cancelled");
    await waitForIssueStatus(harness, before.issueId, "Cancelled", 10_000);
    expect(harness.github.dispatchRequests).toHaveLength(0);
    await harness.db.pool.query(
      "UPDATE runs SET status = 'completed', ended_at = now(), updated_at = now() WHERE id = $1",
      [blockerId],
    );

    // 2. Withdrawal after dispatch does not auto-cancel the live run; admin cancel does.
    const after = addIssue(harness, { key: "PROJ-702" });
    expect((await sendReadyWebhook(harness, after, "delivery-withdraw-after")).status).toBe(202);
    const workAfter = await waitForWorkItem(harness, after.issueId, (row) => row.state === "dispatched");
    const runAfter = String(workAfter.run_id);
    await waitForIssueStatus(harness, after.issueId, "In Progress", 10_000);
    const afterLeaveHistory = harness.jira.transitionIssue(after.issueId, STATUS.todo!, defaultActor);
    expect(
      (
        await sendJiraWebhook(harness.server.url, {
          secret: WEBHOOK_SECRET,
          deliveryId: "delivery-withdraw-after-leave",
          payload: harness.jira.buildIssueUpdatedPayload(after.issueId, {
            history: afterLeaveHistory,
            actor: defaultActor,
          }),
        })
      ).status,
    ).toBe(202);
    await waitForCondition(async () => {
      const result = await harness.db.pool.query<{
        withdrawn_after_dispatch_at: Date | null;
        state: string;
      }>("SELECT withdrawn_after_dispatch_at, state FROM work_items WHERE id = $1", [
        String(workAfter.id),
      ]);
      return (
        result.rows[0]?.withdrawn_after_dispatch_at !== null &&
        result.rows[0]?.state === "dispatched"
      );
    }, 10_000, "post-dispatch withdrawal recorded");
    const runStillActive = await harness.db.pool.query<{ status: string; ended_at: Date | null }>(
      "SELECT status, ended_at FROM runs WHERE id = $1",
      [runAfter],
    );
    expect(runStillActive.rows[0]?.ended_at).toBeNull();
    await waitForIssueStatus(harness, after.issueId, "In Progress", 10_000);
    await waitForCondition(
      () =>
        harness.jira
          .issueComments(after.issueId)
          .some((comment) =>
            JSON.stringify(comment.body).includes("left Ready after dispatch"),
          ),
      10_000,
      "post-dispatch withdrawal comment",
    );
    expect(harness.jira.issueStatus(after.issueId)?.name).toBe("In Progress");
    const cancelResponse = await fetchJson<{ run: { status: string } }>(
      `${harness.server.url}/api/runs/${runAfter}/cancel`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
      },
    );
    expect(cancelResponse.status).toBe(202);
    await waitForWorkItem(harness, after.issueId, (row) => row.state === "cancelled");
    await waitForIssueStatus(harness, after.issueId, "Cancelled", 10_000);
    expect(harness.jira.issueStatus(after.issueId)?.name).not.toBe("In Review");

    // 3. Checkpoint maps to Agent Paused and never auto-resumes.
    const checkpoint = addIssue(harness, { key: "PROJ-703" });
    expect((await sendReadyWebhook(harness, checkpoint, "delivery-checkpoint")).status).toBe(202);
    const workCheckpoint = await waitForWorkItem(
      harness,
      checkpoint.issueId,
      (row) => row.state === "dispatched",
    );
    const checkpointRun = String(workCheckpoint.run_id);
    await waitForIssueStatus(harness, checkpoint.issueId, "In Progress", 10_000);
    await harness.db.pool.query(
      `UPDATE runs SET status = 'checkpointed', ended_at = now(),
         result = '{"status":"checkpointed","reason":"checkpoint_deadline"}'::jsonb,
         updated_at = now()
       WHERE id = $1`,
      [checkpointRun],
    );
    await harness.server.jiraRepo.closeEndedWorkItems(100);
    await waitForIssueStatus(harness, checkpoint.issueId, "Agent Paused", 10_000);
    await waitForWorkItem(harness, checkpoint.issueId, (row) => row.state === "checkpointed");
    const noResume = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM runs WHERE work_item_id = $1",
      [String(workCheckpoint.id)],
    );
    expect(Number(noResume.rows[0]?.count)).toBe(1);

    // 4. Agent-reported PR with push_pr but no verified receipt never reaches In Review.
    const unverified = addIssue(harness, { key: "PROJ-704" });
    expect((await sendReadyWebhook(harness, unverified, "delivery-unverified")).status).toBe(202);
    const workUnverified = await waitForWorkItem(
      harness,
      unverified.issueId,
      (row) => row.state === "dispatched",
    );
    const unverifiedRun = String(workUnverified.run_id);
    await waitForIssueStatus(harness, unverified.issueId, "In Progress", 10_000);
    await harness.db.pool.query(
      `UPDATE runs SET status = 'completed', ended_at = now(),
         branch = 'feature/agent-reported',
         pull_request = '{"url":"https://github.com/acme/target/pull/999","number":999,"verified":false,"source":"reported"}'::jsonb,
         result = '{"status":"completed","reason":"normal_completion","finishOption":"push_pr","pullRequest":{"url":"https://github.com/acme/target/pull/999","number":999,"verified":false,"source":"reported"}}'::jsonb,
         updated_at = now()
       WHERE id = $1`,
      [unverifiedRun],
    );
    await harness.db.pool.query(
      "UPDATE run_orchestration SET finish_option = 'push_pr', publication_state = 'failed', updated_at = now() WHERE run_id = $1",
      [unverifiedRun],
    );
    await harness.server.jiraRepo.closeEndedWorkItems(100);
    await waitForIssueStatus(harness, unverified.issueId, "Agent Failed", 10_000);
    await waitForCondition(async () => {
      const result = await harness.db.pool.query<{ desired_state: string }>(
        "SELECT desired_state FROM jira_work_item_sync_states WHERE work_item_id = $1",
        [String(workUnverified.id)],
      );
      return result.rows[0]?.desired_state === "failed";
    }, 10_000, "unverified PR maps failed");
    expect(harness.jira.issueStatus(unverified.issueId)?.name).not.toBe("In Review");
    expect(
      harness.jira
        .issueComments(unverified.issueId)
        .some((comment) => JSON.stringify(comment.body).includes("/pull/999")),
    ).toBe(false);

    // 5. Publication failure maps to Agent Failed without a PR claim.
    const pubFailed = addIssue(harness, { key: "PROJ-705" });
    expect((await sendReadyWebhook(harness, pubFailed, "delivery-pub-failed")).status).toBe(202);
    const workPubFailed = await waitForWorkItem(
      harness,
      pubFailed.issueId,
      (row) => row.state === "dispatched",
    );
    const pubRun = String(workPubFailed.run_id);
    await waitForIssueStatus(harness, pubFailed.issueId, "In Progress", 10_000);
    await harness.db.pool.query(
      `INSERT INTO publication_requests
         (id, run_id, repository_owner, repository_name, repository_id,
          idempotency_key, publishable, status, failure_code, failure_message,
          failure_retryable)
       VALUES ($1, $2, 'acme', 'target', 42, $3, true, 'failed',
               'remote_conflict', 'simulated conflict', false)`,
      [randomUUID(), pubRun, "b".repeat(64)],
    );
    await waitForIssueStatus(harness, pubFailed.issueId, "Agent Failed", 10_000);
    await waitForCondition(async () => {
      const result = await harness.db.pool.query<{
        desired_state: string;
        desired_snapshot: { reasonCode: string };
      }>(
        "SELECT desired_state, desired_snapshot FROM jira_work_item_sync_states WHERE work_item_id = $1",
        [String(workPubFailed.id)],
      );
      return (
        result.rows[0]?.desired_state === "failed" &&
        result.rows[0]?.desired_snapshot.reasonCode === "publication_failed"
      );
    }, 10_000, "publication failure maps failed");
    expect(harness.jira.issueStatus(pubFailed.issueId)?.name).not.toBe("In Review");
    await harness.db.pool.query(
      "UPDATE runs SET status = 'failed', ended_at = now(), error_summary = 'publication_failed', updated_at = now() WHERE id = $1",
      [pubRun],
    );
    await harness.server.jiraRepo.closeEndedWorkItems(100);

    // 6. Service-account leave webhooks are ignored and never record Ready withdrawal.
    const echoIssue = addIssue(harness, { key: "PROJ-706" });
    expect((await sendReadyWebhook(harness, echoIssue, "delivery-service-leave")).status).toBe(202);
    const workEcho = await waitForWorkItem(
      harness,
      echoIssue.issueId,
      (row) => row.state === "dispatched",
    );
    await waitForIssueStatus(harness, echoIssue.issueId, "In Progress", 10_000);
    const serviceAccount: FakeJiraActor = {
      accountId: "svc-account-id",
      displayName: "Jira Service Account",
      emailAddress: SERVICE_EMAIL,
    };
    const syntheticHistory: FakeJiraHistory = {
      id: "svc-leave-history",
      created: new Date().toISOString(),
      author: serviceAccount,
      items: [
        {
          field: "status",
          fieldtype: "jira",
          from: STATUS.ready!.id,
          fromString: STATUS.ready!.name,
          to: STATUS.todo!.id,
          toString: STATUS.todo!.name,
        },
      ],
    };
    expect(
      (
        await sendJiraWebhook(harness.server.url, {
          secret: WEBHOOK_SECRET,
          deliveryId: "delivery-service-leave-echo",
          payload: harness.jira.buildIssueUpdatedPayload(echoIssue.issueId, {
            history: syntheticHistory,
            actor: serviceAccount,
            issue: harness.jira.buildIssueForWebhook(echoIssue.issueId),
          }),
        })
      ).status,
    ).toBe(202);
    await waitForCondition(async () => {
      const result = await harness.db.pool.query<{ state: string; outcome_code: string }>(
        "SELECT state, outcome_code FROM jira_webhook_receipts WHERE delivery_id = $1",
        ["delivery-service-leave-echo"],
      );
      return result.rows[0]?.state !== undefined && result.rows[0].state !== "received" && result.rows[0].state !== "processing";
    }, 10_000, "service leave receipt");
    const echoReceipt = await harness.db.pool.query<{ state: string; outcome_code: string }>(
      "SELECT state, outcome_code FROM jira_webhook_receipts WHERE delivery_id = $1",
      ["delivery-service-leave-echo"],
    );
    expect(echoReceipt.rows[0]).toMatchObject({
      state: "ignored",
      outcome_code: "ignored_service_account_loop",
    });
    const notWithdrawn = await harness.db.pool.query<{ withdrawn_after_dispatch_at: Date | null }>(
      "SELECT withdrawn_after_dispatch_at FROM work_items WHERE id = $1",
      [String(workEcho.id)],
    );
    expect(notWithdrawn.rows[0]?.withdrawn_after_dispatch_at).toBeNull();
  }, 120_000);

  it("maps non-publishing keep-branch completion to Completed and workflow failure to Agent Failed", async () => {
    const harness = await createLifecycleHarness();
    const keepIssue = addIssue(harness, {
      key: "PROJ-801",
      summary: "factory:keep lifecycle keep branch",
    });
    expect((await sendReadyWebhook(harness, keepIssue, "delivery-keep")).status).toBe(202);
    const keepWork = await waitForWorkItem(
      harness,
      keepIssue.issueId,
      (row) => row.state === "dispatched",
    );
    const keepRun = String(keepWork.run_id);
    const keepRunRow = await harness.db.pool.query<{ objective: string }>(
      "SELECT objective FROM runs WHERE id = $1",
      [keepRun],
    );
    await waitForIssueStatus(harness, keepIssue.issueId, "In Progress", 10_000);
    const keepOperator = await connectOperator(harness, keepRun);
    await attachApprovalResponder(harness, keepOperator, keepRun, keepIssue.issueId, {
      finishChoice: "keep_branch",
    });
    const keepRunner = createLifecycleRunner(harness, {
      runId: keepRun,
      githubRunId: 9401,
      objective: keepRunRow.rows[0]!.objective,
    });
    keepRunner.start();
    await waitForCondition(() => keepRunner.currentRunId === keepRun, 30_000, "keep runner");
    await waitForCondition(async () => {
      const snapshot = await harness.server.publications.snapshotForRun(keepRun);
      return snapshot?.state === "cancelled";
    }, 60_000, "keep publication cancelled");
    keepOperator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    const keepFinalized = await keepOperator.waitFor(
      (event) => event.type === "run_finalized",
      60_000,
    );
    expect(keepFinalized).toMatchObject({
      payload: { status: "completed", finishOption: "keep_branch", pullRequest: null },
    });
    await waitForIssueStatus(harness, keepIssue.issueId, "Completed", 10_000);
    await waitForWorkItem(harness, keepIssue.issueId, (row) => row.state === "completed");
    expect(harness.github.pulls).toHaveLength(0);
    expect(harness.jira.issueStatus(keepIssue.issueId)?.name).not.toBe("In Review");
    expect(
      harness.jira
        .issueComments(keepIssue.issueId)
        .some((comment) => JSON.stringify(comment.body).includes("Pull request")),
    ).toBe(false);
    await waitForCondition(async () => {
      const result = await harness.db.pool.query<{ desired_state: string; desired_snapshot: { reasonCode: string } }>(
        "SELECT desired_state, desired_snapshot FROM jira_work_item_sync_states WHERE work_item_id = $1",
        [String(keepWork.id)],
      );
      return (
        result.rows[0]?.desired_state === "completed" &&
        result.rows[0]?.desired_snapshot.reasonCode === "keep_branch"
      );
    }, 10_000, "keep branch desired sync");
    await Promise.race([
      keepRunner.stopped,
      new Promise<void>((resolveWait) => setTimeout(resolveWait, 5_000)),
    ]);

    const failIssue = addIssue(harness, {
      key: "PROJ-802",
      summary:
        "factory:no-design factory:no-plan factory:no-execution factory:no-review factory:no-verification factory:no-finish lifecycle failure",
    });
    expect((await sendReadyWebhook(harness, failIssue, "delivery-factory-fail")).status).toBe(202);
    const failWork = await waitForWorkItem(
      harness,
      failIssue.issueId,
      (row) => row.state === "dispatched",
    );
    const failRun = String(failWork.run_id);
    const failRunRow = await harness.db.pool.query<{ objective: string }>(
      "SELECT objective FROM runs WHERE id = $1",
      [failRun],
    );
    const failOperator = await connectOperator(harness, failRun);
    const failRunner = createLifecycleRunner(harness, {
      runId: failRun,
      githubRunId: 9402,
      objective: failRunRow.rows[0]!.objective,
    });
    failRunner.start();
    await waitForCondition(() => failRunner.currentRunId === failRun, 30_000, "failure runner");
    await failOperator.waitFor(
      (event) => event.type === "agent_settled" && event.payload.aborted === false,
      30_000,
    );
    failOperator.send({ type: "shutdown" }, nextCommandId("shutdown"));
    const failFinalized = await failOperator.waitFor(
      (event) => event.type === "run_finalized",
      60_000,
    );
    expect(failFinalized).toMatchObject({
      payload: { status: "failed", reason: "workflow_incomplete" },
    });
    await waitForIssueStatus(harness, failIssue.issueId, "Agent Failed", 15_000);
    await waitForCondition(async () => {
      const result = await harness.db.pool.query<{ desired_state: string; desired_snapshot: { reasonCode: string } }>(
        "SELECT desired_state, desired_snapshot FROM jira_work_item_sync_states WHERE work_item_id = $1",
        [String(failWork.id)],
      );
      return (
        result.rows[0]?.desired_state === "failed" &&
        result.rows[0]?.desired_snapshot.reasonCode === "workflow_incomplete"
      );
    }, 15_000, "workflow incomplete sync");
    expect(harness.jira.issueStatus(failIssue.issueId)?.name).not.toBe("In Review");
    await Promise.race([
      failRunner.stopped,
      new Promise<void>((resolveWait) => setTimeout(resolveWait, 5_000)),
    ]);
  }, 150_000);

  it("uses deterministic unique transitions and refuses invalid or ambiguous transition policy", async () => {
    const uniqueHarness = await createLifecycleHarness({
      jiraOverrides: {
        syncTargets: {
          ...SYNC_TARGETS,
          in_progress: { statusName: "In Progress", statusId: "10011" },
        },
      },
    });
    const uniqueIssue = addIssue(uniqueHarness, { key: "PROJ-901" });
    expect((await sendReadyWebhook(uniqueHarness, uniqueIssue, "delivery-resolve-unique")).status).toBe(202);
    await waitForWorkItem(uniqueHarness, uniqueIssue.issueId, (row) => row.state === "dispatched");
    await waitForIssueStatus(uniqueHarness, uniqueIssue.issueId, "In Progress", 10_000);
    expect(uniqueHarness.jira.transitionPosts.some((post) => post.transitionId === "22")).toBe(true);

    const invalidHarness = await createLifecycleHarness({
      jiraOverrides: {
        syncTargets: {
          ...SYNC_TARGETS,
          in_progress: {
            statusName: "In Progress",
            statusId: "10011",
            transitionId: "999",
          },
        },
      },
    });
    const invalidIssue = addIssue(invalidHarness, { key: "PROJ-902" });
    expect((await sendReadyWebhook(invalidHarness, invalidIssue, "delivery-resolve-invalid")).status).toBe(202);
    const invalidWork = await waitForWorkItem(
      invalidHarness,
      invalidIssue.issueId,
      (row) => row.state === "dispatched",
    );
    await waitForCondition(async () => {
      const result = await invalidHarness.db.pool.query<{
        state: string;
        last_error_category: string | null;
        last_error_code: string | null;
      }>(
        "SELECT state, last_error_category, last_error_code FROM jira_outbox_operations WHERE work_item_id = $1 ORDER BY seq DESC LIMIT 1",
        [String(invalidWork.id)],
      );
      return (
        result.rows[0]?.state === "dead_letter" &&
        result.rows[0]?.last_error_code === "transition_not_available"
      );
    }, 10_000, "invalid transition dead letter");
    expect(invalidHarness.jira.transitionPosts.some((post) => post.transitionId === "999")).toBe(false);
    expect(invalidHarness.jira.issueStatus(invalidIssue.issueId)?.name).not.toBe("In Progress");

    const ambiguousHarness = await createLifecycleHarness({
      jiraOverrides: {
        syncTargets: {
          ...SYNC_TARGETS,
          in_progress: { statusName: "In Progress", statusId: "10011" },
        },
      },
      jiraTransitions: [
        ...SYNC_TRANSITIONS,
        { id: "220", name: "Start Progress Alternate", to: STATUS.inProgress! },
      ],
    });
    const ambiguousIssue = addIssue(ambiguousHarness, { key: "PROJ-903" });
    expect((await sendReadyWebhook(ambiguousHarness, ambiguousIssue, "delivery-resolve-ambiguous")).status).toBe(202);
    const ambiguousWork = await waitForWorkItem(
      ambiguousHarness,
      ambiguousIssue.issueId,
      (row) => row.state === "dispatched",
    );
    await waitForCondition(async () => {
      const result = await ambiguousHarness.db.pool.query<{
        state: string;
        last_error_code: string | null;
      }>(
        "SELECT state, last_error_code FROM jira_outbox_operations WHERE work_item_id = $1 ORDER BY seq DESC LIMIT 1",
        [String(ambiguousWork.id)],
      );
      return (
        result.rows[0]?.state === "dead_letter" &&
        result.rows[0]?.last_error_code === "transition_ambiguous"
      );
    }, 10_000, "ambiguous transition dead letter");
    expect(
      ambiguousHarness.jira.transitionPosts.some(
        (post) => post.targetStatus?.name === "In Progress" || post.transitionId === "220",
      ),
    ).toBe(false);
    expect(ambiguousHarness.jira.issueStatus(ambiguousIssue.issueId)?.name).not.toBe("In Progress");
  }, 90_000);
});
