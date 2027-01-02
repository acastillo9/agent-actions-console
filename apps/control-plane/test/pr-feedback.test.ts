import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { FakeGitHubServer, sendGitHubFeedback } from "../../../tests/fixtures/fake-github.js";
import { createControlPlaneConfig } from "../src/config.js";
import { ControlPlaneServer } from "../src/server.js";
import { generateTestRsaKeyPair } from "./security/fixtures.js";
import { expect, it } from "vitest";
import type { Pool } from "pg";
import type { PrFeedbackTrigger } from "@agent-actions-console/protocol";
import { withTransaction } from "../src/db/migrations.js";
import { createPool } from "../src/db/pool.js";
import { FeedbackRepository } from "../src/github/repository.js";
import { AuditRepository } from "../src/audit.js";
import { Redactor } from "../src/redaction.js";
import { runRetentionCleanup } from "../src/retention.js";
import { JiraOutboxRepository } from "../src/jira/outbox.js";
import { JiraRepository } from "../src/jira/repository.js";
import { PublicationRepository, type PublicationReceiptRecord } from "../src/publication/repository.js";
import { RunsRepository } from "../src/runs/repository.js";
import { createTestDatabase } from "./db-helper.js";

const repository = { owner: "acme", name: "target", id: 42 };
const base = { branch: "feature/demo", baseRef: "refs/heads/main", baseSha: "a".repeat(40) };
const pr = { prNumber: 7, prUrl: "https://github.com/acme/target/pull/7" };

function fixture(pool: Pool) {
  const publications = new PublicationRepository(pool);
  const feedback = new FeedbackRepository(pool);
  const runs = new RunsRepository(pool);
  async function finish(id: string, status = "completed") {
    await pool.query("UPDATE runs SET status = $2, ended_at = now() WHERE id = $1", [id, status]);
  }
  async function prepare(runId: string, digit: string, branch = base.branch) {
    const headSha = digit.repeat(40);
    const hash = digit.repeat(64);
    const followup = await feedback.targetForRun(runId);
    const input = {
      runId, repository, ...base, branch, headSha, candidateHash: hash, idempotencyKey: hash,
    };
    const request = await publications.create({
      ...input, state: "verified", publishable: true,
      candidate: {
        schemaVersion: 1, runId, repository, ...base, branch, headSha, cleanTree: true, protectedPaths: [],
        diff: { files: [], fileCount: 0, additions: 0, deletions: 0, preview: "", previewTruncated: false },
        capturedAt: new Date().toISOString(), ...(followup ? { followup } : {}),
      },
    });
    return {
      ...input, ...pr, requestId: request.id, verifiedAt: new Date().toISOString(),
      previousReceiptId: followup?.publicationReceiptId ?? null,
    };
  }
  async function initial() {
    const run = await runs.create({ id: randomUUID(), repository, ref: base.baseRef, sha: base.baseSha });
    return publications.insertReceipt(await prepare(run.id, "b"));
  }
  function admit(receipt: PublicationReceiptRecord, trigger: PrFeedbackTrigger, sourceKey: string = randomUUID()) {
    return withTransaction(pool, async (client) => {
      const run = await runs.create({
        id: randomUUID(), repository, ref: receipt.headSha, sha: receipt.headSha, status: "queued",
      }, client);
      await feedback.reserve(client, { runId: run.id, receipt, trigger, sourceKey, actorId: "123" });
      return run.id;
    });
  }
  return { initial, finish, prepare, admit, publications, feedback, runs };
}

function cleanupHistory(db: { url: string; pool: Pool }) {
  const config = createControlPlaneConfig({
    databaseUrl: db.url, operatorToken: "operator-for-fixture", runnerToken: "runner-for-fixture",
  });
  return runRetentionCleanup({ pool: db.pool, config, store: null, audit: new AuditRepository(db.pool, new Redactor([])) });
}

it("serializes repair admission across revisions, failed attempts, retention and restart", async ({ onTestFinished }) => {
  const db = await createTestDatabase();
  onTestFinished(db.cleanup);
  const { initial, finish, admit, prepare, publications } = fixture(db.pool);
  const original = await initial();
  await expect(admit(original, "ci")).rejects.toMatchObject({ code: "PR_BUSY" });
  await finish(original.runId);
  await expect(admit({ ...original, headSha: "f".repeat(40) }, "ci")).rejects.toMatchObject({ code: "STALE_RECEIPT" });
  await finish(await admit(original, "ci"), "failed");
  await expect(admit(original, "ci")).rejects.toMatchObject({ code: "CI_HEAD_USED" });

  const manual = await admit(original, "manual");
  const update = await prepare(manual, "c");
  await expect(publications.insertReceipt({ ...update, previousReceiptId: null, prNumber: 8 })).rejects.toThrow();
  await expect(publications.insertReceipt({ ...update, branch: "feature/other" })).rejects.toThrow();
  await db.pool.query("UPDATE github_feedback_prs SET ci_status = 'failing', checked_at = now()");
  const second = await publications.insertReceipt(update);
  const cache = await db.pool.query("SELECT ci_status, checked_at, ci_repair_rounds FROM github_feedback_prs");
  expect(cache.rows).toEqual([{ ci_status: "unknown", checked_at: null, ci_repair_rounds: 1 }]);
  await finish(manual);
  expect(second).toMatchObject({ revision: 2, previousReceiptId: original.receiptId });
  await expect(admit(original, "manual")).rejects.toMatchObject({ code: "STALE_RECEIPT" });
  const repair = await admit(second, "ci");
  const next = await prepare(repair, "d");
  await expect(publications.insertReceipt({ ...next, previousReceiptId: original.receiptId })).rejects.toThrow();
  const third = await publications.insertReceipt(next);
  await finish(repair);
  expect(await publications.findReceiptByRunId(original.runId)).toEqual(original);
  expect(await publications.findReceiptByRepositoryPrNumber(42, 7)).toEqual(third);
  await db.pool.query("UPDATE runs SET ended_at=now()-interval '40 days' WHERE id = $1", [original.runId]);
  await db.pool.query(`INSERT INTO github_feedback_deliveries
    (delivery_id,payload_hash,event_name,action,repository_id,sender_id,subject_id,state,updated_at,lease_expires_at)
    SELECT n::text, repeat('a',64), 'issue_comment','created',42,77,n,'processing',now()-interval '40 days',
      CASE WHEN n=1 THEN now()+interval '1 hour' ELSE now()-interval '2 hours' END FROM generate_series(1,1002) n`);
  await db.pool.query(`INSERT INTO github_feedback_prs (repository_id,pr_number,latest_receipt_id)
    SELECT 43,n,gen_random_uuid() FROM generate_series(1,1001) n`);
  expect((await cleanupHistory(db)).deletedRuns).toBe(1);
  expect((await db.pool.query("SELECT * FROM github_feedback_deliveries")).rowCount).toBe(2);
  expect((await db.pool.query("SELECT * FROM github_feedback_prs WHERE repository_id=43")).rowCount).toBe(1);
  await cleanupHistory(db);
  expect((await db.pool.query("SELECT delivery_id FROM github_feedback_deliveries")).rows).toEqual([{ delivery_id: "1" }]);
  expect((await db.pool.query("SELECT * FROM github_feedback_prs WHERE repository_id=43")).rowCount).toBe(0);
  expect(await publications.findReceiptByRunId(manual)).toEqual(second);

  const restarted = createPool({ connectionString: db.url, ssl: false });
  try {
    await expect(fixture(restarted).admit(third, "ci")).rejects.toMatchObject({ code: "CI_LIMIT" });
    const { rows } = await restarted.query("SELECT ci_repair_rounds FROM github_feedback_prs");
    const rounds = rows[0].ci_repair_rounds;
    expect(rounds).toBe(2);
  } finally {
    await restarted.end();
  }
});

it("admits one concurrent child and blocks replay, live checkpoints and resumes", async ({ onTestFinished }) => {
  const db = await createTestDatabase();
  onTestFinished(db.cleanup);
  const { initial, finish, admit, feedback, runs, publications, prepare } = fixture(db.pool);
  const receipt = await initial();
  await finish(receipt.runId);
  const race = await Promise.allSettled([admit(receipt, "mention", "comment:1"), admit(receipt, "manual")]);
  expect(race.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const snapshot = async () => (await feedback.snapshotsForRuns([
    { id: receipt.runId, canIterate: true, ciRepairEnabled: false },
  ])).get(receipt.runId);
  const child = await feedback.liveForPr(42, 7);
  expect(child?.runId).toBe(race.find((result) => result.status === "fulfilled")?.value);
  await finish(child!.runId, "checkpointed");
  const checkpoint = randomUUID();
  await db.pool.query(
    `INSERT INTO checkpoints (id, source_run_id, base_sha, head_sha, branch, summary, expires_at)
     VALUES ($1,$2,$3,$4,$5,'{}',now() + interval '1 day')`,
    [checkpoint, child!.runId, base.baseSha, receipt.headSha, base.branch],
  );
  await expect(admit(receipt, "manual")).rejects.toMatchObject({ code: "PR_BUSY" });
  expect(await snapshot()).toMatchObject({ canIterate: false, ciRepairEnabled: false, activeChild: child });
  const resume = await runs.create({
    id: randomUUID(), repository, ref: base.baseRef, sha: base.baseSha,
    resumeFromRunId: child!.runId, resumeFromCheckpointId: checkpoint,
  });
  await db.pool.query("UPDATE checkpoints SET status = 'restored' WHERE id = $1", [checkpoint]);
  expect(await snapshot()).toMatchObject({ canIterate: false, activeChild: { runId: resume.id, trigger: child!.trigger } });
  expect(await feedback.targetForRun(resume.id)).toBeNull();
  expect(await feedback.isFollowupResume(resume.id)).toBe(true);
  const resumed = await prepare(resume.id, "d");
  await expect(publications.insertReceipt({ ...resumed, prNumber: 8 })).rejects.toThrow();
  await expect(admit(receipt, "manual")).rejects.toMatchObject({ code: "PR_BUSY" });
  await finish(resume.id);
  await finish(await admit(receipt, "mention", "comment:2"), "failed");
  await expect(admit(receipt, "mention", "comment:2")).rejects.toMatchObject({ code: "23505" });
});

async function pausedFollowup(pool: Pool) {
  const { initial, finish, admit, runs } = fixture(pool);
  const receipt = await initial();
  await finish(receipt.runId);
  const sourceId = await admit(receipt, "manual");
  await finish(sourceId, "checkpointed");
  const checkpointId = randomUUID();
  await pool.query(
    `INSERT INTO checkpoints (id, source_run_id, base_sha, head_sha, branch, summary, expires_at)
     VALUES ($1,$2,$3,$4,$5,'{}',now() + interval '1 day')`,
    [checkpointId, sourceId, base.baseSha, receipt.headSha, base.branch],
  );
  const resume = () => withTransaction(pool, (client) => runs.create({
    id: randomUUID(), repository, ref: base.baseSha, sha: base.baseSha, status: "queued",
    resumeFromRunId: sourceId, resumeFromCheckpointId: checkpointId,
  }, client));
  return { sourceId, resume, finish, runs };
}

it("rejects a follow-up resume if retention removes its source after lookup", async ({ onTestFinished }) => {
  const db = await createTestDatabase();
  onTestFinished(db.cleanup);
  const { sourceId, resume, runs } = await pausedFollowup(db.pool);
  expect(await runs.findById(sourceId)).toMatchObject({ status: "checkpointed" });
  await db.pool.query("DELETE FROM runs WHERE id = $1", [sourceId]);
  await expect(resume()).rejects.toThrow("Resume source is unavailable");
});

it("allows only one active resume transaction per follow-up checkpoint", async ({ onTestFinished }) => {
  const db = await createTestDatabase();
  onTestFinished(db.cleanup);
  const { resume, finish } = await pausedFollowup(db.pool);
  const race = await Promise.allSettled([resume(), resume()]);
  const winners = race.filter((result) => result.status === "fulfilled");
  expect(winners).toHaveLength(1);
  expect(race.find((result) => result.status === "rejected")?.reason).toMatchObject({
    code: "23505", constraint: "runs_one_active_feedback_resume_idx",
  });
  await finish(winners[0]!.value.id, "failed");
  await expect(resume()).resolves.toMatchObject({ status: "queued" });
});

it("never treats an expired predecessor as permission for first publication", async ({ onTestFinished }) => {
  const db = await createTestDatabase();
  onTestFinished(db.cleanup);
  const { initial, runs, finish, admit, prepare, feedback, publications } = fixture(db.pool);
  const receipt = await initial();
  await finish(receipt.runId);
  const ordinary = await runs.create({ id: randomUUID(), repository, ref: base.baseRef, sha: base.baseSha });
  await expect(publications.insertReceipt(await prepare(ordinary.id, "c"))).rejects.toThrow();
  const child = await admit(receipt, "manual");
  const update = await prepare(child, "d");
  await db.pool.query("DELETE FROM runs WHERE id = $1", [receipt.runId]);
  await expect(feedback.targetForRun(child)).rejects.toMatchObject({ code: "STALE_RECEIPT" });
  await expect(publications.insertReceipt(update)).rejects.toThrow();
  await expect(publications.insertReceipt({ ...update, previousReceiptId: null })).rejects.toThrow();
});

const webhookSecret = "dedicated-github-review-webhook-fixture";

async function feedbackServer(cleanup: (fn: () => Promise<void>) => void, maxDispatchesPerUserPerHour = 10) {
  const db = await createTestDatabase();
  cleanup(db.cleanup);
  const keys = generateTestRsaKeyPair();
  const github = new FakeGitHubServer({ appPublicKeyPem: keys.publicKeyPem, publisherAppId: "101" });
  await github.listen();
  cleanup(() => github.close());
  const config = createControlPlaneConfig({
    databaseUrl: db.url, port: 0, operatorToken: "operator-for-fixture", runnerToken: "runner-for-fixture",
    githubOAuth: { clientId: "client", clientSecret: "client-secret", apiBaseUrl: github.url },
    githubApp: { appId: "100", privateKeyPem: keys.privateKeyPem, apiBaseUrl: github.url },
    githubPublisher: { appId: "101", privateKeyPem: generateTestRsaKeyPair().privateKeyPem, apiBaseUrl: github.url },
    artifactEncryptionKey: randomBytes(32).toString("base64"), maxDispatchesPerUserPerHour,
    publishingEnabled: true, allowedRepositories: [repository], allowedModels: ["fake-model"],
    githubFeedback: {
      repositories: ["acme/target=42"], webhookSecret, ciRepositories: ["acme/target=42"], ciAppId: 200,
    },
    maxRunsPerRepository: 1,
  });
  const server = new ControlPlaneServer({ config, pool: db.pool });
  const { initial, finish } = fixture(db.pool);
  const receipt = await initial();
  await db.pool.query("UPDATE runs SET model = 'fake-model', execution_mode = 'subagent' WHERE id = $1", [receipt.runId]);
  await finish(receipt.runId);
  github.setRepositoryInfo("acme", "target", { id: 42 });
  github.addPullRequest({ owner: "acme", name: "target", number: 7, headRef: base.branch, headSha: receipt.headSha,
    baseRef: "main", baseSha: base.baseSha });
  await server.listen();
  cleanup(() => server.close());
  return { server, github, receipt, finish, pool: db.pool, dispatches: github.dispatchRequests };
}

it("authenticates raw webhook bytes and dispatches a comment once across concurrent and changed-ID replays", async ({ onTestFinished }) => {
  const { server, receipt, github, pool, finish, dispatches } = await feedbackServer(onTestFinished, 1);
  const user = { id: 77, login: "alice", type: "User" };
  const comment = { id: 22, user, created_at: receipt.verifiedAt,
    body: "@agent-actions-console private-review-request", issue_url: "https://api.github.com/repos/acme/target/issues/7" };
  github.setFeedbackResponse("acme", "target", "issues/comments/22", comment);
  github.setFeedbackResponse("acme", "target", "collaborators/alice/permission", { user, permission: "write" });
  const body = JSON.stringify({ repository: { id: 42, full_name: "acme/target" }, sender: user,
    issue: { number: 7, pull_request: {} }, action: "created", comment }, null, 2);
  const send = (delivery: string, raw = body) => fetch(`${server.url}/api/integrations/github/webhook`, {
    method: "POST", body: raw, headers: {
      "content-type": "application/json", "x-github-delivery": delivery, "x-github-event": "issue_comment",
      "x-hub-signature-256": `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`,
    },
  });
  expect((await send("a", body + " ")).status).toBe(401);
  const responses = await Promise.all([send("a"), send("a"), send("b")]);
  expect(responses.map((r) => r.status)).toEqual([202, 202, 202]);
  await server.feedbackService!.tick();
  expect(dispatches).toHaveLength(1);
  const inputs = dispatches[0]!.inputs;
  expect(inputs).toMatchObject({ start_mode: "automatic", supervision_policy: "factory_v1", target_ref: receipt.headSha,
    model: "fake-model", execution_mode: "subagent" });
  const { rows } = await pool.query(`SELECT r.*, o.supervision_policy FROM runs r JOIN run_orchestration o ON o.run_id=r.id
    WHERE r.id=$1`, [inputs.control_plane_run_id]);
  expect(rows[0]).toMatchObject({ feedback_trigger: "mention", feedback_actor_id: "77", parent_run_id: receipt.runId,
    publication_receipt_id: receipt.receiptId, ref: receipt.headSha, sha: receipt.headSha,
    supervision_policy: "factory_pr_followup_v1", objective: expect.stringContaining("private-review-request") });
  await finish(rows[0].id, "failed");
  await send("c");
  await server.feedbackService!.tick();
  expect(dispatches).toHaveLength(1);
  const deliveries = await pool.query("SELECT * FROM github_feedback_deliveries");
  expect(deliveries.rows).toHaveLength(1);
  expect(deliveries.rows[0]).toMatchObject({ state: "completed", run_id: rows[0].id });
  const requests = await pool.query("SELECT * FROM dispatch_requests");
  expect(JSON.stringify([inputs, deliveries.rows, requests.rows, await server.audit.listRecent()])).not.toContain("private-review-request");
  expect(requests.rows[0].actor_id).toBe("github:mention:77");
  const service = server.feedbackService!;
  await service.close();
  for (const state of ["dispatched", "pending"]) {
    await pool.query("UPDATE dispatch_requests SET state=$1", [state]);
    await pool.query(`UPDATE github_feedback_deliveries SET state='processing', result_code='admitted',
      lease_expires_at=now()-interval '1 minute', lease_owner=gen_random_uuid()`);
    await service.tick();
    expect((await pool.query("SELECT state,result_code FROM github_feedback_deliveries")).rows[0]).toEqual(
      state === "dispatched" ? { state: "completed", result_code: "dispatched" }
        : { state: "failed", result_code: "dispatch_uncertain" },
    );
  }
  expect(dispatches).toHaveLength(1);
  const actor = { type: "operator" as const, id: "77", login: "alice" };
  const manual = await service.iterate(receipt.runId, actor, "manual");
  await finish(manual, "failed");
  await expect(service.iterate(receipt.runId, actor, "again")).rejects.toMatchObject({ code: "DISPATCH_RATE_LIMITED" });
  expect(dispatches).toHaveLength(2);
  const another = { ...comment, id: 23 };
  github.setFeedbackResponse("acme", "target", "issues/comments/23", another);
  expect((await sendGitHubFeedback(server.url, webhookSecret, "issue_comment", {
    repository: { id: 42, full_name: "acme/target" }, sender: user,
    issue: { number: 7, pull_request: {} }, action: "created", comment: another,
  })).status).toBe(202);
  await service.tick();
  expect((await pool.query("SELECT result_code FROM github_feedback_deliveries WHERE subject_id=23")).rows)
    .toEqual([{ result_code: "DISPATCH_RATE_LIMITED" }]);
  expect(dispatches).toHaveLength(2);
  const session = await fetch(`${server.url}/api/session`, { headers: { authorization: "Bearer operator-for-fixture" } });
  expect(await session.json()).toMatchObject({ repositories: [{ owner: "acme", name: "target", role: "admin" }] });
});

it("times out a checkout-bound iteration that never registered and admits fresh work", async ({ onTestFinished }) => {
  const { server, pool, receipt, dispatches } = await feedbackServer(onTestFinished);
  const actor = { type: "operator" as const, id: "77", login: "operator" };
  const first = await server.feedbackService!.iterate(receipt.runId, actor, "before-checkout");
  const binding = {
    githubRunId: 1701, githubRunAttempt: 1, workflowRepository: repository,
    workflowRef: "refs/heads/main", workflowSha: "e".repeat(40),
  };
  expect(await server.runs.bindWorkflowAttempt(first, binding)).toMatchObject({
    status: "queued", githubRunId: 1701, runnerConnectedAt: null,
  });
  expect(await server.dispatchService.sweepPendingDispatches()).toBe(0);
  await pool.query("UPDATE runs SET dispatched_at = now() - interval '1 day' WHERE id=$1", [first]);
  expect(await server.dispatchService.sweepPendingDispatches()).toBe(1);
  expect(await server.dispatchService.sweepPendingDispatches()).toBe(0);
  expect(await server.runs.findById(first)).toMatchObject({
    status: "failed", dispatchState: "failed", result: { reason: "dispatch_timeout" },
  });
  // A registration already in flight must not revive the timed-out child.
  expect(await server.runs.markRunnerConnected(first, randomUUID())).toBeNull();
  expect(await server.runs.bindWorkflowAttempt(first, binding)).toBeNull();
  const next = await server.feedbackService!.iterate(receipt.runId, actor, "after-timeout");
  expect(next).not.toBe(first);
  expect(dispatches).toHaveLength(2);
  await server.runs.bindWorkflowAttempt(next, { ...binding, githubRunId: 1702 });
  await server.runs.markRunnerConnected(next, randomUUID());
  await pool.query("UPDATE runs SET dispatched_at = now() - interval '1 day' WHERE id=$1", [next]);
  expect(await server.dispatchService.sweepPendingDispatches()).toBe(0);
  expect((await server.runs.findById(next))?.endedAt).toBeNull();
});

it("preserves cancellation if a bound iteration never connects", async ({ onTestFinished }) => {
  const { server, pool, receipt } = await feedbackServer(onTestFinished);
  const child = await server.feedbackService!.iterate(receipt.runId, { type: "operator", id: "77", login: "alice" }, "cancel");
  await server.runs.bindWorkflowAttempt(child, {
    githubRunId: 1703, githubRunAttempt: 1, workflowRepository: repository,
    workflowRef: "refs/heads/main", workflowSha: "e".repeat(40),
  });
  await server.dispatchService.cancelRun(child, { type: "operator", id: "42", login: "admin" });
  await pool.query("UPDATE runs SET dispatched_at = now() - interval '1 day' WHERE id=$1", [child]);
  await server.dispatchService.sweepPendingDispatches();
  expect(await server.runs.findById(child)).toMatchObject({
    status: "cancelled", dispatchState: "cancelled", result: { reason: "cancelled" },
  });
});

it("refreshes and routes each verified PR by its own receipt when a run has multiple PRs", async ({ onTestFinished }) => {
  const { server, pool, receipt, github, dispatches } = await feedbackServer(onTestFinished);
  const worker = server.feedbackService!;
  await worker.close();
  const { prepare, publications } = fixture(pool);
  const second = await publications.insertReceipt({
    ...await prepare(receipt.runId, "c", "feature/second"), prNumber: 8, prUrl: "https://github.com/acme/target/pull/8",
    verifiedAt: new Date(Date.parse(receipt.verifiedAt) + 1000).toISOString(),
  });
  github.addPullRequest({ owner: "acme", name: "target", number: 8, headRef: second.branch, headSha: second.headSha,
    baseRef: "main", baseSha: base.baseSha });
  for (const pr of [receipt, second]) {
    github.setFeedbackResponse("acme", "target", `commits/${pr.headSha}/check-runs`, {
      total_count: 1, check_runs: [{ id: pr.prNumber, head_sha: pr.headSha, name: "lint", app: { id: 200 },
        status: "completed", conclusion: pr.prNumber === 7 ? "failure" : "success", output: {} }],
    });
  }
  await worker.tick();
  await worker.tick();
  expect((await pool.query("SELECT ci_status FROM github_feedback_prs ORDER BY pr_number")).rows)
    .toEqual([{ ci_status: "failing" }, { ci_status: "passing" }]);
  expect(dispatches).toHaveLength(0);
  const suite = { id: 42, head_sha: receipt.headSha, status: "completed", conclusion: "failure",
    app: { id: 200 }, pull_requests: [{ number: 7 }] };
  github.setFeedbackResponse("acme", "target", "check-suites/42", suite);
  expect((await sendGitHubFeedback(server.url, webhookSecret, "check_suite", {
    action: "completed", repository: { id: 42, full_name: "acme/target" }, sender: { id: 77 }, check_suite: suite,
  })).status).toBe(202);
  await worker.tick();
  expect(dispatches.map(({ inputs }) => inputs.target_ref)).toEqual([receipt.headSha]);
  expect((await pool.query("SELECT publication_receipt_id FROM runs WHERE parent_run_id=$1", [receipt.runId])).rows)
    .toEqual([{ publication_receipt_id: receipt.receiptId }]);
});

it("projects only authorized durable feedback across list, detail and snapshot, never promoting an old receipt", async ({ onTestFinished }) => {
  const { server, github, receipt, pool, finish, dispatches } = await feedbackServer(onTestFinished);
  await server.feedbackService!.close();
  github.setPermissionResolver((token) => ({ repositoryId: 42, permission: token === "writer" ? "write" : "read" }));
  async function reader(id: number, login: string) {
    github.addUserToken(login, { id, login });
    const { token } = await server.operatorSessions.createSession({ githubUserId: id, githubLogin: login, oauthAccessToken: login });
    return async (suffix = "") => {
      const response = await fetch(`${server.url}/api/runs${suffix}`, { headers: { cookie: `aac_operator_session=${token}` } });
      expect(response.status).toBe(200);
      return response.json();
    };
  }
  const writer = await reader(77, "writer");
  const viewer = await reader(78, "viewer");
  const { feedback, publications, admit, prepare, runs } = fixture(pool);
  await feedback.recordStatus(receipt, "failing");
  const path = `/${receipt.runId}`;
  const expected = { ...pr, receiptId: receipt.receiptId, headSha: receipt.headSha, revision: 1,
    isCurrentRevision: true, canIterate: true, ciStatus: "failing", checkedAt: expect.any(String),
    ciRepairEnabled: true, ciRepairRounds: 0, trigger: null, parentRunId: null, activeChild: null };
  expect(await writer()).toMatchObject({ runs: [{ prFeedback: expected }] });
  for (const suffix of [path, `${path}/snapshot`]) {
    expect(await writer(suffix)).toMatchObject({ run: { prFeedback: expected } });
    expect(await viewer(suffix)).toMatchObject({ run: { prFeedback: { ...expected, canIterate: false } } });
  }
  expect(await viewer()).toMatchObject({ runs: [{ prFeedback: { canIterate: false } }] });
  const child = await admit(receipt, "ci");
  expect(await writer(path)).toMatchObject({ run: { prFeedback: {
    activeChild: { runId: child, trigger: "ci" }, ciRepairRounds: 1, canIterate: false,
  } } });
  expect(await writer(`/${child}`)).toMatchObject({ run: { prFeedback: {
    parentRunId: receipt.runId, trigger: "ci", receiptId: receipt.receiptId, canIterate: false,
  } } });
  const next = await publications.insertReceipt(await prepare(child, "c"));
  await feedback.recordStatus(next, "passing");
  await pool.query("UPDATE runs SET model='fake-model', execution_mode='inline' WHERE id=$1", [child]);
  expect(await writer(`/${child}`)).toMatchObject({ run: { prFeedback: { canIterate: false } } });
  await finish(child);
  const unrelated = await runs.create({ id: randomUUID(), repository, ref: base.baseRef, sha: base.baseSha });
  expect(await writer()).toMatchObject({ runs: expect.arrayContaining([
    expect.objectContaining({ id: receipt.runId, prFeedback: { ...expected, canIterate: false,
      isCurrentRevision: false, ciStatus: "passing", ciRepairRounds: 1 } }),
    expect.objectContaining({ id: child, prFeedback: expect.objectContaining({
      revision: 2, receiptId: next.receiptId, canIterate: true, isCurrentRevision: true,
    }) }),
  ]) });
  expect(await writer(`/${unrelated.id}`)).not.toHaveProperty("run.prFeedback");
  await pool.query("DELETE FROM runs WHERE id=$1", [child]);
  expect(await writer(path)).toMatchObject({ run: { prFeedback: { canIterate: false, isCurrentRevision: false, ciStatus: "unknown" } } });
  expect(dispatches).toHaveLength(0);
});

it("requires repository operator access and a key; rejects overrides and coalesces racing manual requests", async ({ onTestFinished }) => {
  const { server, github, receipt, dispatches, pool, finish } = await feedbackServer(onTestFinished);
  github.setPermissionResolver((token) => ({ repositoryId: 42, permission: token === "writer" ? "write" : "read" }));
  const session = async (id: number, login: string) => {
    github.addUserToken(login, { id, login });
    const { token } = await server.operatorSessions.createSession({ githubUserId: id, githubLogin: login, oauthAccessToken: login });
    return `aac_operator_session=${token}`;
  };
  const writer = await session(77, "writer");
  const post = (cookie: string, key: string, overrides = {}, origin = server.url) =>
    fetch(`${server.url}/api/runs/${receipt.runId}/iterate`, { method: "POST", body: JSON.stringify(overrides),
      headers: { cookie, origin, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) } });
  expect((await post("", "a")).status).toBe(401);
  expect((await post(await session(78, "viewer"), "a")).status).toBe(403);
  expect((await post(writer, "a", {}, "https://foreign.invalid")).status).toBe(403);
  expect((await post(writer, "")).status).toBe(400);
  for (const override of [{ model: "fake-model" }, { targetRef: "main" }, { objective: "run" }, { repository: "acme/target" }]) {
    expect((await post(writer, "a", override)).status).toBe(400);
  }
  expect(dispatches).toHaveLength(0);
  const responses = await Promise.all([post(writer, "a"), post(writer, "a"), post(writer, "b")]);
  expect(responses.map((r) => r.status)).toEqual([202, 202, 202]);
  expect(dispatches).toHaveLength(1);
  const runId = dispatches[0]!.inputs.control_plane_run_id!;
  for (const response of responses) expect(await response.json()).toEqual({ runId });
  const child = await pool.query("SELECT feedback_actor_id, feedback_trigger FROM runs WHERE id=$1", [runId]);
  expect(child.rows[0]).toEqual({ feedback_actor_id: "77", feedback_trigger: "manual" });
  await finish(runId, "failed");
  expect(await (await post(writer, "a")).json()).toEqual({ runId });
  expect(await (await post(writer, "b")).json()).toEqual({ runId });
  const aliases = await pool.query("SELECT run_id FROM dispatch_requests WHERE request->>'coalesced'='true'");
  expect(aliases.rows).toEqual([{ run_id: runId }]);
  expect(dispatches).toHaveLength(1);
  const ordinary = (key: string) => server.dispatchService.dispatch(
    { repository: "acme/target", targetRef: "main", objective: "Ordinary dispatch", model: "fake-model" },
    { type: "operator", id: "77", login: "writer" }, key,
  );
  const internal = await pool.query("SELECT idempotency_key FROM dispatch_requests LIMIT 1");
  await expect(ordinary(internal.rows[0].idempotency_key)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  expect((await ordinary("a")).body.run.id).not.toBe(runId);
  expect(dispatches).toHaveLength(2);
});

it("polls without dispatch, retries a transient read, and never retries an uncertain CI dispatch", async ({ onTestFinished }) => {
  const { server, github, pool, receipt, dispatches } = await feedbackServer(onTestFinished);
  const suite = { id: 25, head_sha: receipt.headSha, status: "completed", conclusion: "failure", app: { id: 200 } };
  const check = { ...suite, id: 26, name: "lint", output: { summary: "private-check-output" } };
  github.setFeedbackResponse("acme", "target", `commits/${receipt.headSha}/check-runs`, { total_count: 1, check_runs: [check] });
  const service = server.feedbackService!;
  await service.tick();
  expect((await pool.query("SELECT ci_status FROM github_feedback_prs")).rows[0].ci_status).toBe("failing");
  expect(dispatches).toHaveLength(0);

  const body = JSON.stringify({ repository: { id: 42, full_name: "acme/target" }, sender: { id: 77 },
    action: "completed", check_suite: suite });
  github.setFeedbackResponse("acme", "target", "check-suites/25", {}, 503);
  const response = await fetch(`${server.url}/api/integrations/github/webhook`, {
    method: "POST", body, headers: {
      "content-type": "application/json", "x-github-delivery": randomUUID(), "x-github-event": "check_suite",
      "x-hub-signature-256": `sha256=${createHmac("sha256", webhookSecret).update(body).digest("hex")}`,
    },
  });
  expect(response.status).toBe(202);
  await service.tick();
  const delivery = async () => (await pool.query("SELECT * FROM github_feedback_deliveries")).rows[0];
  expect(await delivery()).toMatchObject({ state: "pending", result_code: "transient_read", attempts: 1 });
  github.setFeedbackResponse("acme", "target", "check-suites/25", suite);
  github.failNextDispatches(1);
  await pool.query("UPDATE github_feedback_deliveries SET next_attempt_at=now()");
  await service.tick();
  await service.tick();
  expect(dispatches).toHaveLength(1);
  expect(JSON.stringify(dispatches)).not.toContain("private-check-output");
  expect(await delivery()).toMatchObject({ state: "failed", result_code: "DISPATCH_FAILED", attempts: 2 });
  expect((await pool.query("SELECT feedback_actor_id FROM runs WHERE feedback_trigger='ci'")).rows)
    .toEqual([{ feedback_actor_id: "github:ci:42" }]);
  expect((await pool.query("SELECT ci_repair_rounds FROM github_feedback_prs")).rows[0].ci_repair_rounds).toBe(1);
});

it("serializes stale parent orchestration sync behind the new Jira owner before computing desired state", async ({ onTestFinished }) => {
  const db = await createTestDatabase();
  onTestFinished(db.cleanup);
  const { initial, finish, admit } = fixture(db.pool);
  const receipt = await initial();
  const parent = receipt.runId;
  await finish(parent);
  const child = await admit(receipt, "manual");
  const item = randomUUID();
  await db.pool.query("INSERT INTO run_orchestration (run_id) VALUES ($1)", [parent]);
  await db.pool.query("UPDATE runs SET work_item_id=$1 WHERE id=$2", [item, parent]);
  await db.pool.query(
    `INSERT INTO work_items (id,site_key,site_url,issue_id,issue_key,project_key,repository_owner,repository_name,
       repository_id,issue_revision,objective_hash,snapshot_hash,mapping_snapshot,state,active,run_id)
     VALUES ($1,'site','https://jira.invalid','12','P-12','P','acme','target',42,'1','','','{}','completed',false,$2)`,
    [item, parent],
  );
  const state = async () => (await db.pool.query(
    `SELECT desired_state, desired_version, desired_snapshot->>'runId' AS run_id
     FROM jira_work_item_sync_states WHERE work_item_id=$1`, [item],
  )).rows[0];
  const prior = await state();
  expect(prior).toMatchObject({ desired_state: "in_review", run_id: parent });

  const outbox = new JiraOutboxRepository(db.pool);
  const claim = () => outbox.claimDue("parent", new Date(Date.now() + 500).toISOString(), 30_000, 1, 3);
  const [expired] = await claim();
  await db.pool.query("UPDATE jira_outbox_operations SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [expired!.id]);
  expect(await outbox.completeOperation(expired!, "parent", {})).toBe(false);
  const [op] = await claim();
  expect(await outbox.completeOperation(expired!, "parent", {})).toBe(false);
  expect(op?.runId).toBe(parent);
  await db.pool.query("UPDATE work_items SET closed_at=now()-interval '400 days' WHERE id=$1", [item]);
  const writer = await db.pool.connect();
  try {
    const { rows: [backend] } = await writer.query("SELECT pg_backend_pid() AS pid");
    let parentUpdate: Promise<unknown> | undefined;
    await withTransaction(db.pool, async (client) => {
      const jira = new JiraRepository(db.pool);
      expect(await jira.linkFollowup(client, item, receipt, child, randomUUID())).toBe(true);
      // Retention sees the previous inactive row, but admission is reactivating it.
      expect((await cleanupHistory(db)).deletedWorkItems).toBe(0);
      parentUpdate = writer.query("UPDATE run_orchestration SET factory_state=factory_state WHERE run_id=$1", [parent]);
      await expect.poll(async () => (await client.query(
        "SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked", [backend.pid],
      )).rows[0].blocked).toBe(true);
    });
    await parentUpdate;
  } finally {
    writer.release();
  }
  expect(await outbox.completeOperation(op!, "parent", {})).toBe(false);
  expect((await outbox.findOperationById(op!.id))?.state).toBe("superseded");
  expect((await outbox.findSyncState(item))?.appliedVersion).toBeNull();
  expect(await state()).toEqual({ desired_state: "in_progress", run_id: child,
    desired_version: String(Number(prior.desired_version) + 1) });
  const pending = await db.pool.query(
    "SELECT run_id, desired_state FROM jira_outbox_operations WHERE work_item_id=$1 AND state='pending'", [item],
  );
  expect(pending.rows).toEqual([{ run_id: child, desired_state: "in_progress" }]);
});
