import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  type BridgeEvent,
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
  type CollectingSocket,
  collectAudit,
  fetchJson,
  openSocket,
  waitForCondition,
} from "./phase4-helpers.js";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const fakePi = join(ROOT, "tests/fixtures/fake-pi.ts");
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await Promise.resolve(cleanup()).catch(() => undefined);
  }
});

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
    // Branch may be absent.
  }
  return target;
}

interface ResumeHarness {
  db: TestDatabase;
  server: ControlPlaneServer;
  github: FakeGitHubServer;
  tempDir: string;
  repoDir: string;
  baseSha: string;
  cleanup: () => Promise<void>;
}

async function createResumeHarness(
  configOverrides: Partial<ControlPlaneConfigInput> = {},
  repoName: string = "repo",
): Promise<ResumeHarness> {
  const db = await createTestDatabase();
  const tempDir = mkdtempSync(join(tmpdir(), "aac-phase4-resume-"));
  const appKeys = generateTestRsaKeyPair("app-key-resume");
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
      // Use production heartbeat defaults in this in-process test so host/event-loop
      // stalls while checkpoint restore/spawns run never trigger false disconnects.
      heartbeatIntervalMs: 15_000,
      runnerOfflineTimeoutMs: 30_000,
      allowedRepositories: [{ owner: "acme", name: "target", id: 42 }],
      allowedModels: ["fake-model", "kimi-k3.1-pro"],
      githubApp: {
        appId: "12345",
        privateKeyPem: appKeys.privateKeyPem,
        apiBaseUrl: github.url,
      },
      artifactStoreDir: join(tempDir, "artifacts"),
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
  const { repoDir, baseSha } = createRepo(tempDir, repoName);
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await server.close().catch(() => undefined);
    await github.close().catch(() => undefined);
    await db.cleanup().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  };
  return { db, server, github, tempDir, repoDir, baseSha, cleanup };
}

interface RemoteFixture {
  runner: RemoteRunner;
  logs: string[];
  argvLog: string;
}

function createRemoteFixture(
  harness: ResumeHarness,
  input: {
    cwd: string;
    sessionDir: string;
    artifactDir: string;
    argvLog: string;
    githubRunId: number;
    ref: string;
    sha: string;
    controlPlaneRunId?: string;
    deadlineMs?: number;
    awaitingHumanTimeoutMs?: number;
    inactivityTimeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  },
): RemoteFixture {
  const bridgeConfig = createBridgeConfig(
    {
      cwd: input.cwd,
      piBin: fakePi,
      sessionDir: input.sessionDir,
      extensions: [],
      port: 0,
      shutdownGraceMs: 120,
      shutdownTermMs: 200,
      shutdownKillMs: 200,
      requestTimeoutMs: 2_000,
      startupTimeoutMs: 2_000,
      checkpointSettleTimeoutMs: 200,
    },
    ROOT,
  );
  const remoteConfig = createRemoteConfig(
    {
      controlPlaneUrl: harness.server.url,
      repositoryOwner: "acme",
      repositoryName: "target",
      repositoryId: 42,
      githubRunId: input.githubRunId,
      githubRunAttempt: 1,
      ref: input.ref,
      sha: input.sha,
      objective: "Resume feature",
      model: "fake-model",
      executionMode: "inline",
      artifactDir: input.artifactDir,
      inactivityTimeoutMs: input.inactivityTimeoutMs ?? 0,
      awaitingHumanTimeoutMs: input.awaitingHumanTimeoutMs ?? 0,
      deadlineMs: input.deadlineMs ?? 0,
      finalAckTimeoutMs: 2_000,
      settleTimeoutMs: 2_000,
      heartbeatIntervalMs: 50,
      reconnectBaseDelayMs: 30,
      reconnectMaxDelayMs: 100,
      ...(input.controlPlaneRunId !== undefined
        ? { controlPlaneRunId: input.controlPlaneRunId }
        : {}),
    },
    { CONTROL_PLANE_RUNNER_TOKEN: DEV_RUNNER_TOKEN },
    ROOT,
  );
  const logs: string[] = [];
  const runner = new RemoteRunner({
    bridgeConfig,
    remoteConfig,
    env: {
      FAKE_PI_ARGV_LOG: input.argvLog,
      RUN_PI_VERSION: "1.10.0",
      RUN_SUPERPOWERS_COMMIT: "abc1234",
      ...(input.env ?? {}),
    },
    onLog: (line) => logs.push(line),
  });
  cleanups.push(async () => {
    await Promise.race([
      runner.cancel("test cleanup").catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
    ]);
  });
  return { runner, logs, argvLog: input.argvLog };
}

async function connectOperatorWithResume(
  harness: ResumeHarness,
  runId: string,
): Promise<CollectingSocket<BridgeEvent>> {
  const opened = await openRunnerOperatorSocket(harness, runId);
  await opened.waitFor((event) => event.type === "connection_state", 15_000);
  opened.sendJson({
    protocolVersion: PROTOCOL_VERSION,
    commandId: `operator-resume-${runId}`,
    type: "resume",
    afterSequence: 0,
  });
  await opened.waitFor(
    (event) =>
      event.type === "command_ack" &&
      event.payload.commandId === `operator-resume-${runId}`,
    15_000,
  );
  return opened;
}

async function openRunnerOperatorSocket(
  harness: ResumeHarness,
  runId: string,
): Promise<CollectingSocket<BridgeEvent>> {
  const opened = await openSocket<BridgeEvent>(
    `${harness.server.wsUrl}?runId=${encodeURIComponent(runId)}`,
    { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
  );
  if (opened.responseStatus !== 101) {
    throw new Error(`Operator handshake rejected with HTTP ${opened.responseStatus}`);
  }
  return opened.socket;
}

async function sendCommand(
  operator: CollectingSocket<BridgeEvent>,
  commandId: string,
  type: string,
  extra: Record<string, unknown> = {},
): Promise<Extract<BridgeEvent, { type: "command_ack" | "command_error" }>> {
  operator.sendJson({ protocolVersion: PROTOCOL_VERSION, commandId, type, ...extra });
  const event = await operator.waitFor(
    (candidate) =>
      (candidate.type === "command_ack" || candidate.type === "command_error") &&
      candidate.payload.commandId === commandId,
    20_000,
  );
  return event as Extract<BridgeEvent, { type: "command_ack" | "command_error" }>;
}

describe("Phase 4 safe-boundary checkpoint and cross-run resume", () => {
  it.each([
    { storage: "available", reason: "checkpoint_inactivity", status: "checkpointed" },
    { storage: "disabled", reason: "inactivity_timeout", status: "failed" },
    { storage: "failed insert", reason: "checkpoint_failed", status: "failed" },
  ])("reports the live countdown and preserves idle work only after durable storage ($storage)", async ({ storage, reason, status }) => {
    const harness = await createResumeHarness({
      heartbeatIntervalMs: 1_000, ...(storage === "disabled" ? { artifactEncryptionKey: undefined } : {}),
    });
    cleanups.push(harness.cleanup);
    if (storage === "failed insert") {
      await harness.db.pool.query("ALTER TABLE checkpoint_artifacts ADD CONSTRAINT reject_artifact CHECK (false)");
    }
    const remote = createRemoteFixture(harness, {
      cwd: harness.repoDir, sessionDir: join(harness.tempDir, "idle-sessions"),
      artifactDir: join(harness.tempDir, "idle-artifacts"), argvLog: join(harness.tempDir, "idle-argv"),
      githubRunId: 6088, ref: "main", sha: harness.baseSha, inactivityTimeoutMs: 5_000,
    });
    remote.runner.start();
    await waitForCondition(() => !!remote.runner.currentRunId, 10_000, "runner registration");
    const runId = remote.runner.currentRunId!;
    const operator = await connectOperatorWithResume(harness, runId);
    cleanups.push(() => operator.close());
    await sendCommand(operator, "start-idle", "start");
    await sendCommand(operator, "prompt-idle", "prompt", { message: "hello" });
    await operator.waitFor((event) => event.type === "agent_settled");
    const read = async (suffix = "") => (await fetchJson<{
      run: { timer?: { reason: string; remainingMs: number }; status: string; checkpointStatus?: string };
    }>(`${harness.server.url}/api/runs/${runId}${suffix}`, { headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` } })).body.run;
    const timer = storage === "disabled" ? "inactivity_timeout" : "checkpoint_inactivity";
    await waitForCondition(async () => (await read()).timer?.reason === timer, 4_000, "live countdown");
    const remaining = (await read("/snapshot")).timer!.remainingMs;
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(5_000);
    const outcome = await operator.waitFor((event) => event.type === "run_finalized", 15_000);
    expect(outcome.payload).toMatchObject({ status, reason });
    expect((await remote.runner.stopped).exitCode).toBe(status === "checkpointed" ? 0 : 1);
    const final = await read();
    expect(final).toMatchObject({ checkpointStatus: status === "checkpointed" ? "available" : null, status });
    expect(final.timer).toBeUndefined();
    if (storage === "failed insert") expect(await harness.server.artifactStore!.usageBytes()).toBe(0);
  }, 40_000);

  it("checkpoints an idle settled run, dispatches a resume workflow, restores Git/session, delivers the pending answer once, and keeps immutable lineage without repeated side effects", async () => {
    const harness = await createResumeHarness();
    cleanups.push(harness.cleanup);
    const argvLog1 = join(harness.tempDir, "argv-run1.jsonl");
    const artifactDir1 = join(harness.tempDir, "runner-artifacts-1");
    const remote1 = createRemoteFixture(harness, {
      cwd: harness.repoDir,
      sessionDir: join(harness.tempDir, "sessions-1"),
      artifactDir: artifactDir1,
      argvLog: argvLog1,
      githubRunId: 6001,
      ref: "main",
      sha: harness.baseSha,
    });
    remote1.runner.start();
    await waitForCondition(() => remote1.runner.currentRunId !== undefined, 12_000, "runner 1 registration");
    const run1Id = remote1.runner.currentRunId as string;
    await waitForCondition(
      () => harness.server.registry.getRunner(run1Id) !== undefined,
      12_000,
      "runner 1 connected",
    );
    const operator1 = await connectOperatorWithResume(harness, run1Id);
    expect((await sendCommand(operator1, "start-1", "start")).type).toBe("command_ack");
    expect(
      (
        await sendCommand(operator1, "prompt-1", "prompt", {
          message: "hello before checkpoint",
        })
      ).type,
    ).toBe("command_ack");
    await operator1.waitFor(
      (event) => event.type === "agent_settled",
      20_000,
    );
    writeFileSync(join(harness.repoDir, "resume-artifact.txt"), "preserved across runs\n");

    // Safe-boundary checkpoint ends run 1 as checkpointed, not completed.
    expect(
      (
        await sendCommand(operator1, "checkpoint-run-1", "checkpoint", {
          reason: "resume_test",
        })
      ).type,
    ).toBe("command_ack");
    const finalized1 = await operator1.waitFor(
      (event) => event.type === "run_finalized",
      20_000,
    );
    expect(finalized1.type).toBe("run_finalized");
    if (finalized1.type === "run_finalized") {
      expect(finalized1.payload).toMatchObject({
        status: "checkpointed",
        reason: "resume_test",
        branch: null,
        pullRequest: null,
      });
    }
    const detail1 = await fetchJson<{
      run: {
        status: string;
        latestSequence: number;
        result: { status: string } | null;
        checkpoint: {
          checkpointId: string;
          sourceRunId: string;
          sessionId: string;
          sessionLeafId: string;
          sessionFileName: string | null;
          artifacts: Array<{ name: string; bytes: number }>;
          lineage: string[];
        } | null;
        checkpointStatus: string | null;
      };
    }>(`${harness.server.url}/api/runs/${run1Id}`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(detail1.body.run).toMatchObject({
      status: "checkpointed",
      checkpointStatus: "available",
      result: { status: "checkpointed" },
    });
    const checkpoint1 = detail1.body.run.checkpoint;
    expect(checkpoint1).not.toBeNull();
    if (checkpoint1 === null) throw new Error("missing checkpoint");
    expect(checkpoint1.sourceRunId).toBe(run1Id);
    expect(checkpoint1.artifacts.map((artifact) => artifact.name)).toContain("session.jsonl");
    expect(detail1.text).not.toContain('"type":"session"');
    const storedArtifactRows = await harness.db.pool.query<{ storage_key: string }>(
      "SELECT storage_key FROM checkpoint_artifacts WHERE checkpoint_id = $1",
      [checkpoint1.checkpointId],
    );
    expect(storedArtifactRows.rows.length).toBe(checkpoint1.artifacts.length);
    const artifactStoreDir = harness.server.artifactStore?.rootDir;
    expect(artifactStoreDir).toBeTruthy();
    for (const row of storedArtifactRows.rows) {
      const encrypted = readFileSync(join(artifactStoreDir ?? "", row.storage_key));
      expect(encrypted.subarray(0, 4).toString("ascii")).toBe("AAC1");
      expect(encrypted.toString("utf8")).not.toContain('"type":"session"');
      expect(encrypted.toString("utf8")).not.toContain("hello before checkpoint");
    }
    const result1 = await Promise.race([
      remote1.runner.stopped,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("runner 1 did not exit after finalization")), 15_000),
      ),
    ]);
    expect(result1.exitCode).toBe(0);
    const run1SequenceBeforeResume = detail1.body.run.latestSequence;
    const run1EventsBeforeResume = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM run_events WHERE run_id = $1",
      [run1Id],
    );
    await operator1.close();

    // Browser resume dispatch creates a new pending run, correlates via control_plane_run_id,
    // and uses exactly one fixed workflow dispatch through the App installation token.
    const resumeResponse = await fetchJson<{
      run: {
        id: string;
        status: string;
        resumeFromRunId: string | null;
        resumeFromCheckpointId: string | null;
      };
      dispatch: { state: string; idempotentReplay: boolean };
    }>(`${harness.server.url}/api/runs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${DEV_OPERATOR_TOKEN}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "resume-dispatch-1",
      },
      body: JSON.stringify({
        repository: "acme/target",
        resumeFromRunId: run1Id,
        pendingAnswer: "continue with the next step",
      }),
    });
    expect(resumeResponse.status).toBe(202);
    expect(resumeResponse.body.run).toMatchObject({
      status: "queued",
      resumeFromRunId: run1Id,
      resumeFromCheckpointId: checkpoint1.checkpointId,
    });
    expect(resumeResponse.body.dispatch).toMatchObject({
      state: "dispatched",
      idempotentReplay: false,
    });
    const pendingRunId = resumeResponse.body.run.id;
    expect(harness.github.dispatchRequests).toHaveLength(1);
    expect(harness.github.dispatchRequests[0]).toMatchObject({
      owner: "acme",
      name: "target",
      workflow: "superpowers-agent.yml",
      ref: "main",
      inputs: {
        target_ref: harness.baseSha,
        objective: "Resume feature",
        model: "fake-model",
        execution_mode: "inline",
        start_mode: "manual",
        supervision_policy: "legacy",
        control_plane_run_id: pendingRunId,
        resume_from_run_id: run1Id,
      },
    });
    const resumeAudit = await collectAudit(
      harness.db,
      "SELECT * FROM audit_log WHERE action = 'run_dispatch' AND result = 'success' ORDER BY id DESC LIMIT 1",
    );
    expect(resumeAudit[0]).toMatchObject({ actor_type: "dev-token", result: "success" });

    // Fresh ephemeral workspace + runner session restores Git/session before Pi starts.
    const workspace = freshWorkspace(harness.repoDir, harness.baseSha, harness.tempDir);
    const argvLog2 = join(harness.tempDir, "argv-run2.jsonl");
    const remote2 = createRemoteFixture(harness, {
      cwd: workspace,
      sessionDir: join(harness.tempDir, "sessions-2"),
      artifactDir: join(harness.tempDir, "runner-artifacts-2"),
      argvLog: argvLog2,
      githubRunId: 6002,
      ref: harness.baseSha,
      sha: harness.baseSha,
      controlPlaneRunId: pendingRunId,
    });
    remote2.runner.start();
    await waitForCondition(() => remote2.runner.currentRunId === pendingRunId, 12_000, "runner 2 registration");
    await waitForCondition(
      () => harness.server.registry.getRunner(pendingRunId) !== undefined,
      12_000,
      "runner 2 connected",
    );
    const operator2 = await connectOperatorWithResume(harness, pendingRunId);
    expect((await sendCommand(operator2, "start-2", "start")).type).toBe("command_ack");
    const restoredEvent = await operator2.waitFor(
      (event) => event.type === "checkpoint_restored",
      20_000,
    );
    expect(restoredEvent).toMatchObject({
      type: "checkpoint_restored",
      payload: {
        checkpointId: checkpoint1.checkpointId,
        sourceRunId: run1Id,
        restoredSessionId: checkpoint1.sessionId,
        pendingAnswerDelivered: true,
      },
    });
    const pendingAnswerEvents = () =>
      operator2.values.filter(
        (event) =>
          event.type === "message_completed" &&
          event.payload.role === "user" &&
          event.payload.text === "continue with the next step",
      );
    await operator2.waitFor(
      (event) =>
        event.type === "message_completed" &&
        event.payload.role === "user" &&
        event.payload.text === "continue with the next step",
      20_000,
    );
    await operator2.waitFor((event) => event.type === "agent_settled", 20_000);
    expect(
      operator2.values.some(
        (event) =>
          event.type === "message_completed" &&
          event.payload.role === "user" &&
          event.payload.text === "Resume feature",
      ),
    ).toBe(false);
    expect(existsSync(join(workspace, "resume-artifact.txt"))).toBe(true);
    expect(readFileSync(join(workspace, "resume-artifact.txt"), "utf8")).toBe(
      "preserved across runs\n",
    );
    expect(readFileSync(join(harness.repoDir, "resume-artifact.txt"), "utf8")).toBe(
      "preserved across runs\n",
    );
    expect(git(workspace, ["remote", "get-url", "origin"])).toBe(
      "https://github.com/acme/target.git",
    );
    expect(git(workspace, ["rev-parse", "HEAD"])).toBe(harness.baseSha);
    const argv2Text = readFileSync(argvLog2, "utf8");
    expect(argv2Text).toContain("--session");
    expect(checkpoint1.sessionFileName).not.toBeNull();
    expect(argv2Text).toContain(
      join(harness.tempDir, "sessions-2", checkpoint1.sessionFileName ?? ""),
    );

    // Duplicate start does not re-deliver the pending answer.
    expect((await sendCommand(operator2, "start-dup", "start")).type).toBe("command_ack");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(pendingAnswerEvents()).toHaveLength(1);

    // Old run history is immutable; checkpoint is linked/restored; new checkpoint carries lineage.
    expect(
      (
        await sendCommand(operator2, "checkpoint-run-2", "checkpoint", {
          reason: "resume_lineage_test",
        })
      ).type,
    ).toBe("command_ack");
    const finalized2 = await operator2.waitFor(
      (event) => event.type === "run_finalized",
      20_000,
    );
    expect(finalized2).toMatchObject({
      type: "run_finalized",
      payload: {
        status: "checkpointed",
        reason: "resume_lineage_test",
        branch: null,
        pullRequest: null,
      },
    });
    const detail2 = await fetchJson<{
      run: {
        status: string;
        resumeFromRunId: string | null;
        result: { status: string; pullRequest: unknown } | null;
        checkpoint: { lineage: string[]; sourceRunId: string } | null;
      };
    }>(`${harness.server.url}/api/runs/${pendingRunId}`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(detail2.body.run).toMatchObject({
      status: "checkpointed",
      resumeFromRunId: run1Id,
      result: { status: "checkpointed", pullRequest: null },
    });
    expect(detail2.body.run.checkpoint?.lineage).toEqual([run1Id]);
    expect(detail2.body.run.checkpoint?.sourceRunId).toBe(pendingRunId);
    const detail1After = await fetchJson<{
      run: { status: string; latestSequence: number; checkpointStatus: string | null };
    }>(`${harness.server.url}/api/runs/${run1Id}`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(detail1After.body.run.status).toBe("checkpointed");
    expect(detail1After.body.run.latestSequence).toBe(run1SequenceBeforeResume);
    expect(detail1After.body.run.checkpointStatus).toBe("restored");
    const run1EventsAfter = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM run_events WHERE run_id = $1",
      [run1Id],
    );
    expect(run1EventsAfter.rows[0]?.count).toBe(run1EventsBeforeResume.rows[0]?.count);
    // Checkpoint/resume never creates or replays a hosted publication/receipt.
    expect(await harness.server.publications.snapshotForRun(run1Id)).toBeNull();
    expect(await harness.server.publications.snapshotForRun(pendingRunId)).toBeNull();
    const publicationRows = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM publication_requests WHERE run_id = ANY($1::uuid[])",
      [[run1Id, pendingRunId]],
    );
    expect(publicationRows.rows[0]?.count).toBe("0");
    const receiptRows = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM publication_receipts WHERE run_id = ANY($1::uuid[])",
      [[run1Id, pendingRunId]],
    );
    expect(receiptRows.rows[0]?.count).toBe("0");
    const run2Events = await harness.db.pool.query<{ row: string }>(
      "SELECT row_to_json(e)::text AS row FROM run_events e WHERE run_id = $1",
      [pendingRunId],
    );
    for (const row of run2Events.rows) {
      expect(row.row).not.toContain('"approvalKind":"finish"');
      expect(row.row).not.toContain('"pullRequest":{"url"');
    }
    expect(harness.github.dispatchRequests).toHaveLength(1);
    const result2 = await Promise.race([
      remote2.runner.stopped,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("runner 2 did not exit after finalization")), 15_000),
      ),
    ]);
    expect(result2.exitCode).toBe(0);
    await operator2.close();
  }, 60_000);

  it("checkpoints at the deadline and finalizes awaiting-human timeouts without auto-approval end-to-end", async () => {
    const harness = await createResumeHarness();
    cleanups.push(harness.cleanup);
    // Deadline checkpoint/finalization occurs before the runner exits.
    const remoteDeadline = createRemoteFixture(harness, {
      cwd: harness.repoDir,
      sessionDir: join(harness.tempDir, "sessions-deadline"),
      artifactDir: join(harness.tempDir, "runner-artifacts-deadline"),
      argvLog: join(harness.tempDir, "argv-deadline.jsonl"),
      githubRunId: 6101,
      ref: "main",
      sha: harness.baseSha,
      deadlineMs: 1_500,
    });
    remoteDeadline.runner.start();
    await waitForCondition(() => remoteDeadline.runner.currentRunId !== undefined, 12_000, "deadline runner registration");
    const deadlineRunId = remoteDeadline.runner.currentRunId as string;
    await waitForCondition(
      () => harness.server.registry.getRunner(deadlineRunId) !== undefined,
      12_000,
      "deadline runner connected",
    );
    const deadlineOperator = await connectOperatorWithResume(harness, deadlineRunId);
    expect((await sendCommand(deadlineOperator, "start-deadline", "start")).type).toBe("command_ack");
    const deadlineFinal = await deadlineOperator.waitFor(
      (event) => event.type === "run_finalized",
      20_000,
    );
    expect(deadlineFinal).toMatchObject({
      type: "run_finalized",
      payload: { status: "checkpointed", reason: "checkpoint_deadline" },
    });
    expect(
      deadlineOperator.values.some((event) => event.type === "checkpoint_created"),
    ).toBe(true);
    const deadlineResult = await Promise.race([
      remoteDeadline.runner.stopped,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("deadline runner did not exit")), 15_000),
      ),
    ]);
    expect(deadlineResult.exitCode).toBe(0);
    await deadlineOperator.close();

    // Awaiting-human timeout fails closed without auto-approval.
    const { repoDir: secondRepo, baseSha: secondBase } = createRepo(harness.tempDir, "repo-2");
    const remoteHuman = createRemoteFixture(harness, {
      cwd: secondRepo,
      sessionDir: join(harness.tempDir, "sessions-human"),
      artifactDir: join(harness.tempDir, "runner-artifacts-human"),
      argvLog: join(harness.tempDir, "argv-human.jsonl"),
      githubRunId: 6102,
      ref: "main",
      sha: secondBase,
      awaitingHumanTimeoutMs: 500,
    });
    remoteHuman.runner.start();
    await waitForCondition(() => remoteHuman.runner.currentRunId !== undefined, 12_000, "human runner registration");
    const humanRunId = remoteHuman.runner.currentRunId as string;
    await waitForCondition(
      () => harness.server.registry.getRunner(humanRunId) !== undefined,
      12_000,
      "human runner connected",
    );
    const humanOperator = await connectOperatorWithResume(harness, humanRunId);
    expect((await sendCommand(humanOperator, "start-human", "start")).type).toBe("command_ack");
    expect(
      (
        await sendCommand(humanOperator, "prompt-human", "prompt", {
          message: "dialog:confirm",
        })
      ).type,
    ).toBe("command_ack");
    await humanOperator.waitFor((event) => event.type === "extension_ui_request", 15_000);
    const humanFinal = await humanOperator.waitFor(
      (event) => event.type === "run_finalized",
      20_000,
    );
    expect(humanFinal).toMatchObject({
      type: "run_finalized",
      payload: { status: "failed", reason: "awaiting_human_timeout" },
    });
    const humanEvents = await harness.db.pool.query<{ payload: unknown }>(
      "SELECT payload FROM run_events WHERE run_id = $1 AND type = 'command_ack'",
      [humanRunId],
    );
    for (const row of humanEvents.rows) {
      const payload = row.payload as { commandType?: string };
      expect(payload.commandType).not.toBe("dialog_response");
    }
    expect(
      humanOperator.values.some(
        (event) =>
          event.type === "workflow_report" &&
          event.payload.reportType === "approval" &&
          event.payload.approved === true,
      ),
    ).toBe(false);
    const humanResult = await Promise.race([
      remoteHuman.runner.stopped,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("human runner did not exit")), 15_000),
      ),
    ]);
    expect(humanResult.exitCode).toBe(1);
    await humanOperator.close();
  }, 60_000);
});
