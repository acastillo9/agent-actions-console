import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type {
  JiraSyncCategory,
  JiraSyncTarget,
} from "@agent-actions-console/protocol";
import type { AuditActor, AuditRepository } from "../audit.js";
import type { ControlPlaneConfig, JiraConfig } from "../config.js";
import { sha256Hex } from "../auth/crypto.js";
import type { MetricsRegistry } from "../metrics.js";
import { PublicationRepository } from "../publication/repository.js";
import { JiraApiError, jiraCommentText, type JiraAdfDocument, type JiraClient, type JiraIssue } from "./client.js";
import type { JiraRepository, WorkItemRecord } from "./repository.js";
import type {
  JiraOutboxOperationRecord,
  JiraOutboxRepository,
  JiraSyncDesiredSnapshot,
} from "./outbox.js";

interface JiraSyncServiceDeps {
  config: ControlPlaneConfig;
  jira: JiraConfig;
  pool: Pool;
  client: JiraClient;
  jiraRepository: JiraRepository;
  outbox: JiraOutboxRepository;
  publications?: PublicationRepository;
  audit: AuditRepository;
  metrics: MetricsRegistry;
  now?: () => number;
}

class JiraSyncPermanentError extends Error {
  constructor(
    readonly category: string,
    readonly code: string,
  ) {
    super(code);
    this.name = "JiraSyncPermanentError";
  }
}

interface ClassifiedError {
  category: string;
  code: string;
  retryable: boolean;
  retryAfterMs: number | null;
}

const CATEGORY_LABELS: Record<JiraSyncCategory, string> = {
  queued: "Agent Queued",
  in_progress: "In Progress",
  waiting_for_human: "Waiting for Human",
  checkpointed: "Agent Paused",
  cancelled: "Cancelled",
  failed: "Agent Failed",
  completed: "Completed",
  in_review: "In Review",
};

function classifyError(error: unknown): ClassifiedError {
  if (error instanceof JiraSyncPermanentError) {
    return {
      category: error.category.slice(0, 64),
      code: error.code.slice(0, 64),
      retryable: false,
      retryAfterMs: null,
    };
  }
  if (error instanceof JiraApiError) {
    let category: string;
    if (error.status === 0) category = error.retryable ? "network" : "invalid_response";
    else if (error.status === 401 || error.status === 403) category = "auth";
    else if (error.status === 404) category = "not_found";
    else if (error.status === 409) category = "conflict";
    else if (error.status === 422 || error.status === 400) category = "validation";
    else if (error.status === 429) category = "rate_limited";
    else if (error.status >= 500) category = "server_error";
    else category = "http_error";
    return {
      category,
      code: error.errorCode.slice(0, 64),
      retryable: error.retryable,
      retryAfterMs: error.retryAfterMs,
    };
  }
  return { category: "internal", code: "internal_error", retryable: true, retryAfterMs: null };
}

function issueSelfMatchesSite(issue: JiraIssue, siteUrl: string): boolean {
  if (typeof issue.self !== "string" || issue.self.length === 0) return true;
  try {
    const issueUrl = new URL(issue.self);
    const base = new URL(siteUrl);
    if (issueUrl.origin !== base.origin) return false;
    if (base.pathname === "/" || base.pathname === "") return true;
    return issueUrl.pathname.startsWith(base.pathname.replace(/\/$/, "/"));
  } catch {
    return false;
  }
}

function statusMatchesTarget(
  status: { id?: string; name?: string } | undefined,
  target: JiraSyncTarget,
): boolean {
  if (status === undefined) return false;
  if (target.statusId !== undefined) {
    if (typeof status.id === "string" && status.id.length > 0) {
      return status.id === target.statusId;
    }
  }
  return typeof status.name === "string" && status.name === target.statusName;
}

function transitionTargetMatches(
  to: { id?: string; name?: string } | undefined,
  target: JiraSyncTarget,
): boolean {
  if (to === undefined) return false;
  if (target.statusId !== undefined) {
    if (typeof to.id === "string" && to.id.length > 0) return to.id === target.statusId;
    return typeof to.name === "string" && to.name === target.statusName;
  }
  return typeof to.name === "string" && to.name === target.statusName;
}

function shouldCommentCategory(category: JiraSyncCategory): boolean {
  return category !== "in_progress";
}

function sanitizeInline(value: string, maxChars: number): string {
  return value.replace(/[\0\r\n\t]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxChars);
}

export function jiraSyncCommentMarker(
  operation: Pick<JiraOutboxOperationRecord, "dedupeKey" | "desiredState" | "desiredVersion" | "workItemId">,
): string {
  const digest = sha256Hex(`${operation.dedupeKey}:${operation.desiredState}`).slice(0, 16);
  return `aac-sync-${operation.workItemId.slice(0, 8)}-v${operation.desiredVersion}-${operation.desiredState}-${digest}`;
}

export function buildJiraSyncCommentBody(input: {
  operation: Pick<JiraOutboxOperationRecord, "dedupeKey" | "desiredState" | "desiredVersion" | "workItemId">;
  payload: JiraSyncDesiredSnapshot;
  publicUrl: string;
}): { marker: string; text: string } {
  const { operation, payload } = input;
  const marker = jiraSyncCommentMarker(operation);
  const lines: string[] = [];
  lines.push("Agent Actions Console Jira sync update");
  lines.push(`State: ${CATEGORY_LABELS[operation.desiredState]} (${payload.reasonCode})`);
  lines.push(
    `Site: ${sanitizeInline(payload.siteKey, 64)} · Project: ${sanitizeInline(payload.projectKey, 64)} · Issue: ${sanitizeInline(payload.issueKey, 100)}`,
  );
  if (payload.runId !== null) {
    lines.push(`Run: ${payload.runId}`);
    const consoleUrl = `${input.publicUrl.replace(/\/$/, "")}/runs/${encodeURIComponent(payload.runId)}`;
    if (/^https?:\/\/[^\s]+$/.test(consoleUrl) && consoleUrl.length <= 500) {
      lines.push(`Console: ${consoleUrl}`);
    }
  } else {
    const consoleUrl = `${input.publicUrl.replace(/\/$/, "")}/`;
    if (/^https?:\/\/[^\s]+$/.test(consoleUrl) && consoleUrl.length <= 500) {
      lines.push(`Console: ${consoleUrl}`);
    }
  }
  if (payload.branch !== null && payload.branch.length > 0) {
    lines.push(`Branch: ${sanitizeInline(payload.branch, 200)}`);
  }
  if (payload.commit !== null && payload.commit.length > 0) {
    lines.push(`Commit: ${sanitizeInline(payload.commit, 64)}`);
  }
  if (
    operation.desiredState === "in_review" &&
    payload.publication !== null &&
    payload.publication.prUrl.startsWith("https://") &&
    payload.publication.prUrl.length <= 1024
  ) {
    lines.push(`Pull request (GitHub-verified): ${payload.publication.prUrl}`);
  }
  if (payload.withdrawnAfterDispatch) {
    lines.push(
      "Note: issue left Ready after dispatch; the live run was not automatically cancelled.",
    );
  }
  lines.push(`Sync marker: ${marker}`);
  let text = lines.join("\n");
  if (text.length > 1_800) {
    const suffix = `\nSync marker: ${marker}`;
    text = `${text.slice(0, Math.max(0, 1_800 - suffix.length - 16))}…[truncated]${suffix}`;
  }
  return { marker, text };
}

function toAdf(text: string): JiraAdfDocument {
  const paragraphs = text.split("\n").slice(0, 16).map((line) => ({
    type: "paragraph" as const,
    content: [{ type: "text" as const, text: line.length > 0 ? line.slice(0, 1_000) : " " }],
  }));
  return { type: "doc", version: 1, content: paragraphs };
}

export class JiraSyncService {
  private readonly now: () => number;
  private readonly outbox: JiraOutboxRepository;
  private readonly publications: PublicationRepository;
  private readonly ownerId = `jira-sync-${randomUUID()}`;
  private timer: NodeJS.Timeout | null = null;
  private tickPromise: Promise<void> | null = null;
  private closing = false;

  constructor(private readonly deps: JiraSyncServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.outbox = deps.outbox;
    this.publications = deps.publications ?? new PublicationRepository(deps.pool);
  }

  start(): void {
    if (this.timer !== null || this.closing) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.deps.jira.syncIntervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.tickPromise !== null) {
      await this.tickPromise.catch(() => undefined);
    }
  }

  kick(): void {
    if (this.closing) return;
    setImmediate(() => {
      void this.tick();
    });
  }

  async tick(): Promise<void> {
    if (this.closing) return;
    if (this.tickPromise !== null) return this.tickPromise;
    this.tickPromise = this.doTick()
      .catch(() => undefined)
      .finally(() => {
        this.tickPromise = null;
      });
    return this.tickPromise;
  }

  private actor(siteKey: string): AuditActor {
    return { type: "jira", id: `jira-sync:${siteKey}`, login: `jira-sync:${siteKey}` };
  }

  private async doTick(): Promise<void> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const mode = this.deps.jira.syncMode;
    if (mode !== "disabled") {
      await this.outbox.recoverStaleLeases(nowIso).catch(() => 0);
      if (mode === "enabled") {
        await this.outbox.reactivateSimulated().catch(() => 0);
        if ((await this.outbox.deadLetterExhausted(this.deps.jira.syncMaxAttempts, nowIso).catch(() => 0)) > 0) {
          this.deps.metrics.inc("jira_sync_dead_letters_total");
        }
      }
      // A fenced Jira POST holds a client. Leave two slots for other work in
      // the shared pool and don't start leases for items waiting on a slot.
      const capacity = Math.max(1, this.deps.pool.options.max - 2);
      const claimed = await this.outbox
        .claimDue(
          this.ownerId,
          nowIso,
          this.deps.jira.syncLeaseMs,
          Math.min(this.deps.jira.syncConcurrency, capacity),
          this.deps.jira.syncMaxAttempts,
        )
        .catch(() => [] as JiraOutboxOperationRecord[]);
      await Promise.all(claimed.map((operation) => this.processOperation(operation)));
    }
    await this.refreshMetrics(nowIso).catch(() => undefined);
  }

  private async refreshMetrics(nowIso: string): Promise<void> {
    const stats = await this.outbox.stats(nowIso);
    this.deps.metrics.set("jira_sync_outbox_pending", stats.pending);
    this.deps.metrics.set("jira_sync_outbox_processing", stats.processing);
    this.deps.metrics.set("jira_sync_outbox_dead_letter", stats.deadLetter);
    this.deps.metrics.set("jira_sync_outbox_simulated", stats.simulated);
    this.deps.metrics.set("jira_sync_outbox_oldest_age_ms", stats.oldestPendingAgeMs);
  }

  private resolveTarget(projectKey: string, category: JiraSyncCategory): JiraSyncTarget | undefined {
    const mapping = this.deps.jira.projectMappings.find(
      (candidate) => candidate.projectKey === projectKey,
    );
    return mapping?.syncTargets?.[category] ?? this.deps.jira.syncTargets[category];
  }

  private backoffMs(attempt: number): number {
    const exponent = Math.max(0, Math.min(attempt - 1, 20));
    const base = Math.min(
      this.deps.jira.syncRetryMaxDelayMs,
      this.deps.jira.syncRetryBaseDelayMs * 2 ** exponent,
    );
    const jitter = 0.5 + Math.random() * 0.5;
    return Math.max(1, Math.round(base * jitter));
  }

  private async processOperation(operation: JiraOutboxOperationRecord): Promise<void> {
    this.deps.metrics.inc("jira_sync_attempts_total");
    try {
      const syncState = await this.outbox.findSyncState(operation.workItemId);
      if (
        syncState === null ||
        syncState.desiredVersion !== operation.desiredVersion ||
        syncState.desiredState !== operation.desiredState
      ) {
        await this.outbox.supersedeOperation(operation.id, this.ownerId);
        return;
      }
      if (this.deps.jira.syncMode === "dry_run") {
        await this.simulateDryRun(operation);
        return;
      }
      if (this.deps.jira.syncMode !== "enabled") {
        await this.outbox.supersedeOperation(operation.id, this.ownerId, "sync_disabled");
        return;
      }
      await this.applyOperation(operation);
    } catch (error) {
      await this.handleFailure(operation, error).catch(() => undefined);
    }
  }

  private async simulateDryRun(operation: JiraOutboxOperationRecord): Promise<void> {
    const target = this.resolveTarget(operation.projectKey, operation.desiredState);
    await this.outbox.simulateOperation(operation, this.ownerId, {
      dryRun: true,
      desiredState: operation.desiredState,
      targetStatusName: target?.statusName ?? null,
      commentPlanned:
        shouldCommentCategory(operation.desiredState) || operation.payload.withdrawnAfterDispatch,
      payloadHash: operation.payloadHash,
    });
    this.deps.metrics.inc("jira_sync_dry_run_total");
    await this.deps.audit.recordBestEffort({
      actor: this.actor(operation.siteKey),
      runId: operation.runId,
      action: "jira_sync_dry_run",
      target: operation.issueKey,
      result: "allowed",
      correlationId: operation.id,
      details: {
        siteKey: operation.siteKey,
        workItemId: operation.workItemId,
        runId: operation.runId,
        issueId: operation.issueId,
        issueKey: operation.issueKey,
        projectKey: operation.projectKey,
        desiredState: operation.desiredState,
        desiredVersion: operation.desiredVersion,
        targetStatusName: target?.statusName ?? null,
        dryRun: true,
      },
    });
  }

  private async verifyPublication(
    operation: JiraOutboxOperationRecord,
    workItem: WorkItemRecord,
    payload: JiraSyncDesiredSnapshot,
  ): Promise<void> {
    const pub = payload.publication;
    if (
      pub === null ||
      workItem.runId === null ||
      pub.runId !== workItem.runId ||
      operation.runId !== workItem.runId ||
      pub.repositoryId !== workItem.repositoryId ||
      payload.repositoryId !== workItem.repositoryId ||
      payload.repositoryOwner !== workItem.repositoryOwner ||
      payload.repositoryName !== workItem.repositoryName ||
      payload.issueId !== workItem.issueId ||
      payload.issueKey !== workItem.issueKey ||
      payload.siteKey !== workItem.siteKey
    ) {
      throw new JiraSyncPermanentError("verification", "verified_publication_correlation_failed");
    }
    const receipt = await this.publications.findReceiptByRunId(workItem.runId);
    if (
      receipt === null ||
      receipt.receiptId !== pub.receiptId ||
      receipt.runId !== workItem.runId ||
      receipt.repository.id !== workItem.repositoryId ||
      receipt.repository.owner.toLowerCase() !== workItem.repositoryOwner.toLowerCase() ||
      receipt.repository.name.toLowerCase() !== workItem.repositoryName.toLowerCase() ||
      receipt.prUrl !== pub.prUrl ||
      receipt.branch !== pub.branch ||
      receipt.headSha !== pub.headSha ||
      receipt.candidateHash !== pub.candidateHash ||
      receipt.prNumber !== pub.prNumber ||
      receipt.prState !== "open" ||
      receipt.verificationSource !== "github_api" ||
      !receipt.prUrl.startsWith("https://")
    ) {
      throw new JiraSyncPermanentError("verification", "verified_publication_missing");
    }
    if (workItem.publicationRef !== null) {
      const ref = workItem.publicationRef;
      if (
        ref.receiptId !== receipt.receiptId ||
        ref.prUrl !== receipt.prUrl ||
        ref.branch !== receipt.branch ||
        ref.headSha !== receipt.headSha ||
        ref.candidateHash !== receipt.candidateHash
      ) {
        throw new JiraSyncPermanentError("verification", "verified_publication_mismatch");
      }
    }
  }

  private async applyOperation(operation: JiraOutboxOperationRecord): Promise<void> {
    const workItem = await this.deps.jiraRepository.findWorkItemById(operation.workItemId);
    if (workItem === null) {
      throw new JiraSyncPermanentError("work_item_missing", "work_item_missing");
    }
    const payload = operation.payload;
    if (
      payload.workItemId !== workItem.id ||
      payload.issueId !== workItem.issueId ||
      payload.issueKey !== workItem.issueKey ||
      payload.projectKey !== workItem.projectKey ||
      payload.siteKey !== workItem.siteKey ||
      payload.repositoryId !== workItem.repositoryId
    ) {
      throw new JiraSyncPermanentError("invalid_payload", "payload_work_item_mismatch");
    }
    if (operation.desiredState === "in_review") {
      await this.verifyPublication(operation, workItem, payload);
    }
    const target = this.resolveTarget(workItem.projectKey, operation.desiredState);
    if (target === undefined) {
      throw new JiraSyncPermanentError("config", "sync_target_missing");
    }

    const issue = await this.deps.client.getIssue(workItem.issueId);
    if (
      typeof issue.id !== "string" ||
      issue.id.length === 0 ||
      issue.id !== workItem.issueId ||
      !issueSelfMatchesSite(issue, this.deps.jira.site.baseUrl)
    ) {
      throw new JiraSyncPermanentError("issue_identity", "issue_identity_mismatch");
    }
    const externalResult: Record<string, unknown> = {
      ...(operation.externalResult ?? {}),
    };
    if (operation.desiredState === "in_review" && payload.publication !== null) {
      externalResult.verifiedPublicationReceiptId = payload.publication.receiptId;
    }

    let performedTransition: { id: string; name: string } | null = null;
    const currentStatus = issue.fields?.status;
    if (!statusMatchesTarget(currentStatus, target)) {
      const transitions = await this.deps.client.getTransitions(workItem.issueId);
      let selected;
      if (target.transitionId !== undefined) {
        selected = transitions.find((candidate) => candidate.id === target.transitionId);
        if (selected === undefined || !transitionTargetMatches(selected.to, target)) {
          throw new JiraSyncPermanentError("transition", "transition_not_available");
        }
      } else {
        const candidates = transitions.filter((candidate) =>
          transitionTargetMatches(candidate.to, target),
        );
        if (candidates.length === 0) {
          throw new JiraSyncPermanentError("transition", "transition_not_available");
        }
        if (candidates.length > 1) {
          throw new JiraSyncPermanentError("transition", "transition_ambiguous");
        }
        selected = candidates[0];
      }
      if (selected === undefined) {
        throw new JiraSyncPermanentError("transition", "transition_not_available");
      }
      try {
        const transitionId = selected.id;
        const written = await this.outbox.withCurrentOperation(operation, this.ownerId, async () => {
          await this.deps.client.transitionIssue(workItem.issueId, transitionId);
          return true;
        });
        if (!written) return;
      } catch (error) {
        if (error instanceof JiraApiError && error.status === 409) {
          const refreshed = await this.deps.client.getIssue(workItem.issueId);
          if (!statusMatchesTarget(refreshed.fields?.status, target)) throw error;
          externalResult.transitionSatisfied = true;
          externalResult.targetStatusName = target.statusName;
          await this.outbox.recordExternalResult(operation.id, this.ownerId, externalResult);
          await this.deps.audit.recordBestEffort({
            actor: this.actor(operation.siteKey),
            runId: operation.runId,
            action: "jira_sync_transition",
            target: operation.issueKey,
            result: "success",
            correlationId: operation.id,
            details: {
              siteKey: operation.siteKey,
              workItemId: operation.workItemId,
              issueId: operation.issueId,
              issueKey: operation.issueKey,
              desiredState: operation.desiredState,
              desiredVersion: operation.desiredVersion,
              targetStatusName: target.statusName,
              alreadySatisfiedAfterConflict: true,
            },
          });
          this.deps.metrics.inc("jira_sync_transitions_total");
        } else {
          throw error;
        }
      }
      if (externalResult.transitionSatisfied !== true) {
        performedTransition = { id: selected.id, name: selected.name };
        externalResult.transitionId = selected.id;
        externalResult.transitionName = selected.name;
        externalResult.targetStatusName = target.statusName;
        externalResult.transitionedAt = new Date(this.now()).toISOString();
        await this.outbox.recordExternalResult(operation.id, this.ownerId, externalResult);
        await this.deps.audit.recordBestEffort({
          actor: this.actor(operation.siteKey),
          runId: operation.runId,
          action: "jira_sync_transition",
          target: operation.issueKey,
          result: "success",
          correlationId: operation.id,
          details: {
            siteKey: operation.siteKey,
            workItemId: operation.workItemId,
            issueId: operation.issueId,
            issueKey: operation.issueKey,
            desiredState: operation.desiredState,
            desiredVersion: operation.desiredVersion,
            transitionId: selected.id,
            transitionName: selected.name.slice(0, 100),
            targetStatusName: target.statusName,
          },
        });
        this.deps.metrics.inc("jira_sync_transitions_total");
      }
    } else {
      externalResult.transitionSatisfied = true;
      externalResult.targetStatusName = target.statusName;
    }

    const needsComment =
      shouldCommentCategory(operation.desiredState) || payload.withdrawnAfterDispatch;
    if (needsComment) {
      const { marker, text } = buildJiraSyncCommentBody({
        operation,
        payload,
        publicUrl: this.deps.config.publicUrl,
      });
      if (typeof externalResult.commentId !== "string" || externalResult.commentId.length === 0) {
        let commentId: string | null = null;
        const comments = await this.deps.client.listIssueComments(workItem.issueId, 100);
        for (const comment of comments) {
          if (jiraCommentText(comment.body).includes(marker)) {
            commentId = comment.id;
            break;
          }
        }
        let reused = commentId !== null;
        if (commentId === null) {
          const created = await this.outbox.withCurrentOperation(operation, this.ownerId, () =>
            this.deps.client.addIssueComment(workItem.issueId, toAdf(text)),
          );
          if (!created) return;
          commentId = created.id;
          reused = false;
        }
        externalResult.commentId = commentId;
        externalResult.commentMarker = marker;
        externalResult.commentReused = reused;
        await this.outbox.recordExternalResult(operation.id, this.ownerId, externalResult);
        await this.deps.audit.recordBestEffort({
          actor: this.actor(operation.siteKey),
          runId: operation.runId,
          action: "jira_sync_comment",
          target: operation.issueKey,
          result: "success",
          correlationId: operation.id,
          details: {
            siteKey: operation.siteKey,
            workItemId: operation.workItemId,
            issueId: operation.issueId,
            issueKey: operation.issueKey,
            desiredState: operation.desiredState,
            desiredVersion: operation.desiredVersion,
            commentId,
            reused,
            markerDigest: sha256Hex(marker).slice(0, 16),
          },
        });
        this.deps.metrics.inc("jira_sync_comments_total");
      }
    }

    const completed = await this.outbox.completeOperation(operation, this.ownerId, externalResult);
    if (!completed) return;
    const completedAtMs = this.now();
    const latency = Math.max(0, completedAtMs - Date.parse(operation.createdAt));
    this.deps.metrics.observeDuration("jira_sync_operation_latency_ms", latency);
    if (operation.desiredState === "in_review" && payload.publication !== null) {
      const verifiedMs = Date.parse(payload.publication.verifiedAt);
      if (Number.isFinite(verifiedMs)) {
        this.deps.metrics.observeDuration(
          "jira_verified_pr_to_jira_in_review_ms",
          Math.max(0, completedAtMs - verifiedMs),
        );
      }
    }
    this.deps.metrics.inc("jira_sync_completions_total");
    await this.deps.audit.recordBestEffort({
      actor: this.actor(operation.siteKey),
      runId: operation.runId,
      action: "jira_sync_completed",
      target: operation.issueKey,
      result: "success",
      correlationId: operation.id,
      details: {
        siteKey: operation.siteKey,
        workItemId: operation.workItemId,
        runId: operation.runId,
        issueId: operation.issueId,
        issueKey: operation.issueKey,
        projectKey: operation.projectKey,
        desiredState: operation.desiredState,
        desiredVersion: operation.desiredVersion,
        targetStatusName: target.statusName,
        transitionPerformed: performedTransition !== null,
        transitionId:
          typeof externalResult.transitionId === "string" ? externalResult.transitionId : null,
        commentId:
          typeof externalResult.commentId === "string" ? externalResult.commentId : null,
        latencyMs: latency,
      },
    });
  }

  private async handleFailure(
    operation: JiraOutboxOperationRecord,
    error: unknown,
  ): Promise<void> {
    const classified = classifyError(error);
    const maxAttempts = this.deps.jira.syncMaxAttempts;
    const exhausted = !classified.retryable || operation.attempts >= maxAttempts;
    const actor = this.actor(operation.siteKey);
    if (exhausted) {
      await this.outbox.deadLetterOperation(operation, this.ownerId, {
        errorCategory: classified.category,
        errorCode: classified.code,
      });
      this.deps.metrics.inc("jira_sync_failures_total");
      this.deps.metrics.inc("jira_sync_dead_letters_total");
      await this.deps.audit.recordBestEffort({
        actor,
        runId: operation.runId,
        action: "jira_sync_dead_letter",
        target: operation.issueKey,
        result: "failure",
        correlationId: operation.id,
        details: {
          siteKey: operation.siteKey,
          workItemId: operation.workItemId,
          runId: operation.runId,
          issueId: operation.issueId,
          issueKey: operation.issueKey,
          projectKey: operation.projectKey,
          desiredState: operation.desiredState,
          desiredVersion: operation.desiredVersion,
          attempts: operation.attempts,
          errorCategory: classified.category,
          errorCode: classified.code,
          retryable: classified.retryable,
          reason: classified.retryable ? "retry_exhausted" : "permanent",
        },
      });
      return;
    }
    let delayMs = this.backoffMs(operation.attempts);
    if (classified.retryAfterMs !== null) {
      // Retry-After is honored up to a hard one-hour bound even when it is
      // longer than the normal exponential backoff ceiling.
      delayMs = Math.min(3_600_000, Math.max(delayMs, classified.retryAfterMs));
    }
    const nextAttemptAt = new Date(this.now() + delayMs).toISOString();
    await this.outbox.retryOperation(operation, this.ownerId, {
      nextAttemptAt,
      errorCategory: classified.category,
      errorCode: classified.code,
      maxAttempts,
    });
    this.deps.metrics.inc("jira_sync_retries_total");
    this.deps.metrics.inc("jira_sync_failures_total");
    await this.deps.audit.recordBestEffort({
      actor,
      runId: operation.runId,
      action: "jira_sync_retry",
      target: operation.issueKey,
      result: "failure",
      correlationId: operation.id,
      details: {
        siteKey: operation.siteKey,
        workItemId: operation.workItemId,
        runId: operation.runId,
        issueId: operation.issueId,
        issueKey: operation.issueKey,
        desiredState: operation.desiredState,
        desiredVersion: operation.desiredVersion,
        attempts: operation.attempts,
        maxAttempts,
        errorCategory: classified.category,
        errorCode: classified.code,
        delayMs,
      },
    });
  }

  async retryLatestDeadLetter(
    workItemId: string,
    actor: AuditActor,
  ): Promise<JiraOutboxOperationRecord | null> {
    const retried = await this.outbox.retryLatestDeadLetter(
      workItemId,
      this.deps.jira.syncMaxAttempts,
    );
    if (retried === null) return null;
    await this.deps.audit.recordBestEffort({
      actor,
      runId: retried.runId,
      action: "jira_sync_manual_retry",
      target: retried.issueKey,
      result: "success",
      correlationId: retried.id,
      details: {
        siteKey: retried.siteKey,
        workItemId: retried.workItemId,
        runId: retried.runId,
        issueId: retried.issueId,
        issueKey: retried.issueKey,
        desiredState: retried.desiredState,
        desiredVersion: retried.desiredVersion,
      },
    });
    this.kick();
    return retried;
  }
}
