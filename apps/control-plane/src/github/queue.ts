import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { FeedbackEvent } from "./webhook.js";

export interface Delivery extends FeedbackEvent {
  leaseOwner: string;
  attempts: number;
  receiptId: string | null;
  runId: string | null;
  expired: boolean;
}

interface DeliveryRow {
  event_name: FeedbackEvent["event"];
  action: FeedbackEvent["action"];
  repository_id: string;
  pr_number: string | null;
  delivery_id: string;
  payload_hash: string;
  sender_id: string;
  subject_id: string;
  head_sha: string | null;
  source_key: string;
  attempts: number;
  receipt_id: string | null;
  run_id: string | null;
  expired: boolean;
}

export const MAX_ATTEMPTS = 5;

export class FeedbackQueue {
  constructor(private readonly pool: Pool) {}

  async enqueue(event: FeedbackEvent): Promise<boolean> {
    // Bind even before the first claim, so backlog cannot retarget a conversation comment.
    const result = await this.pool.query(
      `INSERT INTO github_feedback_deliveries (delivery_id, payload_hash, event_name, action,
          repository_id, pr_number, sender_id, subject_id, head_sha, source_key, receipt_id, state, result_code)
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
         CASE WHEN count(*)=1 THEN (array_agg(matches.id))[1] END,
         CASE WHEN count(*)>1 THEN 'ignored' ELSE 'pending' END,
         CASE WHEN count(*)>1 THEN 'ambiguous_head' END
       FROM (
         SELECT p.id FROM github_feedback_prs f JOIN publication_receipts p ON p.id=f.latest_receipt_id
         WHERE f.repository_id=$5 AND ($6::bigint IS NULL OR f.pr_number=$6)
           AND ($9::text IS NULL OR p.head_sha=$9) LIMIT 2
       ) matches ON CONFLICT DO NOTHING`,
      [event.deliveryId, event.payloadHash, event.event, event.action, event.repositoryId, event.prNumber,
        event.senderId, event.subjectId, event.headSha, event.sourceKey],
    );
    return result.rowCount === 1;
  }

  async claim(): Promise<Delivery | null> {
    const leaseOwner = randomUUID();
    const { rows } = await this.pool.query<DeliveryRow>(
      `UPDATE github_feedback_deliveries SET state='processing', lease_owner=$1,
         lease_expires_at=now()+interval '3 minutes', attempts=attempts+1, updated_at=now()
       WHERE delivery_id = (
         SELECT delivery_id FROM github_feedback_deliveries
         WHERE (state='pending' AND next_attempt_at<=now()) OR (state='processing' AND lease_expires_at<=now())
         ORDER BY next_attempt_at, delivery_id LIMIT 1 FOR UPDATE SKIP LOCKED
       ) RETURNING *, created_at < now()-interval '5 minutes' AS expired`, [leaseOwner],
    );
    const row = rows[0];
    return row ? {
      event: row.event_name, action: row.action, repositoryId: Number(row.repository_id),
      prNumber: row.pr_number === null ? null : Number(row.pr_number), deliveryId: row.delivery_id,
      payloadHash: row.payload_hash, senderId: Number(row.sender_id), subjectId: Number(row.subject_id),
      headSha: row.head_sha, sourceKey: row.source_key, receiptId: row.receipt_id, runId: row.run_id,
      leaseOwner, attempts: row.attempts, expired: row.expired,
    } : null;
  }

  async bind(delivery: Delivery, receiptId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE github_feedback_deliveries SET receipt_id=$3
       WHERE delivery_id=$1 AND lease_owner=$2 AND lease_expires_at>now()
         AND (receipt_id IS NULL OR receipt_id=$3)`, [delivery.deliveryId, delivery.leaseOwner, receiptId],
    );
    return result.rowCount === 1;
  }

  // Fence a stale reader and persist admission before the non-retryable Actions POST.
  static async admit(client: PoolClient, delivery: Delivery, receiptId: string, runId: string): Promise<boolean> {
    const result = await client.query(
      `UPDATE github_feedback_deliveries d SET run_id=$4, result_code='admitted', updated_at=now()
       WHERE delivery_id=$1 AND lease_owner=$2 AND lease_expires_at>clock_timestamp()
         AND receipt_id=$3 AND run_id IS NULL AND state='processing'
         AND repository_id=$5 AND source_key=$6 AND created_at>clock_timestamp()-interval '5 minutes'
         AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.publication_receipt_id=$3 AND r.ended_at>=d.created_at)
         AND (d.pr_number IS NOT NULL OR NOT EXISTS (
           SELECT 1 FROM github_feedback_prs f JOIN publication_receipts p ON p.id=f.latest_receipt_id
           WHERE f.repository_id=d.repository_id AND p.head_sha=d.head_sha AND p.id<>d.receipt_id
         ))`,
      [delivery.deliveryId, delivery.leaseOwner, receiptId, runId, delivery.repositoryId, delivery.sourceKey],
    );
    return result.rowCount === 1;
  }

  async finish(delivery: Delivery, state: "completed" | "ignored" | "failed" | "pending", code: string) {
    const { rows } = await this.pool.query<{ run_id: string | null }>(
      `UPDATE github_feedback_deliveries SET state=$3, result_code=$4, lease_owner=NULL,
         lease_expires_at=NULL, updated_at=now(), next_attempt_at=now()+$5*interval '1 second'
       WHERE delivery_id=$1 AND lease_owner=$2 RETURNING run_id`,
      [delivery.deliveryId, delivery.leaseOwner, state, code, 2 ** Math.min(MAX_ATTEMPTS, delivery.attempts)],
    );
    return rows[0];
  }
}
