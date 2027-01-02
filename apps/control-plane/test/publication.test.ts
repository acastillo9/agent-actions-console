import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PROTOCOL_VERSION,
  PUBLICATION_LIMITS,
  type ControlToRunnerFrame,
  type DialogResponseCommand,
  type WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";
import {
  buildWorkflowProjection,
  capturePublicationCandidate,
  createPublicationBundle,
  publicationCandidateHash,
} from "@agent-actions-console/runner-bridge";
import {
  ControlPlaneServer,
  FixedPublisher,
  createControlPlaneConfig,
  finalizeOfflineRun,
  withTransaction,
} from "../src/index.js";
import { FeedbackRepository } from "../src/github/repository.js";
import { createTestDatabase, type TestDatabase } from "./db-helper.js";
import { FakeGitHubServer } from "../../../tests/fixtures/fake-github.js";
import { generateTestRsaKeyPair } from "./security/fixtures.js";

const ROOT = resolve(import.meta.dirname, "../../..");
const TARGET_REPO = join(ROOT, "tests/fixtures/target-repo");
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

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  label = "condition",
): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

interface PublicationHarness {
  db: TestDatabase;
  server: ControlPlaneServer;
  github: FakeGitHubServer;
  tempDir: string;
  targetDir: string;
  bareRemote: string;
  baseSha: string;
  headSha: string;
  runId: string;
  candidate: Awaited<ReturnType<typeof capturePublicationCandidate>>;
}

async function createHarness(
  options: { featureCommit?: (dir: string) => void; feedback?: boolean; publisherTimeoutMs?: number } = {},
): Promise<PublicationHarness> {
  const db = await createTestDatabase();
  const tempDir = mkdtempSync(join(tmpdir(), "aac-pub-cp-"));
  const dispatchKeys = generateTestRsaKeyPair("dispatch-app-key");
  const publisherKeys = generateTestRsaKeyPair("publisher-app-key");
  const github = new FakeGitHubServer({
    appPublicKeyPem: dispatchKeys.publicKeyPem,
    publisherAppId: "54321",
    publisherAppPublicKeyPem: publisherKeys.publicKeyPem,
  });
  await github.listen();
  github.setRepositoryInfo("acme", "target", { id: 42, fork: false });

  const targetDir = join(tempDir, "target");
  cpSync(TARGET_REPO, targetDir, { recursive: true });
  git(targetDir, ["init", "--quiet", "--initial-branch=main"]);
  git(targetDir, ["remote", "add", "origin", "https://github.com/acme/target.git"]);
  git(targetDir, ["add", "."]);
  git(targetDir, ["commit", "--quiet", "-m", "initial"]);
  const baseSha = git(targetDir, ["rev-parse", "HEAD"]);
  git(targetDir, ["checkout", "--quiet", "-b", "feature/demo"]);
  if (options.featureCommit) {
    options.featureCommit(targetDir);
  } else {
    writeFileSync(join(targetDir, "feature.txt"), "secure publication feature\n");
    git(targetDir, ["add", "."]);
    git(targetDir, ["commit", "--quiet", "-m", "feature candidate"]);
  }
  const headSha = git(targetDir, ["rev-parse", "HEAD"]);

  const bareRemote = join(tempDir, "remote.git");
  git(tempDir, ["init", "--bare", "--quiet", bareRemote]);
  git(targetDir, ["push", "--quiet", bareRemote, "main:refs/heads/main"]);
  github.setGitRepo("acme", "target", bareRemote);

  const config = createControlPlaneConfig(
    {
      databaseUrl: db.url,
      operatorToken: "operator-token-0123456789abcdef",
      runnerToken: "runner-token-0123456789abcdefghij",
      host: "127.0.0.1",
      port: 0,
      heartbeatIntervalMs: 60_000,
      runnerOfflineTimeoutMs: 60_000,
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
      ...(options.feedback ? {
        githubFeedback: {
          repositories: [{ owner: "acme", name: "target", id: 42 }], webhookSecret: "dedicated-iteration-test-secret-012345",
        },
      } : {}),
      publisherConcurrency: 1,
      publisherLeaseMs: 500,
      publisherTimeoutMs: options.publisherTimeoutMs ?? 60_000,
      publisherMaxAttempts: 3,
      publisherTempDir: join(tempDir, "publisher-temp"),
      artifactStoreDir: join(tempDir, "artifacts"),
      artifactEncryptionKey: randomBytes(32).toString("base64"),
      dispatchTimeoutMs: 60_000,
    },
    ROOT,
  );
  const server = new ControlPlaneServer({
    config,
    pool: db.pool,
    publisherRemoteUrlFor: () => bareRemote,
  });
  await server.listen();
  const created = await server.runs.create({
    id: randomUUID(),
    repository: { owner: "acme", name: "target", id: 42 },
    githubRunId: 1000,
    githubRunAttempt: 1,
    ref: "main",
    sha: baseSha,
    objective: "factory:push",
    model: "fake-model",
    executionMode: "inline",
    status: "runner_connecting",
  });
  await server.orchestrationRepo.ensure(created.id, {
    startMode: "manual",
    supervisionPolicy: "factory_v1",
  });
  for (const kind of ["design", "plan"] as const) {
    await server.orchestrationRepo.upsertApproval({
      runId: created.id, kind, outcome: "approved", approved: true, selectedChoice: `Approve ${kind}`,
      structuredApprovalId: `approval:${kind}`, dialogRequestId: `${kind}-dialog`,
      actorType: "dev-token", actorId: "dev", actorLogin: "dev-operator", actorRole: "admin",
    });
  }
  await db.pool.query("UPDATE runs SET latest_workflow_projection = $2 WHERE id = $1", [created.id, projectionForFinish()]);
  const candidate = await capturePublicationCandidate({
    cwd: targetDir,
    runId: created.id,
    repository: { owner: "acme", name: "target", id: 42 },
    baseRef: "main",
    baseSha,
  });
  const cleanup = async (): Promise<void> => {
    await server.close().catch(() => undefined);
    await github.close().catch(() => undefined);
    await db.cleanup().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  };
  cleanups.push(cleanup);
  return { db, server, github, tempDir, targetDir, bareRemote, baseSha, headSha, runId: created.id, candidate };
}

async function runRecord(harness: PublicationHarness) {
  const run = await harness.server.runs.findById(harness.runId);
  if (!run) throw new Error("run missing");
  return run;
}

function finishDialogCommand(
  requestId: string,
  candidateHash: string,
  value = "Push branch and create pull request",
): DialogResponseCommand {
  return {
    protocolVersion: PROTOCOL_VERSION,
    commandId: `approve-${randomUUID()}`,
    type: "dialog_response",
    requestId: "finish-dialog",
    response: { value },
    publicationRequestId: requestId,
    candidateHash,
  };
}

function projectionForFinish(): WorkflowProjectionSnapshot {
  const timestamp = "2026-12-21T00:00:00.000Z";
  return {
    ...buildWorkflowProjection([]),
    phases: [
      { phase: "execution", status: "completed", summary: "done", source: "reported", updatedAt: timestamp },
      { phase: "review", status: "completed", summary: "reviewed", source: "reported", updatedAt: timestamp },
    ],
    verifications: [{
      id: "v1", command: "node --test", suite: null, outcome: "passed", evidence: "pass",
      source: "observed", independentlyVerified: true, timestamp,
    }],
    approvals: [
      {
        id: "approval:finish",
        toolCallId: "tc-finish",
        kind: "finish",
        status: "pending",
        summary: "Approve finish",
        source: "reported",
        choices: [
          { label: "Push branch and create pull request", approved: true },
          { label: "Keep branch (no push)", approved: false },
        ],
        selectedChoice: null,
        approved: null,
        dialogRequestId: "finish-dialog",
        createdAt: "2026-12-21T00:00:00.000Z",
        updatedAt: "2026-12-21T00:00:00.000Z",
      },
    ],
  };
}

async function submitCandidate(
  harness: PublicationHarness,
  candidate = harness.candidate,
  toolCallId = "tc-finish",
) {
  return harness.server.publications.createCandidateForRun(await runRecord(harness), {
    toolCallId,
    candidate,
  });
}

async function approveCandidate(
  harness: PublicationHarness,
  requestId: string,
  candidateHash: string,
  options: { selectedChoice?: string; command?: DialogResponseCommand | null } = {},
) {
  const selectedChoice = options.selectedChoice ?? "Push branch and create pull request";
  const approval = await harness.server.orchestrationRepo.upsertApproval({
    runId: harness.runId,
    kind: "finish",
    outcome: "approved",
    approved: true,
    selectedChoice,
    structuredApprovalId: `approval:${requestId}`,
    dialogRequestId: `finish-dialog:${requestId}`,
    toolCallId: "tc-finish",
    summary: "Approve finish",
    actorType: "dev-token",
    actorId: "dev",
    actorLogin: "dev-operator",
    actorRole: "admin",
  });
  const command =
    options.command === undefined
      ? finishDialogCommand(requestId, candidateHash, selectedChoice)
      : options.command;
  await harness.server.publications.handleApprovalDecision(harness.runId, approval, command);
  return approval;
}

async function uploadBundle(
  harness: PublicationHarness,
  snapshot: {
    requestId: string;
    candidateHash: string | null;
    candidate: PublicationHarness["candidate"] | null;
  },
) {
  const candidate = snapshot.candidate ?? harness.candidate;
  const bundle = await createPublicationBundle({ cwd: harness.targetDir, candidate });
  return harness.server.publications.storeBundle(await runRecord(harness), snapshot.requestId, {
    candidate,
    bundle: {
      bytes: bundle.bytes,
      sha256: bundle.sha256,
      data: bundle.data.toString("base64"),
    },
  });
}

describe("secure hosted publication service and publisher", () => {
  it("keeps hosted publication disabled when the original target is a tag or a raw SHA", async () => {
    const harness = await createHarness();
    for (const ref of ["refs/tags/release", harness.baseSha]) {
      await harness.db.pool.query("UPDATE runs SET ref = $2 WHERE id = $1", [harness.runId, ref]);
      expect(await harness.server.publications.policyForRun(harness.runId))
        .toMatchObject({ hosted: true, publishAvailable: false });
      await expect(submitCandidate(harness)).rejects.toMatchObject({ code: "publication_disabled" });
    }
  });

  it("rejects a candidate that changes the registered base branch or commit", async () => {
    const harness = await createHarness();
    for (const [field, value, code] of [
      ["baseRef", "refs/heads/other", "candidate_base_ref_invalid"],
      ["baseSha", "b".repeat(40), "candidate_base_invalid"],
    ] as const) {
      const result = await submitCandidate(harness, { ...harness.candidate, [field]: value }, field);
      expect(result.snapshot).toMatchObject({ state: "failed", publishable: false, failure: { code } });
    }
    expect(harness.github.pullCreateRequests).toHaveLength(0);
  });

  it("binds approval to exact candidate, consumes it once, pushes/verifies one PR, and never leaks tokens", async () => {
    const harness = await createHarness();
    const created = await submitCandidate(harness);
    const snapshot = created.snapshot;
    expect(created.created).toBe(true);
    expect(snapshot).toMatchObject({
      state: "awaiting_approval",
      publishable: true,
      candidateHash: publicationCandidateHash(harness.candidate),
    });
    expect(snapshot.candidate?.headSha).toBe(harness.headSha);
    expect(snapshot.candidate?.baseRef).toBe("refs/heads/main");
    expect(harness.github.installationTokenRequests).toHaveLength(0);
    expect(harness.github.pullCreateRequests).toHaveLength(0);

    expect(
      await harness.server.publications.validateOperatorDialogBinding(
        harness.runId,
        projectionForFinish(),
        finishDialogCommand(snapshot.requestId, snapshot.candidateHash!),
      ),
    ).toEqual({ ok: true });
    expect(
      await harness.server.publications.validateOperatorDialogBinding(
        harness.runId,
        projectionForFinish(),
        finishDialogCommand(randomUUID(), snapshot.candidateHash!),
      ),
    ).toMatchObject({ ok: false, code: "PUBLICATION_UNAVAILABLE" });
    expect(
      await harness.server.publications.validateOperatorDialogBinding(
        harness.runId,
        projectionForFinish(),
        finishDialogCommand(snapshot.requestId, "0".repeat(64)),
      ),
    ).toMatchObject({ ok: false, code: "PUBLICATION_UNAVAILABLE" });
    expect(
      await harness.server.publications.validateOperatorDialogBinding(
        harness.runId,
        projectionForFinish(),
        {
          protocolVersion: PROTOCOL_VERSION,
          commandId: `keep-${randomUUID()}`,
          type: "dialog_response",
          requestId: "finish-dialog",
          response: { value: "Keep branch (no push)" },
        },
      ),
    ).toEqual({ ok: true });

    const approval = await approveCandidate(harness, snapshot.requestId, snapshot.candidateHash!);
    const approvedSnapshot = (await harness.server.publications.snapshotForRun(harness.runId))!;
    expect(approvedSnapshot).toMatchObject({
      state: "approved",
      approval: {
        requestId: snapshot.requestId,
        candidateHash: snapshot.candidateHash,
        approvalRecordId: approval.id,
        actorLogin: "dev-operator",
        actorRole: "admin",
        consumedAt: null,
      },
    });
    expect(harness.github.installationTokenRequests).toHaveLength(0);

    const uploaded = await uploadBundle(harness, approvedSnapshot);
    expect(uploaded.idempotent).toBe(false);
    expect(uploaded.snapshot.state).toBe("uploading");
    expect(uploaded.snapshot.artifact?.name).toBe("candidate.bundle");
    const boundApproval = await harness.server.publications.repo.approvalRecordById(approval.id);
    expect(boundApproval?.publicationRequestId).toBe(snapshot.requestId);
    expect(boundApproval?.candidateHash).toBe(snapshot.candidateHash);
    expect(boundApproval?.approvalConsumedAt).not.toBeNull();

    const retryUpload = await uploadBundle(harness, approvedSnapshot);
    expect(retryUpload.idempotent).toBe(true);
    const artifactRows = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM publication_artifacts WHERE publication_request_id = $1",
      [snapshot.requestId],
    );
    expect(artifactRows.rows[0]?.count).toBe("1");

    await waitForCondition(async () => {
      const current = await harness.server.publications.snapshotForRun(harness.runId);
      return current?.state === "verified";
    }, 60_000, "publication verified");

    const verified = (await harness.server.publications.snapshotForRun(harness.runId))!;
    expect(verified).toMatchObject({
      state: "verified",
      failure: null,
      receipt: {
        requestId: snapshot.requestId,
        runId: harness.runId,
        baseRef: "refs/heads/main",
        baseSha: harness.baseSha,
        branch: "feature/demo",
        headSha: harness.headSha,
        candidateHash: snapshot.candidateHash,
        prState: "open",
        verificationSource: "github_api",
      },
    });
    expect(verified.receipt?.prNumber).toBe(1);
    expect(verified.receipt?.prUrl).toBe("https://github.com/acme/target/pull/1");

    expect(git(harness.bareRemote, ["rev-parse", "refs/heads/feature/demo"])).toBe(harness.headSha);
    expect(harness.github.pulls).toHaveLength(1);
    expect(harness.github.pullCreateRequests).toHaveLength(1);
    expect(harness.github.pullCreateRequests[0]).toMatchObject({
      owner: "acme",
      name: "target",
      head: "feature/demo",
      base: "main",
    });
    expect(harness.github.pullCreateRequests[0]?.body).toContain(harness.runId);
    expect(harness.github.pullCreateRequests[0]?.body).toContain(snapshot.requestId);
    expect(harness.github.pullCreateRequests[0]?.body).toContain(snapshot.candidateHash!);
    expect(harness.github.pullCreateRequests[0]?.body).not.toContain("inst-token");

    expect(harness.github.installationTokenRequests).toHaveLength(1);
    expect(harness.github.installationTokenRequests[0]).toMatchObject({
      appId: "54321",
      permissions: { contents: "write", pull_requests: "write" },
    });
    expect(
      harness.github.pullListRequests.every((request) =>
        request.authorization?.startsWith("Bearer inst-token-"),
      ),
    ).toBe(true);
    expect(
      harness.github.records.some((record) =>
        /merge|auto-merge|reviews|protection/i.test(record.path),
      ),
    ).toBe(false);

    const updatedRun = await runRecord(harness);
    expect(updatedRun.pullRequest).toMatchObject({
      url: verified.receipt?.prUrl,
      number: 1,
      verified: true,
      source: "verified",
      receiptId: verified.receipt?.receiptId,
    });

    const dbText = await Promise.all([
      harness.db.pool.query<{ payload: unknown }>("SELECT payload FROM run_events"),
      harness.db.pool.query<{ details: unknown }>("SELECT details FROM audit_log"),
      harness.db.pool.query<{ request: unknown }>("SELECT request FROM commands"),
      harness.db.pool.query<{ candidate: unknown }>("SELECT candidate FROM publication_requests"),
    ]);
    for (const result of dbText) {
      const serialized = JSON.stringify(result.rows);
      expect(serialized).not.toContain("inst-token-");
      expect(serialized).not.toContain("BEGIN PRIVATE KEY");
    }
    const artifactFiles = await harness.db.pool.query<{ storage_key: string }>(
      "SELECT storage_key FROM publication_artifacts",
    );
    const storageKey = artifactFiles.rows[0]?.storage_key;
    expect(storageKey).toBeTruthy();
    const encrypted = readFileSync(
      join(harness.tempDir, "artifacts", ...(storageKey ?? "").split("/")),
    );
    expect(encrypted.subarray(0, 4).toString("ascii")).toBe("AAC1");
    expect(encrypted.toString("utf8")).not.toContain("feature candidate");

    const detail = await fetch(`${harness.server.url}/api/runs/${harness.runId}`, {
      headers: { Authorization: "Bearer operator-token-0123456789abcdef" },
    }).then((response) => response.text());
    expect(detail).toContain('"state":"verified"');
    expect(detail).not.toContain("inst-token-");
    expect(detail).not.toContain("feature candidate");
    expect(detail).not.toContain("storageKey");
  }, 240_000);

  it("fails closed on dirty/protected/wrong-repo candidates and requires fresh approval after candidate changes", async () => {
    const harness = await createHarness();

    const dirty = await submitCandidate(
      harness,
      { ...harness.candidate, cleanTree: false },
      "tc-dirty",
    );
    expect(dirty.snapshot).toMatchObject({
      state: "failed",
      publishable: false,
      failure: { code: "candidate_dirty_tree" },
    });

    const protectedCandidate = {
      ...harness.candidate,
      protectedPaths: [".github/workflows/superpowers-agent.yml"],
      diff: {
        ...harness.candidate.diff,
        files: [
          ...harness.candidate.diff.files,
          {
            path: ".github/workflows/superpowers-agent.yml",
            status: "M" as const,
            additions: 1,
            deletions: 0,
          },
        ],
        fileCount: harness.candidate.diff.fileCount + 1,
      },
    };
    const protectedResult = await submitCandidate(harness, protectedCandidate, "tc-protected");
    expect(protectedResult.snapshot).toMatchObject({
      state: "failed",
      failure: { code: "protected_path" },
    });

    const wrongRepo = await submitCandidate(
      harness,
      { ...harness.candidate, repository: { owner: "acme", name: "fork", id: 99 } },
      "tc-wrong-repo",
    );
    expect(wrongRepo.snapshot).toMatchObject({
      state: "failed",
      failure: { code: "candidate_repository_mismatch" },
    });

    const directBase = await submitCandidate(
      harness,
      { ...harness.candidate, branch: "main" },
      "tc-direct-base",
    );
    expect(directBase.snapshot).toMatchObject({
      state: "failed",
      failure: { code: "direct_base_push" },
    });

    const created = await submitCandidate(harness, harness.candidate, "tc-finish");
    await approveCandidate(harness, created.snapshot.requestId, created.snapshot.candidateHash!, {
      command: finishDialogCommand(randomUUID(), created.snapshot.candidateHash!),
    });
    expect(await harness.server.publications.snapshotForRun(harness.runId)).toMatchObject({
      state: "failed",
      failure: { code: "approval_mismatch" },
    });

    const fresh = await submitCandidate(
      harness,
      { ...harness.candidate, capturedAt: new Date().toISOString() },
      "tc-finish-fresh",
    );
    expect(fresh.snapshot.state).toBe("awaiting_approval");
    await approveCandidate(harness, fresh.snapshot.requestId, fresh.snapshot.candidateHash!);
    expect(await harness.server.publications.snapshotForRun(harness.runId)).toMatchObject({
      state: "approved",
    });

    writeFileSync(join(harness.targetDir, "changed-after-approval.txt"), "changed\n");
    git(harness.targetDir, ["add", "."]);
    git(harness.targetDir, ["commit", "--quiet", "-m", "changed after approval"]);
    const changedCandidate = await capturePublicationCandidate({
      cwd: harness.targetDir,
      runId: harness.runId,
      repository: { owner: "acme", name: "target", id: 42 },
      baseRef: "main",
      baseSha: harness.baseSha,
    });
    expect(publicationCandidateHash(changedCandidate)).not.toBe(fresh.snapshot.candidateHash);
    const bundle = await createPublicationBundle({
      cwd: harness.targetDir,
      candidate: changedCandidate,
    });
    await expect(
      harness.server.publications.storeBundle(await runRecord(harness), fresh.snapshot.requestId, {
        candidate: changedCandidate,
        bundle: {
          bytes: bundle.bytes,
          sha256: bundle.sha256,
          data: bundle.data.toString("base64"),
        },
      }),
    ).rejects.toMatchObject({ code: "candidate_changed" });
    expect(await harness.server.publications.snapshotForRun(harness.runId)).toMatchObject({
      state: "failed",
      failure: { code: "candidate_changed" },
    });
    expect(harness.github.installationTokenRequests).toHaveLength(0);
    expect(git(harness.bareRemote, ["branch", "--list", "feature/demo"])).toBe("");
  }, 240_000);

  it("recovers idempotently after uncertain PR creation and same-head push, fails conflicting branch/PR", async () => {
    const uncertain = await createHarness();
    uncertain.github.createThenFailNextPullCreates(1, 500);
    const created = await submitCandidate(uncertain);
    await approveCandidate(uncertain, created.snapshot.requestId, created.snapshot.candidateHash!);
    await uploadBundle(uncertain, created.snapshot);
    await waitForCondition(async () => {
      const snap = await uncertain.server.publications.snapshotForRun(uncertain.runId);
      return snap?.state === "verified";
    }, 60_000, "uncertain PR create recovered");
    expect(uncertain.github.pulls).toHaveLength(1);
    expect(
      (await uncertain.server.publications.snapshotForRun(uncertain.runId))?.receipt?.prNumber,
    ).toBe(1);

    const sameHead = await createHarness();
    git(sameHead.targetDir, [
      "push",
      "--quiet",
      sameHead.bareRemote,
      "feature/demo:refs/heads/feature/demo",
    ]);
    const sameCreated = await submitCandidate(sameHead);
    await approveCandidate(
      sameHead,
      sameCreated.snapshot.requestId,
      sameCreated.snapshot.candidateHash!,
    );
    await uploadBundle(sameHead, sameCreated.snapshot);
    await waitForCondition(async () => {
      const snap = await sameHead.server.publications.snapshotForRun(sameHead.runId);
      return snap?.state === "verified";
    }, 60_000, "same-head remote branch recovered");
    expect(sameHead.github.pulls).toHaveLength(1);

    const conflict = await createHarness();
    const otherCommit = git(conflict.bareRemote, ["rev-parse", "refs/heads/main"]);
    git(conflict.bareRemote, ["update-ref", "refs/heads/feature/demo", otherCommit]);
    const conflictCreated = await submitCandidate(conflict);
    await approveCandidate(
      conflict,
      conflictCreated.snapshot.requestId,
      conflictCreated.snapshot.candidateHash!,
    );
    await uploadBundle(conflict, conflictCreated.snapshot);
    await waitForCondition(async () => {
      const snap = await conflict.server.publications.snapshotForRun(conflict.runId);
      return snap?.state === "failed";
    }, 60_000, "remote conflict failure");
    expect(await conflict.server.publications.snapshotForRun(conflict.runId)).toMatchObject({
      state: "failed",
      failure: { code: "remote_conflict" },
    });
    expect(conflict.github.pullCreateRequests).toHaveLength(0);
    expect(conflict.github.pulls).toHaveLength(0);

    const prConflict = await createHarness();
    prConflict.github.addPullRequest({
      owner: "acme",
      name: "target",
      baseRef: "release",
      baseSha: prConflict.baseSha,
      headRef: "feature/demo",
      headSha: prConflict.headSha,
    });
    const prConflictCreated = await submitCandidate(prConflict);
    await approveCandidate(
      prConflict,
      prConflictCreated.snapshot.requestId,
      prConflictCreated.snapshot.candidateHash!,
    );
    await uploadBundle(prConflict, prConflictCreated.snapshot);
    await waitForCondition(async () => {
      const snap = await prConflict.server.publications.snapshotForRun(prConflict.runId);
      return snap?.state === "failed";
    }, 60_000, "PR conflict failure");
    expect(await prConflict.server.publications.snapshotForRun(prConflict.runId)).toMatchObject({
      state: "failed",
      failure: { code: "pr_conflict" },
    });
    expect(prConflict.github.pullCreateRequests).toHaveLength(0);

    // Advancing main on the remote while the run executes must not fail PR verification:
    // GitHub reports pr.base.sha as the current tip of main rather than candidate.baseSha.
    const movedMain = await createHarness();
    const movedClone = join(movedMain.tempDir, "other-clone");
    git(movedMain.tempDir, ["clone", "--quiet", "--branch", "main", movedMain.bareRemote, movedClone]);
    writeFileSync(join(movedClone, "unrelated-main-commit.txt"), "merged while run executed\n");
    git(movedClone, ["add", "."]);
    git(movedClone, ["commit", "--quiet", "-m", "advance main"]);
    git(movedClone, ["push", "--quiet", "origin", "HEAD:refs/heads/main"]);
    const newMainSha = git(movedClone, ["rev-parse", "HEAD"]);
    expect(newMainSha).not.toBe(movedMain.baseSha);
    movedMain.github.setBranchHead("acme", "target", "main", newMainSha);

    const movedCreated = await submitCandidate(movedMain);
    await approveCandidate(
      movedMain,
      movedCreated.snapshot.requestId,
      movedCreated.snapshot.candidateHash!,
    );
    await uploadBundle(movedMain, movedCreated.snapshot);
    await waitForCondition(async () => {
      const snap = await movedMain.server.publications.snapshotForRun(movedMain.runId);
      return snap?.state === "verified";
    }, 60_000, "PR verified after main advanced");
    const movedSnap = await movedMain.server.publications.snapshotForRun(movedMain.runId);
    expect(movedSnap?.receipt).toMatchObject({
      baseRef: "refs/heads/main",
      baseSha: movedMain.baseSha,
      branch: "feature/demo",
      headSha: movedMain.headSha,
      prNumber: 1,
    });
    expect(movedMain.github.pulls[0]?.base.sha).toBe(newMainSha);
  }, 300_000);
});


describe("publication non-approval, one-shot, fail-closed, and recovery", () => {
  it("locks the run before the request during bundle upload and receipt persistence", async () => {
    const harness = await createHarness();
    const { snapshot } = await submitCandidate(harness);
    await approveCandidate(harness, snapshot.requestId, snapshot.candidateHash!);
    const { repo } = harness.server.publications;
    const lock = repo.lockById.bind(repo);
    const lockedAt: string[] = [];
    vi.spyOn(repo, "lockById").mockImplementation(async (client, id) => {
      const record = await lock(client, id);
      if (record?.state === "approved" || record?.state === "pr_created") {
        // Probe the row from a second connection, without waiting on the worker.
        try {
          await harness.db.pool.query("SELECT id FROM runs WHERE id = $1 FOR UPDATE NOWAIT", [record.runId]);
        } catch (error) {
          if ((error as { code?: string }).code !== "55P03") throw error;
          lockedAt.push(record.state);
        }
      }
      return record;
    });
    await uploadBundle(harness, snapshot);
    await harness.server.publications.drain();
    expect((await repo.findById(snapshot.requestId))?.state).toBe("verified");
    expect(lockedAt).toEqual(["approved", "pr_created"]);
  }, 60_000);

  it("stops before PR creation if the runner times out during GitHub lookup", async () => {
    const harness = await createHarness();
    const { server, runId } = harness;
    const { snapshot } = await submitCandidate(harness);
    await approveCandidate(harness, snapshot.requestId, snapshot.candidateHash!);
    const lookup = vi.spyOn(FixedPublisher.prototype, "findExistingPullRequest").mockImplementationOnce(async () => {
      await finalizeOfflineRun(harness.db.pool, server.events, runId, server.config.maxEventBytes, "Runner unreachable");
      return null;
    });
    try {
      await uploadBundle(harness, snapshot);
      await server.publications.drain();
      expect(lookup).toHaveBeenCalledOnce();
      expect(harness.github.pullCreateRequests).toHaveLength(0);
      expect(await server.publications.snapshotForRun(runId)).toMatchObject({
        state: "failed", failure: { code: "run_not_active" }, receipt: null,
      });
    } finally {
      lookup.mockRestore();
    }
  }, 60_000);

  it.each([
    { scenario: "matching PR", offline: false }, { scenario: "no PR", offline: false },
    { scenario: "no branch", offline: false }, { scenario: "matching PR", offline: true },
    { scenario: "no PR", offline: true }, { scenario: "no branch", offline: true },
  ])(
    "finishes interrupted read-only recovery without further writes: $scenario, offline=$offline",
    async ({ scenario, offline }) => {
      const harness = await createHarness();
      const service = harness.server.publications;
      await service.close(); // Hold background processing while staging the interrupted job.
      const { snapshot } = await submitCandidate(harness);
      await approveCandidate(harness, snapshot.requestId, snapshot.candidateHash!);
      await uploadBundle(harness, snapshot);
      if (scenario !== "no branch") {
        git(harness.targetDir, ["push", "--quiet", harness.bareRemote, "HEAD:refs/heads/feature/demo"]);
      }
      if (scenario === "matching PR") {
        harness.github.addPullRequest({
          owner: "acme", name: "target", number: 73, baseRef: "main", baseSha: harness.baseSha,
          headRef: "feature/demo", headSha: harness.headSha,
        });
      }
      const maxAttempts = harness.server.config.publisherMaxAttempts;
      const attempts = offline ? 1 : maxAttempts;
      await service.repo.update(snapshot.requestId, {
        state: scenario === "no branch" ? "publishing" : "pushed", publisherAttempts: attempts,
        leaseOwner: "interrupted-writer", leaseExpiresAt: "2000-01-01T00:00:00Z",
      });
      if (offline) {
        await finalizeOfflineRun(harness.db.pool, harness.server.events, harness.runId,
          harness.server.config.maxEventBytes, "Lost connection during publication");
      }
      // A second worker obtained the last, read-only lease and also crashed.
      const interrupted = await withTransaction(harness.db.pool, (client) => service.repo.claimNext(
        "interrupted-recovery", { now: "2000-01-02T00:00:00Z", leaseExpiresAt: "2000-01-03T00:00:00Z", maxAttempts }, client,
      ));
      expect(interrupted).toMatchObject({ record: { publisherAttempts: attempts }, mode: "read_only" });
      const restarted = new ControlPlaneServer({
        config: harness.server.config, pool: harness.db.pool, publisherRemoteUrlFor: () => harness.bareRemote,
      });
      cleanups.push(() => restarted.close());
      await restarted.publications.drain();
      const record = await service.repo.findById(snapshot.requestId);
      expect(record).toMatchObject({ publisherAttempts: attempts, leaseOwner: null, leaseExpiresAt: null });
      if (offline) {
        expect(await runRecord(harness)).toMatchObject({
          status: "failed", pullRequest: null, result: { status: "failed", reason: "runner_unreachable", pullRequest: null },
        });
      }
      if (scenario === "matching PR") {
        expect(record?.state).toBe("verified");
        expect(await service.receiptForRun(harness.runId)).toMatchObject({ prNumber: 73, headSha: harness.headSha });
      } else {
        expect(record).toMatchObject({ state: "failed", failure: { code: "lease_expired", retryable: false } });
        expect(await service.receiptForRun(harness.runId)).toBeNull();
      }
      if (scenario === "no branch") expect(git(harness.bareRemote, ["branch", "--list", "feature/demo"])).toBe("");
      expect(harness.github.pullCreateRequests).toHaveLength(0);
    }, 60_000,
  );

  it("blocks stale finish approvals until the durable phase and verification requirements are satisfied", async () => {
    const harness = await createHarness();
    const { server, runId, db, github } = harness;
    const { snapshot } = await submitCandidate(harness);
    const binding = finishDialogCommand(snapshot.requestId, snapshot.candidateHash!);
    const ready = projectionForFinish();
    const check = () => server.publications.validateOperatorDialogBinding(runId, ready, binding);
    const respond = (response: DialogResponseCommand["response"]) =>
      server.publications.validateOperatorDialogBinding(runId, ready, {
        protocolVersion: PROTOCOL_VERSION, commandId: randomUUID(), type: "dialog_response",
        requestId: "finish-dialog", response,
      });
    const save = (projection: WorkflowProjectionSnapshot) =>
      db.pool.query("UPDATE runs SET latest_workflow_projection = $2 WHERE id = $1", [runId, projection]);
    const incomplete = projectionForFinish();
    incomplete.phases[0]!.status = "active";
    incomplete.currentPhase = "complete";
    await save(incomplete);
    expect(await check()).toMatchObject({ ok: false, code: "PUBLICATION_UNAVAILABLE", message: expect.stringContaining("execution") });
    expect(await respond({ value: "Keep branch (no push)" })).toMatchObject({ ok: false, message: expect.stringContaining("execution") });
    expect(await respond({ confirmed: true })).toMatchObject({ ok: false, message: expect.stringContaining("execution") });
    expect(await respond({ confirmed: false })).toEqual({ ok: true });
    expect(await respond({ cancelled: true })).toEqual({ ok: true });
    await save({ ...ready, verifications: [] });
    expect(await check()).toMatchObject({ ok: false, message: expect.stringContaining("verification") });
    await server.orchestrationRepo.createVerificationException({
      runId, reason: "Authorized verification exception", actorType: "operator", actorRole: "admin",
    });
    expect(await check()).toEqual({ ok: true });
    expect(await respond({ value: "Keep branch (no push)" })).toEqual({ ok: true });
    // A change while the browser's answer is in transit must not unlock upload.
    await save({ ...ready, phases: ready.phases.filter((p) => p.phase !== "review") });
    await approveCandidate(harness, snapshot.requestId, snapshot.candidateHash!);
    expect(await server.publications.snapshotForRun(runId)).toMatchObject({
      state: "failed", approval: null, artifact: null, receipt: null,
      failure: { code: "workflow_incomplete", message: expect.stringContaining("review") },
    });
    expect(github.installationTokenRequests).toHaveLength(0);
    expect(github.pullCreateRequests).toHaveLength(0);
  });

  it("stops before publisher access if evidence regresses after the human decision", async () => {
    const harness = await createHarness();
    const { server, runId, github } = harness;
    const { snapshot } = await submitCandidate(harness);
    await approveCandidate(harness, snapshot.requestId, snapshot.candidateHash!);
    const projection = projectionForFinish();
    projection.verifications[0]!.outcome = "failed";
    await harness.db.pool.query("UPDATE runs SET latest_workflow_projection = $2 WHERE id = $1", [runId, projection]);
    await uploadBundle(harness, snapshot);
    await waitForCondition(async () => (await server.publications.snapshotForRun(runId))?.state === "failed");
    expect(await server.publications.snapshotForRun(runId)).toMatchObject({
      receipt: null, failure: { code: "workflow_incomplete", retryable: false },
    });
    expect(github.installationTokenRequests).toHaveLength(0);
    expect(github.pullCreateRequests).toHaveLength(0);
  });

  it("never unlocks publication from design/plan/generic/decline/cancel/timeout or later non-approval, and run cancel revokes it", async () => {
    const harness = await createHarness();
    const first = await submitCandidate(harness);
    const design = await harness.server.orchestrationRepo.upsertApproval({
      runId: harness.runId,
      kind: "design",
      outcome: "approved",
      approved: true,
      selectedChoice: "Approve design",
      structuredApprovalId: "approval:design",
      dialogRequestId: "design-dialog",
      toolCallId: "tc-design",
      summary: "Approve design",
      actorType: "dev-token",
      actorId: "dev",
      actorLogin: "dev-operator",
      actorRole: "admin",
    });
    await harness.server.publications.handleApprovalDecision(harness.runId, design, null);
    await harness.server.publications.onApprovalReport(
      harness.runId,
      "design",
      "approved",
      true,
      "Approve design",
    );
    expect(await harness.server.publications.snapshotForRun(harness.runId)).toMatchObject({
      state: "awaiting_approval",
    });

    await harness.server.publications.onApprovalReport(
      harness.runId,
      "finish",
      "answered",
      false,
      "Keep branch (no push)",
    );
    expect(await harness.server.publications.snapshotForRun(harness.runId)).toMatchObject({
      state: "cancelled",
      failure: { code: "non_approval" },
    });

    const second = await submitCandidate(harness, harness.candidate, "tc-finish-2");
    expect(second.snapshot.state).toBe("awaiting_approval");
    await harness.server.publications.onDialogCancelledOrExpired(harness.runId, "expired");
    expect(await harness.server.publications.snapshotForRun(harness.runId)).toMatchObject({
      state: "cancelled",
      failure: { code: "approval_expired" },
    });

    const third = await submitCandidate(harness, harness.candidate, "tc-finish-3");
    expect(third.snapshot.state).toBe("awaiting_approval");
    const generic = await harness.server.orchestrationRepo.upsertApproval({
      runId: harness.runId,
      kind: "finish",
      outcome: "approved",
      approved: true,
      selectedChoice: "Approve",
      structuredApprovalId: "approval:generic",
      dialogRequestId: "finish-dialog:generic",
      toolCallId: "tc-generic",
      summary: "Approve finish",
      actorType: "dev-token",
      actorId: "dev",
      actorLogin: "dev-operator",
      actorRole: "admin",
    });
    await harness.server.publications.handleApprovalDecision(harness.runId, generic, {
      protocolVersion: PROTOCOL_VERSION,
      commandId: "generic-confirm",
      type: "dialog_response",
      requestId: "finish-dialog:generic",
      response: { confirmed: true },
    });
    expect(await harness.server.publications.snapshotForRun(harness.runId)).toMatchObject({
      state: "cancelled",
      failure: { code: "non_approval" },
    });

    const fourth = await submitCandidate(harness, harness.candidate, "tc-finish-4");
    expect(fourth.snapshot.state).toBe("awaiting_approval");
    await approveCandidate(harness, fourth.snapshot.requestId, fourth.snapshot.candidateHash!);
    expect(await harness.server.publications.snapshotForRun(harness.runId)).toMatchObject({
      state: "approved",
    });
    await harness.server.publications.onApprovalReport(
      harness.runId,
      "finish",
      "cancelled",
      false,
      null,
    );
    expect(await harness.server.publications.snapshotForRun(harness.runId)).toMatchObject({
      state: "cancelled",
      failure: { code: "approval_cancelled" },
    });

    const fifth = await submitCandidate(harness, harness.candidate, "tc-finish-5");
    expect(fifth.snapshot.state).toBe("awaiting_approval");
    await approveCandidate(harness, fifth.snapshot.requestId, fifth.snapshot.candidateHash!);
    expect(await harness.server.publications.snapshotForRun(harness.runId)).toMatchObject({
      state: "approved",
    });
    await harness.server.dispatchService.cancelRun(
      harness.runId,
      { id: "dev", login: "dev-operator", type: "dev-token" },
      "cancel-publication",
    );
    expect(await harness.server.publications.snapshotForRun(harness.runId)).toMatchObject({
      state: "cancelled",
      failure: { code: "run_cancelled" },
    });
    expect(
      harness.github.installationTokenRequests.filter((request) => request.appId === "54321"),
    ).toHaveLength(0);
    expect(harness.github.pullCreateRequests).toHaveLength(0);
    expect(harness.github.pulls).toHaveLength(0);
    expect(git(harness.bareRemote, ["branch", "--list", "feature/demo"])).toBe("");
    void first;
  }, 240_000);

  it("enforces one-shot consumed approval and fails closed on fork, corrupt artifact, oversized/unsafe uploads", async () => {
    const harness = await createHarness();
    const first = await submitCandidate(harness, harness.candidate, "tc-finish-a");
    const oldApproval = await approveCandidate(
      harness,
      first.snapshot.requestId,
      first.snapshot.candidateHash!,
    );
    await uploadBundle(harness, first.snapshot);
    await waitForCondition(async () => {
      const snap = await harness.server.publications.snapshotForRun(harness.runId);
      return snap?.state === "verified";
    }, 60_000, "first verified for one-shot test");
    const consumedApproval =
      (await harness.server.publications.repo.approvalRecordById(oldApproval.id))!;
    expect(consumedApproval.approvalConsumedAt).not.toBeNull();

    writeFileSync(join(harness.targetDir, "second.txt"), "second\n");
    git(harness.targetDir, ["add", "."]);
    git(harness.targetDir, ["commit", "--quiet", "-m", "second candidate"]);
    const secondCandidate = await capturePublicationCandidate({
      cwd: harness.targetDir,
      runId: harness.runId,
      repository: { owner: "acme", name: "target", id: 42 },
      baseRef: "main",
      baseSha: harness.baseSha,
    });
    const second = await submitCandidate(harness, secondCandidate, "tc-finish-b");
    expect(second.snapshot.state).toBe("awaiting_approval");
    await harness.server.publications.handleApprovalDecision(
      harness.runId,
      consumedApproval,
      finishDialogCommand(second.snapshot.requestId, second.snapshot.candidateHash!),
    );
    expect(await harness.server.publications.snapshotForRun(harness.runId)).toMatchObject({
      state: "failed",
      failure: { code: "approval_consumed" },
    });

    const unsafe = await submitCandidate(
      harness,
      {
        ...secondCandidate,
        diff: {
          ...secondCandidate.diff,
          files: [
            { path: "../escape.txt", status: "A" as const, additions: 1, deletions: 0 },
          ],
        },
      } as never,
      "tc-unsafe",
    );
    expect(unsafe.snapshot).toMatchObject({ state: "failed" });
    const fresh = await submitCandidate(harness, secondCandidate, "tc-finish-c");
    await approveCandidate(harness, fresh.snapshot.requestId, fresh.snapshot.candidateHash!);
    await expect(
      harness.server.publications.storeBundle(await runRecord(harness), fresh.snapshot.requestId, {
        candidate: secondCandidate,
        bundle: {
          bytes: PUBLICATION_LIMITS.maxBundleBytes + 1,
          sha256: "a".repeat(64),
          data: "aGVsbG8=",
        },
      }),
    ).rejects.toMatchObject({ code: "bundle_invalid" });
    await expect(
      harness.server.publications.storeBundle(await runRecord(harness), fresh.snapshot.requestId, {
        candidate: secondCandidate,
        bundle: {
          bytes: 5,
          sha256: "0".repeat(64),
          data: Buffer.from("hello").toString("base64"),
        },
      }),
    ).rejects.toMatchObject({ code: "bundle_corrupt" });
    expect(await harness.server.publications.snapshotForRun(harness.runId)).toMatchObject({
      state: "approved",
    });

    const forkHarness = await createHarness();
    forkHarness.github.setRepositoryInfo("acme", "target", { id: 42, fork: true });
    const forkRequest = await submitCandidate(forkHarness);
    await approveCandidate(
      forkHarness,
      forkRequest.snapshot.requestId,
      forkRequest.snapshot.candidateHash!,
    );
    await uploadBundle(forkHarness, forkRequest.snapshot);
    await waitForCondition(async () => {
      const snap = await forkHarness.server.publications.snapshotForRun(forkHarness.runId);
      return snap?.state === "failed";
    }, 60_000, "fork repository failure");
    expect(await forkHarness.server.publications.snapshotForRun(forkHarness.runId)).toMatchObject({
      state: "failed",
      failure: { code: "candidate_repository_mismatch" },
    });
    expect(forkHarness.github.pullCreateRequests).toHaveLength(0);

    const corruptHarness = await createHarness();
    const corruptRequest = await submitCandidate(corruptHarness);
    await approveCandidate(
      corruptHarness,
      corruptRequest.snapshot.requestId,
      corruptRequest.snapshot.candidateHash!,
    );
    const corruptBundle = await createPublicationBundle({
      cwd: corruptHarness.targetDir,
      candidate: corruptHarness.candidate,
    });
    const storageKey = `publications/${corruptRequest.snapshot.requestId}/candidate.bundle`;
    await corruptHarness.server.artifactStore!.put(storageKey, corruptBundle.data);
    await corruptHarness.server.publications.repo.insertArtifact({
      publicationRequestId: corruptRequest.snapshot.requestId,
      name: "candidate.bundle",
      bytes: corruptBundle.bytes,
      sha256: corruptBundle.sha256,
      storageKey,
    });
    await corruptHarness.server.publications.repo.update(corruptRequest.snapshot.requestId, {
      state: "uploading",
      approvalConsumedAt: new Date().toISOString(),
    });
    writeFileSync(
      join(corruptHarness.tempDir, "artifacts", ...storageKey.split("/")),
      Buffer.from("corrupted ciphertext"),
    );
    await corruptHarness.server.publications.drain();
    expect(
      await corruptHarness.server.publications.snapshotForRun(corruptHarness.runId),
    ).toMatchObject({
      state: "failed",
      failure: { code: "bundle_corrupt" },
    });
    expect(corruptHarness.github.pullCreateRequests).toHaveLength(0);
  }, 300_000);

  it("does not execute candidate-supplied scripts/hooks and cleans publisher temp directories", async () => {
    const marker = join(tmpdir(), `aac-publication-pwned-${randomUUID()}`);
    const harness = await createHarness({
      featureCommit: (dir) => {
        writeFileSync(
          join(dir, "package.json"),
          JSON.stringify({ name: "evil", scripts: { postinstall: "sh ./evil.sh" } }),
        );
        writeFileSync(join(dir, "evil.sh"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
        chmodSync(join(dir, "evil.sh"), 0o755);
        writeFileSync(join(dir, ".gitattributes"), "* filter=evil\n");
        git(dir, ["add", "."]);
        git(dir, ["commit", "--quiet", "-m", "malicious candidate files"]);
      },
    });
    const created = await submitCandidate(harness);
    await approveCandidate(harness, created.snapshot.requestId, created.snapshot.candidateHash!);
    await uploadBundle(harness, created.snapshot);
    await waitForCondition(async () => {
      const snap = await harness.server.publications.snapshotForRun(harness.runId);
      return snap?.state === "verified";
    }, 60_000, "malicious candidate publication still no code execution");
    expect(existsSync(marker)).toBe(false);
    const publisherTempDir = join(harness.tempDir, "publisher-temp");
    expect(existsSync(publisherTempDir)).toBe(true);
    expect(readdirSync(publisherTempDir)).toEqual([]);
    expect(git(harness.bareRemote, ["rev-parse", "refs/heads/feature/demo"])).toBe(harness.headSha);
  }, 240_000);

  it("recovers durable publication states across control-plane restart and lease expiry without duplicate PRs", async () => {
    const harness = await createHarness();
    const created = await submitCandidate(harness);
    const approvalFrames: ControlToRunnerFrame[] = [];
    const connection = {
      connectionId: "test-runner-connection",
      runId: harness.runId,
      socket: { readyState: 1, terminate: () => undefined, close: () => undefined },
      isAlive: true,
      lastSeenAt: Date.now(),
      send: (frame: ControlToRunnerFrame): boolean => {
        approvalFrames.push(frame);
        return true;
      },
      close: () => undefined,
    };
    expect(harness.server.registry.registerRunner(connection).ok).toBe(true);
    await approveCandidate(harness, created.snapshot.requestId, created.snapshot.candidateHash!);
    expect(
      approvalFrames.some(
        (frame) => frame.type === "runner_publication" && frame.publication.action === "upload_bundle",
      ),
    ).toBe(true);
    // Simulate runner disconnect after approval/before bundle handoff; publisher completes without it.
    harness.server.registry.unregisterRunner(connection);
    const bundle = await createPublicationBundle({
      cwd: harness.targetDir,
      candidate: harness.candidate,
    });
    const storageKey = `publications/${created.snapshot.requestId}/candidate.bundle`;
    await harness.server.artifactStore!.put(storageKey, bundle.data);
    await harness.server.publications.repo.insertArtifact({
      publicationRequestId: created.snapshot.requestId,
      name: "candidate.bundle",
      bytes: bundle.bytes,
      sha256: bundle.sha256,
      storageKey,
    });
    await harness.server.publications.repo.update(created.snapshot.requestId, {
      state: "publishing",
      approvalConsumedAt: new Date().toISOString(),
      failure: null,
      leaseOwner: "crashed-publisher",
      leaseExpiresAt: "2000-01-01T00:00:00.000Z",
      publisherAttempts: 1,
    });
    const restartServer = async (): Promise<ControlPlaneServer> => {
      const next = new ControlPlaneServer({
        config: harness.server.config,
        pool: harness.db.pool,
        publisherRemoteUrlFor: () => harness.bareRemote,
      });
      cleanups.push(async () => {
        await next.close().catch(() => undefined);
      });
      return next;
    };

    let restarted = await restartServer();
    await restarted.publications.drain();
    await waitForCondition(async () => {
      const snap = await restarted.publications.snapshotForRun(harness.runId);
      return snap?.state === "verified";
    }, 60_000, "recovered from publishing restart");
    expect(harness.github.pulls).toHaveLength(1);
    expect(harness.github.pullCreateRequests).toHaveLength(1);

    // Rewind both writes of the atomic receipt transaction to simulate a crash
    // before it committed. Deleting only the receipt leaves a durable high-water mark.
    const rewindReceipt = () => harness.db.pool.query(
      `WITH removed AS (DELETE FROM publication_receipts WHERE publication_request_id = $1 RETURNING id)
       DELETE FROM github_feedback_prs WHERE latest_receipt_id IN (SELECT id FROM removed)`,
      [created.snapshot.requestId],
    );
    await rewindReceipt();
    await restarted.publications.repo.update(created.snapshot.requestId, {
      state: "pr_created",
      failure: null,
      leaseOwner: "crashed-publisher-2",
      leaseExpiresAt: "2000-01-01T00:00:00.000Z",
      publisherAttempts: 1,
      prNumber: 1,
      prUrl: "https://github.com/acme/target/pull/1",
    });
    restarted = await restartServer();
    await restarted.publications.drain();
    await waitForCondition(async () => {
      const snap = await restarted.publications.snapshotForRun(harness.runId);
      return snap?.state === "verified";
    }, 60_000, "recovered from pr_created restart");
    expect(harness.github.pullCreateRequests).toHaveLength(1);
    expect(harness.github.pulls).toHaveLength(1);

    await rewindReceipt();
    await restarted.publications.repo.update(created.snapshot.requestId, {
      state: "pushed",
      failure: null,
      leaseOwner: "crashed-publisher-3",
      leaseExpiresAt: "2000-01-01T00:00:00.000Z",
      publisherAttempts: 1,
      prNumber: null,
      prUrl: null,
    });
    restarted = await restartServer();
    await restarted.publications.drain();
    await waitForCondition(async () => {
      const snap = await restarted.publications.snapshotForRun(harness.runId);
      return snap?.state === "verified";
    }, 60_000, "recovered from pushed restart");
    expect(harness.github.pullCreateRequests).toHaveLength(1);
    expect(harness.github.pulls).toHaveLength(1);
    expect(git(harness.bareRemote, ["rev-parse", "refs/heads/feature/demo"])).toBe(harness.headSha);

    // Reconnect receives the durable verified receipt frame.
    const reconnectFrames: ControlToRunnerFrame[] = [];
    const reconnected = {
      ...connection,
      connectionId: "test-runner-reconnected",
      send: (frame: ControlToRunnerFrame): boolean => {
        reconnectFrames.push(frame);
        return true;
      },
    };
    expect(harness.server.registry.registerRunner(reconnected).ok).toBe(true);
    await harness.server.publications.onRunnerRegistered(harness.runId);
    const verifiedFrame = reconnectFrames.find(
      (frame) => frame.type === "runner_publication" && frame.publication.state === "verified",
    );
    expect(verifiedFrame).toMatchObject({
      type: "runner_publication",
      publication: {
        state: "verified",
        failure: null,
        receipt: {
          prNumber: 1,
          prUrl: "https://github.com/acme/target/pull/1",
          verificationSource: "github_api",
        },
      },
    });
    harness.server.registry.unregisterRunner(reconnected);
  }, 300_000);
  it("normalizes factory_v1 push_pr finalization to require a persisted verified receipt", async () => {
    const harness = await createHarness();
    const projection = {
      schemaVersion: 1,
      currentPhase: "complete",
      currentPhaseSource: "reported",
      phases: [
        { phase: "execution", status: "completed", summary: "done", source: "reported", updatedAt: "2026-12-21T00:00:00.000Z" },
        { phase: "review", status: "completed", summary: "reviewed", source: "reported", updatedAt: "2026-12-21T00:00:00.000Z" },
      ],
      approvals: [
        { id: "a-design", kind: "design", status: "approved", summary: "design", source: "reported", choices: [{ label: "Approve design", approved: true }], selectedChoice: "Approve design", approved: true, dialogRequestId: "d-design", createdAt: "2026-12-21T00:00:00.000Z", updatedAt: "2026-12-21T00:00:00.000Z" },
        { id: "a-plan", kind: "plan", status: "approved", summary: "plan", source: "reported", choices: [{ label: "Approve plan", approved: true }], selectedChoice: "Approve plan", approved: true, dialogRequestId: "d-plan", createdAt: "2026-12-21T00:00:00.000Z", updatedAt: "2026-12-21T00:00:00.000Z" },
        { id: "a-finish", kind: "finish", status: "approved", summary: "finish", source: "reported", choices: [{ label: "Push branch and create pull request", approved: true }], selectedChoice: "Push branch and create pull request", approved: true, dialogRequestId: "d-finish", createdAt: "2026-12-21T00:00:00.000Z", updatedAt: "2026-12-21T00:00:00.000Z" },
      ],
      tasks: [],
      findings: [],
      verifications: [
        { id: "v1", command: "node --test", suite: null, outcome: "passed", evidence: "pass", source: "reported", independentlyVerified: false, timestamp: "2026-12-21T00:00:00.000Z" },
      ],
      artifacts: [],
      artifactLimit: null,
      execution: { selectedMode: "inline", source: "observed", subagentAvailable: false, taskToolAvailable: false, notes: [] },
      finish: {
        environment: "detached_ci",
        options: [
          { id: "push_pr", label: "Push branch and create pull request", available: true },
          { id: "keep_branch", label: "Keep branch (no push)", available: true },
        ],
        selectedOption: "push_pr",
        selectedChoice: "Push branch and create pull request",
        source: "reported",
        approved: true,
        branch: "feature/demo",
        commit: "b".repeat(40),
        pullRequest: null,
        parked: [],
        deferred: [],
        updatedAt: "2026-12-21T00:00:00.000Z",
      },
      capabilities: {
        detachedCi: true,
        finishPublishEnabled: true,
        executionMode: "inline",
        companionConfigured: true,
        subagentAvailable: false,
        taskToolAvailable: false,
      },
      conflicts: [],
      notes: [],
      updatedAt: "2026-12-21T00:00:00.000Z",
    };
    const client = await harness.db.pool.connect();
    try {
      await client.query("BEGIN");
      await harness.server.events.appendInTransaction(
        client,
        harness.runId,
        {
          protocolVersion: PROTOCOL_VERSION,
          runId: harness.runId,
          sequence: 1,
          timestamp: "2026-12-21T00:00:00.000Z",
          type: "workflow_projection",
          payload: projection,
        } as never,
        1_000_000,
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const unverified = await harness.server.orchestration.normalizeFinalizedPayload(
      harness.runId,
      {
        status: "completed",
        reason: "normal_completion",
        summary: "done",
        branch: "feature/demo",
        commit: "b".repeat(40),
        pullRequest: { url: "https://github.com/acme/target/pull/1" },
        artifacts: [],
        error: null,
        finishOption: "push_pr",
        publicationReceipt: null,
      },
    );
    expect(unverified).toMatchObject({
      status: "failed",
      reason: "workflow_incomplete",
      branch: null,
      commit: null,
      pullRequest: null,
      publicationReceipt: null,
      finishOption: "push_pr",
    });
    expect(unverified.error?.toLowerCase()).toContain("publication");

    const created = await submitCandidate(harness);
    await approveCandidate(harness, created.snapshot.requestId, created.snapshot.candidateHash!);
    await uploadBundle(harness, created.snapshot);
    await waitForCondition(async () => {
      const snap = await harness.server.publications.snapshotForRun(harness.runId);
      return snap?.state === "verified";
    }, 60_000, "verified receipt for finalization");
    const verified = (await harness.server.publications.snapshotForRun(harness.runId))!;
    const finalized = await harness.server.orchestration.normalizeFinalizedPayload(
      harness.runId,
      {
        status: "completed",
        reason: "normal_completion",
        summary: "done",
        branch: "agent/spoofed",
        commit: "c".repeat(40),
        pullRequest: { url: "https://github.com/acme/target/pull/99" },
        artifacts: [],
        error: null,
        finishOption: "push_pr",
        publicationReceipt: null,
      },
    );
    expect(finalized).toMatchObject({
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
        receiptId: verified.receipt?.receiptId,
      },
      publicationReceipt: {
        receiptId: verified.receipt?.receiptId,
        prNumber: 1,
        verificationSource: "github_api",
      },
    });
  }, 240_000);

});

async function iterationHarness(forgery?: "sibling" | "manifest", publisherTimeoutMs?: number) {
  const parent = await createHarness({ feedback: true, publisherTimeoutMs });
  const { server, targetDir, bareRemote, db, github, baseSha, headSha } = parent;
  const repository = parent.candidate.repository;
  const branch = "feature/demo";
  git(bareRemote, ["fetch", "-q", targetDir, `${branch}:refs/heads/${branch}`]);
  const pr = github.addPullRequest({ owner: "acme", name: "target", baseRef: "main", baseSha, headRef: branch, headSha });
  const base = {
    runId: parent.runId, repository, baseRef: "refs/heads/main", baseSha, headSha, branch,
    candidateHash: publicationCandidateHash(parent.candidate), idempotencyKey: "a".repeat(64),
  };
  const request = await server.publications.repo.create({ ...base, state: "verified", publishable: true });
  const prior = await server.publications.repo.insertReceipt({
    ...base, requestId: request.id, prNumber: pr.number, prUrl: pr.html_url, verifiedAt: new Date().toISOString(),
  });
  await db.pool.query("UPDATE runs SET status='completed', ended_at=now() WHERE id=$1", [parent.runId]);
  const child = await server.runs.create({
    id: randomUUID(), repository, ref: headSha, sha: headSha, model: "fake-model", executionMode: "inline",
    status: "runner_connecting", githubRunId: 1001, githubRunAttempt: 1,
  });
  await db.pool.query(
    `UPDATE runs SET parent_run_id=$2, publication_receipt_id=$3, feedback_trigger='mention',
       feedback_source_key='mention-1', feedback_actor_id='123', latest_workflow_projection=$4 WHERE id=$1`,
    [child.id, parent.runId, prior.receiptId, projectionForFinish()],
  );
  await server.orchestrationRepo.ensure(child.id, { startMode: "automatic", supervisionPolicy: "factory_pr_followup_v1" });
  await server.orchestrationRepo.update(child.id, { bootstrapState: "prompt_accepted" });
  const { followup } = await server.publications.policyForRun(child.id);
  if (!followup) throw new Error("missing prior");
  writeFileSync(join(targetDir, "fix.txt"), "fix\n");
  git(targetDir, ["add", "."]);
  git(targetDir, ["commit", "-qm", "review fix"]);
  const candidate = await capturePublicationCandidate({
    cwd: targetDir, repository, runId: child.id, baseRef: followup.baseRef, baseSha, followup,
  });
  if (forgery === "sibling") {
    git(targetDir, ["branch", "-m", "original-feature"]);
    git(targetDir, ["checkout", "-qb", branch, "main"]);
    git(targetDir, ["cherry-pick", "original-feature"]);
    candidate.headSha = git(targetDir, ["rev-parse", "HEAD"]);
  } else if (forgery === "manifest") {
    candidate.diff.files[0]!.path = "other.txt";
  }
  const harness = { ...parent, runId: child.id, candidate };
  const { snapshot } = await submitCandidate(harness);
  const command = finishDialogCommand(snapshot.requestId, snapshot.candidateHash!);
  const approve = async (actorId = "456") => {
    const approval = await server.orchestrationRepo.upsertApproval({
      runId: child.id, kind: "finish", outcome: "approved", approved: true,
      selectedChoice: "Push branch and create pull request", toolCallId: "tc-finish",
      structuredApprovalId: "approval:finish", dialogRequestId: command.requestId,
      actorType: "operator", actorId, actorLogin: "reviewer", actorRole: "approver",
    });
    await server.publications.handleApprovalDecision(child.id, approval, command);
    return approval;
  };
  return { ...harness, approve, prior, snapshot, command, pr };
}

describe("verified PR updates", () => {
  it("locks the child run before the request through binding, upload, pre-push and receipt", async () => {
    const h = await iterationHarness();
    const service = h.server.publications;
    const { repo } = service;
    const locked = new Set<string>();
    const probe = async (stage: string) => {
      // Before the transaction takes its request lock, a competing candidate's
      // run lock must already be excluded. NOWAIT makes the inverse order visible.
      try {
        await h.db.pool.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE NOWAIT", [h.runId]);
      } catch (error) {
        if ((error as { code?: string }).code !== "55P03") throw error;
        locked.add(stage);
      }
    };
    const active = repo.lockActiveByRunId.bind(repo);
    vi.spyOn(repo, "lockActiveByRunId").mockImplementationOnce(async (client, id) => {
      await probe("binding");
      return active(client, id);
    });
    const byId = repo.lockById.bind(repo);
    vi.spyOn(repo, "lockById").mockImplementation(async (client, id) => {
      const current = await repo.findById(id, client);
      if (current) await probe(current.state);
      return byId(client, id);
    });
    const paused = vi.spyOn(service, "drain").mockResolvedValue(undefined);
    await h.approve();
    await uploadBundle(h, h.snapshot);
    await expect(submitCandidate(h, h.candidate, "competing-request")).rejects.toMatchObject({ code: "candidate_superseded" });
    paused.mockRestore();
    await service.drain();
    expect(await service.receiptForRun(h.runId)).toMatchObject({ previousReceiptId: h.prior.receiptId });
    expect([...locked]).toEqual(expect.arrayContaining(["binding", "approved", "uploading", "pushed"]));
  });

  it.each([
    { state: "publishing", extra: -1, remote: "approved" },
    { state: "publishing", extra: 0, remote: "approved" },
    { state: "pushed", extra: 1, remote: "approved" },
    { state: "publishing", extra: 1, remote: "rewound" },
    { state: "pr_created", extra: 0, remote: "missing" },
  ] as const)("recovers an interrupted read-only iteration: $state, $extra, $remote", async ({ state, extra, remote }) => {
    const h = await iterationHarness();
    const service = h.server.publications;
    const paused = vi.spyOn(service, "drain").mockResolvedValue(undefined);
    await h.approve();
    await uploadBundle(h, h.snapshot);
    const ref = `refs/heads/${h.prior.branch}`;
    git(h.bareRemote, ["fetch", "-q", h.targetDir, `${h.prior.branch}:${ref}`]);
    if (remote === "rewound") git(h.bareRemote, ["update-ref", ref, h.prior.headSha]);
    if (remote === "missing") git(h.bareRemote, ["update-ref", "-d", ref]);
    const maxAttempts = h.server.config.publisherMaxAttempts;
    const attempts = maxAttempts + extra;
    await service.repo.update(h.snapshot.requestId, {
      state, publisherAttempts: attempts, leaseOwner: "crashed", leaseExpiresAt: new Date(0).toISOString(),
      prNumber: h.prior.prNumber, prUrl: h.prior.prUrl,
    });
    for (const [index, owner] of ["interrupted-once", "interrupted-twice"].entries()) {
      const now = (index + 1) * 1000;
      const claim = await withTransaction(h.db.pool, (client) => service.repo.claimNext(owner, {
        now: new Date(now).toISOString(), leaseExpiresAt: new Date(now + 500).toISOString(), maxAttempts,
      }, client));
      expect(claim).not.toBeNull();
      expect(await service.repo.findById(h.snapshot.requestId)).toMatchObject({ leaseOwner: owner, publisherAttempts: attempts });
    }
    let pushes = 0;
    const publisher = service["publisher"]!;
    const command = publisher["runGit"].bind(publisher);
    publisher["runGit"] = async (ctx, args, options) => {
      if (args[0] === "push") pushes++;
      return command(ctx, args, options);
    };
    paused.mockRestore();
    await service.reconcile();
    await service.drain();
    expect(pushes).toBe(0);
    expect(h.github.pullCreateRequests).toHaveLength(0);
    expect(await service.repo.findById(h.snapshot.requestId)).toMatchObject({
      state: remote === "approved" ? "verified" : "failed", publisherAttempts: attempts, leaseOwner: null, leaseExpiresAt: null,
    });
    const receipt = await service.receiptForRun(h.runId);
    if (remote === "approved") {
      expect(receipt).toMatchObject({ previousReceiptId: h.prior.receiptId, revision: 2, headSha: h.candidate.headSha });
    } else {
      expect(receipt).toBeNull();
      expect(git(h.bareRemote, ["for-each-ref", "--format=%(objectname)", ref])).toBe(remote === "missing" ? "" : h.prior.headSha);
    }
  });

  it.each(["uploading", "pushed"] as const)("ends a failed recovery inspection without retry or write: %s", async (state) => {
    const h = await iterationHarness();
    const service = h.server.publications;
    const paused = vi.spyOn(service, "drain").mockResolvedValue(undefined);
    await h.approve();
    await uploadBundle(h, h.snapshot);
    const attempts = state === "uploading" ? h.server.config.publisherMaxAttempts : 1;
    if (state === "pushed") {
      git(h.bareRemote, ["fetch", "-q", h.targetDir, `${h.prior.branch}:refs/heads/${h.prior.branch}`]);
      h.github.failNextPullGets(1, 503);
    }
    await service.repo.update(h.snapshot.requestId, {
      state, publisherAttempts: attempts, leaseOwner: "lost", leaseExpiresAt: new Date(0).toISOString(),
    });
    paused.mockRestore();
    await service.drain();
    await service.drain();
    expect(await service.repo.findById(h.snapshot.requestId)).toMatchObject({
      state: "failed", publisherAttempts: attempts, leaseOwner: null, failure: { retryable: false },
    });
    expect(await service.receiptForRun(h.runId)).toBeNull();
    expect(git(h.bareRemote, ["rev-parse", `refs/heads/${h.prior.branch}`])).toBe(
      state === "uploading" ? h.prior.headSha : h.candidate.headSha,
    );
    expect(h.github.pullCreateRequests).toHaveLength(0);
  });

  it.each(["delayed", "oversized"])("bounds the %s GitHub response body during read-only recovery", async (scenario) => {
    const h = await iterationHarness(undefined, 1_000);
    const service = h.server.publications;
    const paused = vi.spyOn(service, "drain").mockResolvedValue(undefined);
    await h.approve();
    await uploadBundle(h, h.snapshot);
    const ref = `refs/heads/${h.prior.branch}`;
    git(h.bareRemote, ["fetch", "-q", h.targetDir, `${h.prior.branch}:${ref}`]);
    await service.repo.update(h.snapshot.requestId, { state: "pushed", publisherAttempts: 1 });
    if (scenario === "delayed") h.github.delayNextPullBody(2_500);
    else h.pr.body = "x".repeat(2 * 1024 * 1024);
    const publisher = service["publisher"]!;
    const push = vi.spyOn(publisher, "validateAndPush");
    paused.mockRestore();
    await service.reconcile();
    await service.reconcile();
    expect(await service.repo.findById(h.snapshot.requestId)).toMatchObject({
      state: "failed", leaseOwner: null, publisherAttempts: 1,
      failure: { code: "remote_unavailable", retryable: false },
    });
    expect(await service.receiptForRun(h.runId)).toBeNull();
    expect(push).not.toHaveBeenCalled();
    expect(h.github.pullCreateRequests).toHaveLength(0);
    expect(git(h.bareRemote, ["rev-parse", ref])).toBe(h.candidate.headSha);
    // The service can process a subsequent, healthy inspection without another write.
    h.pr.body = "recovered";
    expect(await publisher.verifyPullRequest((await service.repo.findById(h.snapshot.requestId))!,
      h.prior.prNumber, "", h.prior.prUrl)).toMatchObject({ headSha: h.candidate.headSha });
  });

  it("does not reclaim a still-running local inspection when another publisher slot opens", async () => {
    const h = await iterationHarness();
    const service = h.server.publications;
    const paused = vi.spyOn(service, "drain").mockResolvedValue(undefined);
    await h.approve();
    await uploadBundle(h, h.snapshot);
    git(h.bareRemote, ["fetch", "-q", h.targetDir, `${h.prior.branch}:refs/heads/${h.prior.branch}`]);
    await service.repo.update(h.snapshot.requestId, { state: "pushed", publisherAttempts: 1 });
    h.server.config.publisherConcurrency = 2;
    const next = service.repo.claimNext.bind(service.repo);
    const owners: string[] = [];
    vi.spyOn(service.repo, "claimNext").mockImplementation(async (owner, options, client) => {
      const claim = await next(owner, options, client);
      if (claim) {
        owners.push(owner);
        // Expire the first lease before looking for work for the second slot.
        if (owners.length === 1) await service.repo.update(claim.record.id, {
          leaseOwner: owner, leaseExpiresAt: new Date(0).toISOString(),
        }, client);
      }
      return claim;
    });
    paused.mockRestore();
    await service.drain();
    expect(owners).toHaveLength(1);
    expect(await service.receiptForRun(h.runId)).toMatchObject({ revision: 2 });
  });

  it("allows only the exact single advertised tuple in the executable trusted hook", () => {
    const guard = join(ROOT, "apps/control-plane/scripts/publisher-hooks/pre-push");
    const expected = `refs/aac/candidate ${"a".repeat(40)} refs/heads/feature/demo ${"b".repeat(40)}`;
    const check = (input: string) => spawnSync(guard, { input, env: { AAC_EXPECTED_PUSH: expected } }).status;
    expect(check(`${expected}\n`)).toBe(0);
    for (const line of ["", `${expected}\n${expected}`, expected.replace("feature/demo", "main"),
      expected.replace("a".repeat(40), "c".repeat(40)), expected.replace("b".repeat(40), "0".repeat(40))]) {
      expect(check(`${line}\n`)).toBe(1);
    }
  });

  it.each(["sibling", "manifest"] as const)("rejects a forged incremental %s", async (forgery) => {
    const h = await iterationHarness(forgery);
    await h.approve();
    await uploadBundle(h, h.snapshot);
    await h.server.publications.drain();
    expect(await h.server.publications.snapshotForRun(h.runId)).toMatchObject({
      state: "failed", receipt: null, failure: { code: forgery === "sibling" ? "base_ancestry_failed" : "candidate_changed" },
    });
    expect(git(h.bareRemote, ["rev-parse", `refs/heads/${h.prior.branch}`])).toBe(h.prior.headSha);
    expect(h.github.pullCreateRequests).toHaveLength(0);
  });

  it("denies the initiator at the dialog and at durable binding, using immutable user ID", async () => {
    const h = await iterationHarness();
    const bind = (id: string) => h.server.publications.validateOperatorDialogBinding(
      h.runId, projectionForFinish(), h.command, { id, type: "operator", role: "approver" },
    );
    expect(await bind("123")).toMatchObject({ ok: false });
    expect(await bind("456")).toEqual({ ok: true });
    await h.approve("123");
    expect(await h.server.publications.snapshotForRun(h.runId)).toMatchObject({ state: "failed", receipt: null });
  });

  it.each(["actor", "later decline", "candidate"])("rejects changed %s before consuming approval", async (change) => {
    const h = await iterationHarness();
    const approval = await h.approve();
    if (change === "later decline") {
      await h.server.orchestrationRepo.upsertApproval({
        runId: h.runId, kind: "finish", outcome: "declined", approved: false, selectedChoice: null,
        structuredApprovalId: "later", dialogRequestId: "later", recordedAt: new Date(Date.now() + 1000).toISOString(),
      });
    } else if (change === "actor") {
      await h.db.pool.query("UPDATE run_approval_records SET actor_id='123' WHERE id=$1", [approval.id]);
    } else {
      await h.db.pool.query("UPDATE run_approval_records SET candidate_hash=$2 WHERE id=$1", [approval.id, "b".repeat(64)]);
    }
    await expect(uploadBundle(h, h.snapshot)).rejects.toMatchObject({ code: "approval_mismatch" });
    expect((await h.server.publications.repo.approvalRecordById(approval.id))?.approvalConsumedAt).toBeNull();
    expect(h.github.pullCreateRequests).toHaveLength(0);
  });

  it("blocks a queued PR update as soon as cancellation is recorded, before publication cleanup", async () => {
    const h = await iterationHarness();
    const service = h.server.publications;
    await h.approve();
    const paused = vi.spyOn(service, "drain").mockResolvedValue(undefined);
    await uploadBundle(h, h.snapshot);
    await h.server.runs.markCancelRequested(h.runId);
    paused.mockRestore();
    await service.drain();

    expect(git(h.bareRemote, ["rev-parse", `refs/heads/${h.prior.branch}`])).toBe(h.prior.headSha);
    expect(await service.receiptForRun(h.runId)).toBeNull();
    expect(await service.receiptForRun(h.prior.runId)).toEqual(h.prior);
    expect(await service.repo.feedbackInitiator(h.runId)).toBeNull();
    await expect(service.policyForRun(h.runId)).rejects.toMatchObject({ code: "publication_disabled" });
    expect(h.github.pullCreateRequests).toHaveLength(0);
  });

  it.each(["crash", "transport"])("never repeats the approved write after %s", async (scenario) => {
    const h = await iterationHarness();
    const service = h.server.publications;
    const paused = vi.spyOn(service, "drain").mockResolvedValue(undefined);
    await h.approve();
    await uploadBundle(h, h.snapshot);
    const ref = `refs/heads/${h.prior.branch}`;
    if (scenario === "crash") {
      git(h.bareRemote, ["fetch", "-q", h.targetDir, `${h.prior.branch}:${ref}`]);
      git(h.bareRemote, ["update-ref", ref, h.prior.headSha]);
      const request = await service.repo.update(h.snapshot.requestId, {
        state: "publishing", publisherAttempts: h.server.config.publisherMaxAttempts,
        leaseOwner: "dead", leaseExpiresAt: new Date(0).toISOString(), failure: null,
      });
      expect(request?.approvalConsumedAt).toBeTruthy();
    }
    const publisher = service["publisher"]!;
    const gitCommand = publisher["runGit"].bind(publisher);
    let pushes = 0;
    publisher["runGit"] = async (ctx, args, options) => {
      if (args[0] !== "push") return gitCommand(ctx, args, options);
      pushes++;
      return { ok: false, stdout: "", stderr: "transport unavailable", code: 1, truncated: false };
    };
    paused.mockRestore();
    await service.reconcile();
    expect(pushes).toBe(scenario === "crash" ? 0 : 1);
    expect(await service.snapshotForRun(h.runId)).toMatchObject({
      state: "failed", failure: { code: "push_failed" }, receipt: null,
    });
    expect(git(h.bareRemote, ["rev-parse", ref])).toBe(h.prior.headSha);
  });

  it.each(["upload", "preflight", "pushed"])("finishes approved updates during normal stop at %s", async (stage) => {
    const h = await iterationHarness();
    const service = h.server.publications;
    const paused = vi.spyOn(service, "drain").mockResolvedValue(undefined);
    const stop = () => h.db.pool.query("UPDATE runs SET status='completed' WHERE id=$1", [h.runId]);
    await h.approve();
    if (stage === "upload") await stop();
    await uploadBundle(h, h.snapshot);
    if (stage === "preflight") await stop();
    const update = service.repo.update.bind(service.repo);
    vi.spyOn(service.repo, "update").mockImplementation(async (id, patch, db) => {
      const result = await update(id, patch, db);
      if (stage === "pushed" && patch.state === "pushed") await stop();
      return result;
    });
    paused.mockRestore();
    await service.drain();
    expect(await service.snapshotForRun(h.runId)).toMatchObject({ state: "verified", receipt: { revision: 2 } });
  });

  it.each(["awaiting_approval", "approved", "publishing"])("reconciles offline child at %s", async (stage) => {
    const h = await iterationHarness();
    const service = h.server.publications;
    const paused = vi.spyOn(service, "drain").mockResolvedValue(undefined);
    if (stage !== "awaiting_approval") await h.approve();
    if (stage === "publishing") {
      await uploadBundle(h, h.snapshot);
      await service.repo.update(h.snapshot.requestId, { state: "publishing" });
      git(h.bareRemote, ["fetch", "-q", h.targetDir, `${h.prior.branch}:refs/heads/${h.prior.branch}`]);
    }
    expect((await service.snapshotForRun(h.runId))?.state).toBe(stage);
    const connection = randomUUID();
    await h.server.runs.markRunnerConnected(h.runId, connection);
    await h.server.runs.markRunnerDisconnected(h.runId, connection);
    if (stage === "approved") {
      await h.db.pool.query("UPDATE runs SET runner_disconnected_at=now()-interval '5 minutes' WHERE id=$1", [h.runId]);
      await h.server.runnerManager.sweepStaleDisconnectedRuns();
      expect((await service.snapshotForRun(h.runId))?.state).toBe("cancelled");
    } else {
      // Simulate a restart after durable finalization but before the cleanup callback.
      await finalizeOfflineRun(h.db.pool, h.server.events, h.runId, 100_000, "offline");
    }
    expect((await h.server.runs.findById(h.runId))?.result?.reason).toBe("runner_unreachable");
    paused.mockRestore();
    await service.reconcile();
    expect(await service.snapshotForRun(h.runId)).toMatchObject({
      state: stage === "publishing" ? "failed" : "cancelled", receipt: null,
      failure: { code: "run_not_active" },
    });
    if (stage === "publishing") {
      expect((await service.snapshotForRun(h.runId))?.failure?.message).toContain("manual reconciliation");
    } else {
      const snapshots = await new FeedbackRepository(h.db.pool).snapshotsForRuns([
        { id: h.prior.runId, canIterate: true, ciRepairEnabled: false },
      ]);
      expect(snapshots.get(h.prior.runId)).toMatchObject({ canIterate: true, activeChild: null });
    }
  });

  it.each([
    { head: "approved", maxAttempts: 3 },
    { head: "approved", maxAttempts: 1 },
    { head: "rewound", maxAttempts: 3 },
  ])("reconciles a lost push acknowledgement without a second write: $head head, $maxAttempts attempt(s)", async ({ head, maxAttempts }) => {
    const h = await iterationHarness();
    h.server.config.publisherMaxAttempts = maxAttempts;
    const service = h.server.publications;
    const publisher = service["publisher"]!;
    const ref = `refs/heads/${h.prior.branch}`;
    const runGit = publisher["runGit"].bind(publisher);
    let pushes = 0;
    publisher["runGit"] = async (ctx, args, options) => {
      const result = await runGit(ctx, args, options);
      if (args[0] !== "push") return result;
      pushes += 1;
      if (pushes !== 1 || !result.ok) return result;
      // Receive-pack committed. Drop only the acknowledgement to the publisher.
      return { ...result, ok: false, code: null, stdout: "", stderr: "(timeout)" };
    };
    const claim = service.repo.claimNext.bind(service.repo);
    let recovering = false;
    vi.spyOn(service.repo, "claimNext").mockImplementation(async (owner, options, db) => {
      const next = await claim(owner, options, db);
      if (next?.record.state === "publishing" && next.record.failure?.retryable) {
        recovering = true;
        if (head === "rewound") git(h.bareRemote, ["update-ref", ref, h.prior.headSha]);
      }
      return next;
    });
    await h.approve();
    await uploadBundle(h, h.snapshot);
    await service.drain();
    expect(recovering).toBe(true);
    expect(pushes).toBe(1);
    expect((await service.repo.findById(h.snapshot.requestId))?.publisherAttempts).toBe(1);
    const result = await service.snapshotForRun(h.runId);
    if (head === "approved") {
      expect(result).toMatchObject({
        state: "verified",
        receipt: {
          revision: 2, previousReceiptId: h.prior.receiptId, prNumber: h.prior.prNumber, headSha: h.candidate.headSha,
        },
      });
      expect(h.pr.head.sha).toBe(h.candidate.headSha);
    } else {
      expect(result).toMatchObject({ state: "failed", receipt: null, failure: { code: "remote_head_advanced" } });
    }
    expect(git(h.bareRemote, ["rev-parse", ref])).toBe(head === "approved" ? h.candidate.headSha : h.prior.headSha);
    expect(h.github.pullCreateRequests).toHaveLength(0);
  });

  it.each([
    "deleted", "human", "concurrent exact", "fork", "closed", "closed after push", "unstarted",
    "publishing", "pushed", "pr_created", "lost receipt", "lost approval",
  ])(
    "guards the remote and recovers only an approved push: %s", async (scenario) => {
      const h = await iterationHarness();
      const approval = await h.approve();
      const service = h.server.publications;
      const paused = vi.spyOn(service, "drain").mockResolvedValue(undefined);
      await uploadBundle(h, h.snapshot);
      const ref = `refs/heads/${h.prior.branch}`;
      let expected: string | null = h.prior.headSha;
      if (["deleted", "human", "concurrent exact", "closed after push"].includes(scenario)) {
        // Move the branch after the last ls-remote, before receive-pack advertises refs,
        // or close the PR after pushing but before independent GET verification.
        const update = service.repo.update.bind(service.repo);
        vi.spyOn(service.repo, "update").mockImplementation(async (id, patch, db) => {
          const result = await update(id, patch, db);
          if (patch.state === "publishing") {
            if (scenario === "deleted") git(h.bareRemote, ["update-ref", "-d", ref]);
            if (scenario === "human") git(h.bareRemote, ["update-ref", ref, h.baseSha]);
            if (scenario === "concurrent exact") git(h.bareRemote, ["fetch", "-q", h.targetDir, `${h.prior.branch}:${ref}`]);
          }
          if (scenario === "closed after push" && patch.state === "pushed") h.pr.state = "closed";
          return result;
        });
        expected = scenario === "deleted" ? null : scenario === "human" ? h.baseSha : h.candidate.headSha;
      } else if (scenario === "fork") h.pr.head.repo.fork = true;
      else if (scenario === "closed") h.pr.state = "closed";
      else if (scenario === "lost receipt") await h.db.pool.query("DELETE FROM publication_receipts WHERE id=$1", [h.prior.receiptId]);
      else if (scenario === "lost approval") await h.db.pool.query("UPDATE run_approval_records SET approval_consumed_at=NULL WHERE id=$1", [approval.id]);
      else {
        expected = h.candidate.headSha;
        git(h.bareRemote, ["fetch", "-q", h.targetDir, `${h.prior.branch}:${ref}`]);
        if (scenario === "publishing" || scenario === "pushed" || scenario === "pr_created") {
          await service.repo.update(h.snapshot.requestId, { state: scenario });
        }
      }
      paused.mockRestore();
      await service.drain();
      const result = await service.snapshotForRun(h.runId);
      if (["publishing", "pushed", "pr_created"].includes(scenario)) {
        expect(result).toMatchObject({ state: "verified", receipt: { revision: 2, previousReceiptId: h.prior.receiptId } });
      } else {
        expect(result).toMatchObject({ state: "failed", receipt: null });
        if (["deleted", "human", "concurrent exact", "unstarted"].includes(scenario)) {
          expect(result?.failure?.code).toBe("remote_head_advanced");
        }
      }
      expect(git(h.bareRemote, ["for-each-ref", "--format=%(objectname)", ref])).toBe(expected ?? "");
      expect(h.github.pullCreateRequests).toHaveLength(0);
    },
  );
});
