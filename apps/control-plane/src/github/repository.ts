import type { Pool, PoolClient } from "pg";
import {
  MAX_CI_REPAIR_ROUNDS,
  PrFollowupTargetSchema,
  PrFeedbackSnapshotSchema,
  type PrFeedbackTrigger,
  type PrFeedbackSnapshot,
  type PrFollowupTarget,
  type VerifiedPublicationReceipt,
} from "@agent-actions-console/protocol";
import type { Queryable } from "../runs/repository.js";

export interface FollowupReservation {
  runId: string;
  receipt: VerifiedPublicationReceipt;
  trigger: PrFeedbackTrigger;
  sourceKey: string;
  actorId: string;
}

export class FeedbackReservationError extends Error {
  constructor(readonly code: "STALE_RECEIPT" | "PR_BUSY" | "CI_LIMIT" | "CI_HEAD_USED" | "INVALID_CHILD") {
    super(code);
  }
}

// Correlated with github_feedback_prs f. Admission and dashboard must agree
// about unfinished publication, checkpoints and resumed descendants.
const LIVE_FOR_PR = `WITH RECURSIVE revisions AS (
  SELECT id, run_id FROM publication_receipts WHERE repository_id = f.repository_id AND pr_number = f.pr_number
), lineage (id, trigger) AS (
  SELECT r.id, r.feedback_trigger FROM runs r JOIN revisions p ON r.id = p.run_id
  UNION
  SELECT r.id, r.feedback_trigger FROM runs r JOIN revisions p ON r.publication_receipt_id = p.id
  UNION
  SELECT r.id, r.feedback_trigger FROM runs r JOIN revisions p ON r.feedback_resume_receipt_id = p.id
  WHERE NOT EXISTS (SELECT 1 FROM runs source WHERE source.id = r.resume_from_run_id)
  UNION
  SELECT r.id, l.trigger FROM runs r JOIN lineage l ON r.resume_from_run_id = l.id
)
SELECT r.id, l.trigger FROM lineage l JOIN runs r ON r.id = l.id
WHERE r.ended_at IS NULL OR r.status NOT IN ('completed','failed','cancelled','checkpointed')
   OR EXISTS (SELECT 1 FROM checkpoints c WHERE c.source_run_id = r.id
              AND c.status = 'available' AND c.expires_at > now())
   OR EXISTS (SELECT 1 FROM publication_requests q WHERE q.run_id = r.id
              AND q.status NOT IN ('verified','failed','cancelled'))
ORDER BY r.created_at DESC LIMIT 1`;

export class FeedbackRepository {
  constructor(private readonly pool: Pool) {}

  /** Keep the run's receipt (or its pinned prerequisite) separate from current-head CI. */
  async snapshotsForRuns(
    runs: Array<{ id: string; canIterate: boolean; ciRepairEnabled: boolean }>,
    db: Queryable = this.pool,
  ): Promise<Map<string, PrFeedbackSnapshot>> {
    const snapshots = new Map<string, PrFeedbackSnapshot>();
    if (!runs.length) return snapshots;
    const access = new Map(runs.map((run) => [run.id, run]));
    const { rows } = await db.query<{
      id: string; parent_run_id: string | null; feedback_trigger: PrFeedbackTrigger | null;
      receipt_id: string; pr_number: string; pr_url: string; revision: number; head_sha: string;
      is_current: boolean; eligible: boolean; ci_status: PrFeedbackSnapshot["ciStatus"];
      checked_at: Date | null; ci_repair_rounds: number; live_id: string | null; live_trigger: PrFeedbackTrigger | null;
    }>(
      `SELECT r.id, r.parent_run_id, r.feedback_trigger, p.id AS receipt_id, p.pr_number, p.pr_url,
              p.revision, p.head_sha, p.id = f.latest_receipt_id AS is_current,
              CASE WHEN latest.id IS NOT NULL THEN f.ci_status ELSE 'unknown' END AS ci_status,
              CASE WHEN latest.id IS NOT NULL THEN f.checked_at END AS checked_at, f.ci_repair_rounds,
              live.id AS live_id, live.trigger AS live_trigger,
              (p.run_id = r.id AND live.id IS NULL AND (r.work_item_id IS NULL OR EXISTS (
                SELECT 1 FROM work_items w JOIN runs owner ON owner.id=w.run_id AND owner.work_item_id=w.id
                WHERE w.id=r.work_item_id AND owner.ended_at IS NOT NULL
                  AND w.repository_id=r.repository_id AND w.repository_owner=r.repository_owner AND w.repository_name=r.repository_name
                  AND (owner.id=r.id OR (owner.parent_run_id=r.id AND owner.publication_receipt_id=p.id))
                  AND NOT EXISTS (SELECT 1 FROM work_items newer WHERE newer.site_key=w.site_key
                    AND newer.issue_id=w.issue_id AND (newer.active OR (newer.created_at,newer.id)>(w.created_at,w.id))
                    AND newer.id<>w.id)
              ))) AS eligible
       FROM runs r
       LEFT JOIN LATERAL (SELECT id FROM publication_receipts WHERE run_id=r.id
                          ORDER BY revision DESC, verified_at DESC, id DESC LIMIT 1) own ON true
       JOIN publication_receipts p ON p.id=COALESCE(own.id, r.publication_receipt_id, r.feedback_resume_receipt_id)
         AND p.repository_id=r.repository_id AND p.repository_owner=r.repository_owner AND p.repository_name=r.repository_name
       JOIN github_feedback_prs f ON f.repository_id=p.repository_id AND f.pr_number=p.pr_number
       LEFT JOIN publication_receipts latest ON latest.id=f.latest_receipt_id
         AND latest.repository_id=f.repository_id AND latest.pr_number=f.pr_number
       LEFT JOIN LATERAL (${LIVE_FOR_PR}) live ON true
       WHERE r.id=ANY($1::uuid[])`, [[...access.keys()]],
    );
    for (const row of rows) {
      const permission = access.get(row.id)!;
      const snapshot = PrFeedbackSnapshotSchema.safeParse({
        receiptId: row.receipt_id, prNumber: Number(row.pr_number), prUrl: row.pr_url,
        revision: row.revision, headSha: row.head_sha, isCurrentRevision: row.is_current,
        ciStatus: row.ci_status, checkedAt: row.checked_at?.toISOString() ?? null,
        ciRepairEnabled: permission.ciRepairEnabled, ciRepairRounds: row.ci_repair_rounds,
        canIterate: permission.canIterate && row.is_current && row.eligible,
        parentRunId: row.parent_run_id, trigger: row.feedback_trigger,
        activeChild: row.live_id && row.live_trigger ? { runId: row.live_id, trigger: row.live_trigger } : null,
      });
      // A historical receipt with a short SHA cannot identify an iteration head.
      if (snapshot.success) snapshots.set(row.id, snapshot.data);
    }
    return snapshots;
  }

  async latestForEvent(repositoryId: number, prNumber: number | null, headSha: string | null) {
    const { rows } = await this.pool.query<{ id: string; publication_request_id: string }>(
      `SELECT p.id, p.publication_request_id FROM publication_receipts p
       JOIN github_feedback_prs f ON f.latest_receipt_id=p.id
       WHERE p.repository_id=$1 AND ($2::bigint IS NULL OR p.pr_number=$2)
         AND ($3::text IS NULL OR p.head_sha=$3) LIMIT 2`, [repositoryId, prNumber, headSha],
    );
    if (rows.length > 1) throw new FeedbackReservationError("STALE_RECEIPT");
    return rows[0];
  }

  /** Only an unfinished direct sibling for this exact revision may back a manual alias. */
  async activeChild(client: PoolClient, receipt: VerifiedPublicationReceipt): Promise<string | null> {
    const { rows } = await client.query<{ id: string }>(
      `SELECT r.id FROM runs r JOIN github_feedback_prs f ON f.latest_receipt_id=r.publication_receipt_id
       JOIN publication_receipts p ON p.id=f.latest_receipt_id AND p.run_id=r.parent_run_id
       WHERE r.repository_id=$1 AND f.repository_id=$1 AND f.pr_number=$2 AND r.parent_run_id=$3
         AND r.publication_receipt_id=$4 AND r.ended_at IS NULL AND r.cancel_requested_at IS NULL
         AND r.status NOT IN ('completed','failed','cancelled','checkpointed')
       LIMIT 1 FOR SHARE OF r, f, p`,
      [receipt.repository.id, receipt.prNumber, receipt.runId, receipt.receiptId],
    );
    return rows[0]?.id ?? null;
  }

  // One run may have published several PRs. Only the publication request is
  // one-to-one with the exact receipt selected for this status refresh.
  async nextRefreshRequestId(repositoryIds: number[]): Promise<string | null> {
    const { rows } = await this.pool.query<{ publication_request_id: string }>(
      `SELECT p.publication_request_id FROM github_feedback_prs f JOIN publication_receipts p ON p.id=f.latest_receipt_id
       WHERE f.repository_id=ANY($1::bigint[]) AND (checked_at IS NULL OR checked_at < now()-interval '5 minutes')
       ORDER BY checked_at NULLS FIRST, p.id LIMIT 1`, [repositoryIds],
    );
    return rows[0]?.publication_request_id ?? null;
  }

  async recordStatus(receipt: VerifiedPublicationReceipt, status: PrFeedbackSnapshot["ciStatus"]): Promise<void> {
    await this.pool.query(
      `UPDATE github_feedback_prs SET ci_status=$4, checked_at=now()
       WHERE repository_id=$1 AND pr_number=$2 AND latest_receipt_id=$3`,
      [receipt.repository.id, receipt.prNumber, receipt.receiptId, status],
    );
  }

  /** Null means an ordinary run, not a child whose immutable prerequisite expired. */
  async targetForRun(runId: string, queryable: Queryable = this.pool): Promise<PrFollowupTarget | null> {
    const { rows } = await queryable.query<{
      parent_run_id: string | null;
      publication_receipt_id: string | null;
      supervision_policy: string | null;
      pr_number: string | number | null;
      head_sha: string | null;
      branch: string | null;
      base_ref: string | null;
      base_sha: string | null;
    }>(
      `SELECT r.parent_run_id, r.publication_receipt_id, o.supervision_policy,
              p.pr_number, p.head_sha, p.branch, p.base_ref, p.base_sha
       FROM runs r
       LEFT JOIN run_orchestration o ON o.run_id = r.id
       LEFT JOIN publication_receipts p ON p.id = r.publication_receipt_id AND p.run_id = r.parent_run_id
         AND p.repository_id = r.repository_id AND p.repository_owner = r.repository_owner
         AND p.repository_name = r.repository_name
       WHERE r.id = $1`,
      [runId],
    );
    const row = rows[0];
    if (!row) throw new FeedbackReservationError("INVALID_CHILD");
    if (row.parent_run_id === null && row.supervision_policy !== "factory_pr_followup_v1") return null;
    const target = PrFollowupTargetSchema.safeParse({
      parentRunId: row.parent_run_id,
      publicationReceiptId: row.publication_receipt_id,
      prNumber: Number(row.pr_number),
      priorHeadSha: row.head_sha,
      branch: row.branch,
      baseRef: row.base_ref,
      baseSha: row.base_sha,
    });
    if (!target.success) throw new FeedbackReservationError("STALE_RECEIPT");
    return target.data;
  }

  async isFollowupResume(runId: string, queryable: Queryable = this.pool): Promise<boolean> {
    const result = await queryable.query<{ marked: boolean }>(
      "SELECT feedback_resume_receipt_id IS NOT NULL AS marked FROM runs WHERE id = $1",
      [runId],
    );
    const row = result.rows[0];
    if (!row) throw new FeedbackReservationError("INVALID_CHILD");
    return row.marked;
  }

  /** Resumes block competing work without inheriting the original child's update rights. */
  async liveForPr(
    repositoryId: number,
    prNumber: number,
    queryable: Queryable = this.pool,
  ): Promise<{ runId: string; trigger: PrFeedbackTrigger | null } | null> {
    const { rows } = await queryable.query<{ id: string; trigger: PrFeedbackTrigger | null }>(
      `SELECT live.* FROM github_feedback_prs f CROSS JOIN LATERAL (${LIVE_FOR_PR}) live
       WHERE f.repository_id = $1 AND f.pr_number = $2`,
      [repositoryId, prNumber],
    );
    const row = rows[0];
    return row ? { runId: row.id, trigger: row.trigger } : null;
  }

  /** Called after inserting the queued run, within the same dispatch transaction. */
  async reserve(client: PoolClient, input: FollowupReservation): Promise<void> {
    const { receipt, runId, trigger, sourceKey, actorId } = input;
    const { repository, prNumber } = receipt;
    const locked = await client.query<{ latest_receipt_id: string; ci_repair_heads: string[] }>(
      `SELECT latest_receipt_id, ci_repair_heads FROM github_feedback_prs
       WHERE repository_id = $1 AND pr_number = $2 FOR UPDATE`,
      [repository.id, prNumber],
    );
    const pr = locked.rows[0];
    if (!pr || pr.latest_receipt_id !== receipt.receiptId) throw new FeedbackReservationError("STALE_RECEIPT");
    const prior = await client.query(
      `SELECT p.id FROM publication_receipts p
       JOIN runs r ON r.id = p.run_id AND r.repository_id = p.repository_id
         AND r.repository_owner = p.repository_owner AND r.repository_name = p.repository_name
       WHERE p.id = $1 AND p.run_id = $2 AND p.repository_id = $3 AND p.repository_owner = $4
         AND p.repository_name = $5 AND p.pr_number = $6 AND p.pr_url = $7 AND p.head_sha = $8
         AND p.branch = $9 AND p.base_ref = $10 AND p.base_sha = $11 AND p.candidate_hash = $12
         AND p.publication_request_id = $13 AND p.idempotency_key = $14
       FOR SHARE OF p, r`,
      [
        receipt.receiptId, receipt.runId, repository.id, repository.owner, repository.name, prNumber,
        receipt.prUrl, receipt.headSha, receipt.branch, receipt.baseRef, receipt.baseSha,
        receipt.candidateHash, receipt.requestId, receipt.idempotencyKey,
      ],
    );
    if (!prior.rowCount) throw new FeedbackReservationError("STALE_RECEIPT");
    if (await this.liveForPr(repository.id, prNumber, client)) throw new FeedbackReservationError("PR_BUSY");
    if (trigger === "ci") {
      if (pr.ci_repair_heads.includes(receipt.headSha)) throw new FeedbackReservationError("CI_HEAD_USED");
      if (pr.ci_repair_heads.length >= MAX_CI_REPAIR_ROUNDS) throw new FeedbackReservationError("CI_LIMIT");
    }
    const linked = await client.query(
      `UPDATE runs SET parent_run_id = $2, publication_receipt_id = $3, feedback_trigger = $4,
         feedback_source_key = $5, feedback_actor_id = $6
       WHERE id = $1 AND status = 'queued' AND ended_at IS NULL AND parent_run_id IS NULL
         AND repository_id = $7 AND repository_owner = $8 AND repository_name = $9 AND ref = $10
         AND resume_from_run_id IS NULL AND resume_from_checkpoint_id IS NULL`,
      [
        runId, receipt.runId, receipt.receiptId, trigger, sourceKey, actorId,
        repository.id, repository.owner, repository.name, receipt.headSha,
      ],
    );
    if (!linked.rowCount) throw new FeedbackReservationError("INVALID_CHILD");
    await this.targetForRun(runId, client);
    if (trigger === "ci") {
      await client.query(
        `UPDATE github_feedback_prs SET ci_repair_heads = array_append(ci_repair_heads, $3)
         WHERE repository_id = $1 AND pr_number = $2`,
        [repository.id, prNumber, receipt.headSha],
      );
    }
  }
}
