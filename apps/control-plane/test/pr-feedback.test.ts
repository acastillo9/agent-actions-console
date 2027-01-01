import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { Pool } from "pg";
import type { PrFeedbackTrigger } from "@agent-actions-console/protocol";
import { withTransaction } from "../src/db/migrations.js";
import { createPool } from "../src/db/pool.js";
import { FeedbackRepository } from "../src/github/repository.js";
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
  async function prepare(runId: string, digit: string) {
    const headSha = digit.repeat(40);
    const hash = digit.repeat(64);
    const followup = await feedback.targetForRun(runId);
    const input = {
      runId, repository, ...base, headSha, candidateHash: hash, idempotencyKey: hash,
    };
    const request = await publications.create({
      ...input, state: "verified", publishable: true,
      candidate: {
        schemaVersion: 1, runId, repository, ...base, headSha, cleanTree: true, protectedPaths: [],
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
  await db.pool.query("DELETE FROM runs WHERE id = $1", [original.runId]);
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
  const resume = await runs.create({
    id: randomUUID(), repository, ref: base.baseRef, sha: base.baseSha,
    resumeFromRunId: child!.runId, resumeFromCheckpointId: checkpoint,
  });
  await db.pool.query("UPDATE checkpoints SET status = 'restored' WHERE id = $1", [checkpoint]);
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
