import type { Pool } from "pg";
import type { VerifiedPublicationReceipt } from "@agent-actions-console/protocol";
import type { AuditActor, AuditRepository } from "../audit.js";
import { GitHubApiError } from "../auth/github-api.js";
import type { GitHubFeedbackConfig } from "../config.js";
import { DispatchError, manualFeedbackKey, type DispatchService } from "../dispatch/service.js";
import { PublicationRepository } from "../publication/repository.js";
import type { FeedbackClient } from "./client.js";
import { FeedbackQueue, MAX_ATTEMPTS, type Delivery } from "./queue.js";
import { FeedbackRepository, FeedbackReservationError } from "./repository.js";
import type { FeedbackEvent } from "./webhook.js";

function transientRead(error: unknown): boolean {
  return error instanceof GitHubApiError && (error.status === 0 || error.status === 429 || error.status >= 500);
}

export class FeedbackService {
  private readonly queue: FeedbackQueue;
  private readonly repository: FeedbackRepository;
  private readonly publications: PublicationRepository;
  private timer?: NodeJS.Timeout;
  private running: Promise<void> | null = null;

  constructor(private readonly deps: {
    pool: Pool;
    config: GitHubFeedbackConfig;
    client: FeedbackClient;
    dispatch: DispatchService;
    audit: AuditRepository;
  }) {
    this.queue = new FeedbackQueue(deps.pool);
    this.repository = new FeedbackRepository(deps.pool);
    this.publications = new PublicationRepository(deps.pool);
  }

  start(): void {
    this.timer = setInterval(() => void this.tick().catch(() => undefined), 2_000);
    this.timer.unref();
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.running?.catch(() => undefined);
  }

  enqueue(event: FeedbackEvent): Promise<boolean> {
    return this.queue.enqueue(event);
  }

  async iterate(runId: string, actor: AuditActor, key: string): Promise<string> {
    if (!actor.id || !actor.login || (actor.type !== "operator" && actor.type !== "dev-token")) {
      throw new DispatchError(403, "FORBIDDEN", "Operator identity required");
    }
    const sourceKey = manualFeedbackKey(actor.id, key);
    const replay = await this.deps.dispatch.replayFollowup(runId, actor.id, sourceKey);
    if (replay) return replay;
    const receipt = await this.publications.findReceiptByRunId(runId);
    if (!receipt || (await this.repository.latestForEvent(receipt.repository.id, receipt.prNumber, null))?.id !== receipt.receiptId) {
      throw new DispatchError(409, "STALE_RECEIPT", "Current verified publication required");
    }
    try {
      const { objective, ciStatus } = await this.deps.client.inspect(receipt);
      await this.repository.recordStatus(receipt, ciStatus);
      if (!objective) throw new FeedbackReservationError("STALE_RECEIPT");
      const result = await this.deps.dispatch.dispatchFollowup({
        receipt, objective, sourceKey, actor: { id: actor.id, login: actor.login, type: actor.type },
      });
      return result.body.run.id;
    } catch (error) {
      if (error instanceof GitHubApiError) {
        throw new DispatchError(transientRead(error) ? 502 : 409, "FEEDBACK_UNAVAILABLE", "Unable to verify pull request");
      }
      if (error instanceof FeedbackReservationError) throw new DispatchError(409, error.code, "Iteration unavailable");
      throw error;
    }
  }

  tick(): Promise<void> {
    if (!this.running) {
      this.running = this.processNext().finally(() => { this.running = null; });
    }
    return this.running;
  }

  private async processNext(): Promise<void> {
    const delivery = await this.queue.claim();
    if (delivery) await this.process(delivery);
    // Refresh is never a dispatch source, even for opted-in failing CI.
    const requestId = await this.repository.nextRefreshRequestId(this.deps.config.repositories.map((repo) => repo.id));
    if (!requestId) return;
    const receipt = await this.publications.findReceiptByRequestId(requestId);
    if (!receipt) return;
    const status = await this.deps.client.currentStatus(receipt).catch(() => "unknown" as const);
    await this.repository.recordStatus(receipt, status);
  }

  private async process(delivery: Delivery): Promise<void> {
    const ci = delivery.action === "completed";
    const actor = {
      type: "github" as const, id: ci ? `github:ci:${delivery.repositoryId}` : String(delivery.senderId),
      login: ci ? "github-ci" : "github-reviewer",
    };
    const end = async (state: "completed" | "ignored" | "pending" | "failed", code: string) => {
      const outcome = state === "pending" && delivery.attempts >= MAX_ATTEMPTS ? "failed" : state;
      const updated = await this.queue.finish(delivery, outcome, code);
      if (updated) await this.deps.audit.recordFeedbackOutcome(actor, delivery, updated.run_id, outcome, code);
    };
    if (delivery.runId) {
      // A crash after admission must never cause another Actions POST. Only
      // the original dispatch (not a coalesced manual alias) proves success.
      const { rows } = await this.deps.pool.query<{ state: string }>(
        `SELECT d.state FROM dispatch_requests d JOIN runs r ON r.dispatch_request_id=d.id
         WHERE r.id=$1 AND d.run_id=r.id AND r.feedback_source_key=$2`, [delivery.runId, delivery.sourceKey],
      );
      if (rows[0]?.state === "dispatched") return end("completed", "dispatched");
      if (rows[0]?.state === "failed") return end("failed", "DISPATCH_FAILED");
      return end("failed", "dispatch_uncertain");
    }
    if (delivery.expired || delivery.attempts > MAX_ATTEMPTS) return end("failed", "expired");
    try {
      const receipt = await this.resolve(delivery);
      if (!receipt) return end("pending", "awaiting_publication");
      const live = await this.repository.liveForPr(receipt.repository.id, receipt.prNumber);
      if (live?.runId === receipt.runId) return end("pending", "awaiting_parent");
      const inspection = await this.deps.client.inspect(receipt, delivery);
      await this.repository.recordStatus(receipt, inspection.ciStatus);
      if (live) return end("ignored", "PR_BUSY");
      if (!inspection.objective || (ci && !inspection.shouldRepair)) return end("ignored", "status_only");
      await this.deps.dispatch.dispatchFollowup({
        receipt, delivery, actor, objective: inspection.objective, sourceKey: delivery.sourceKey,
      });
      return end("completed", "dispatched");
    } catch (error) {
      if (transientRead(error)) return end("pending", "transient_read");
      if (error instanceof GitHubApiError) return end("ignored", "unverified");
      if (error instanceof FeedbackReservationError) return end("ignored", error.code);
      if (error instanceof DispatchError) return end("failed", error.code);
      return end("failed", "internal_error");
    }
  }

  private async resolve(delivery: Delivery): Promise<VerifiedPublicationReceipt | null> {
    const latest = await this.repository.latestForEvent(delivery.repositoryId, delivery.prNumber, delivery.headSha);
    if (!latest && !delivery.receiptId) return null;
    if (!latest || !await this.queue.bind(delivery, latest.id)) throw new FeedbackReservationError("STALE_RECEIPT");
    const receipt = await this.publications.findReceiptByRequestId(latest.publication_request_id);
    if (!receipt || receipt.receiptId !== latest.id) throw new FeedbackReservationError("STALE_RECEIPT");
    return receipt;
  }
}
