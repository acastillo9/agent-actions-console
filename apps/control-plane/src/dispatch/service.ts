import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Pool } from "pg";
import {
  CHECKPOINT_LIMITS,
  START_MODES,
  SUPERVISION_POLICIES,
  ThinkingLevelSchema,
  type ControlRunStatus,
  type DispatchSupervisionPolicy,
  type VerifiedPublicationReceipt,
  type StartMode,
  type SupervisionPolicy,
  type ThinkingLevel,
} from "@agent-actions-console/protocol";
import type { ControlPlaneConfig } from "../config.js";
import type { AuditActor, AuditRepository } from "../audit.js";
import type { CheckpointsRepository } from "../checkpoints/repository.js";
import { withTransaction } from "../db/migrations.js";
import { stableJson, type EventsRepository } from "../events/repository.js";
import type { MetricsRegistry } from "../metrics.js";
import { finalizePendingRun } from "../runs/finalize.js";
import type { RunRecord, RunsRepository } from "../runs/repository.js";
import type { GitHubClient } from "../auth/github-api.js";
import { GitHubApiError } from "../auth/github-api.js";
import { sha256Hex } from "../auth/crypto.js";
import { checkoutNonceForRun } from "../auth/dispatch-binding.js";
import { findAllowedRepository } from "../auth/policy.js";
import { toRunDetail, type RunDetail } from "../runs/repository.js";
import type { OrchestrationRepository } from "../orchestration/repository.js";
import type { OrchestrationService } from "../orchestration/service.js";
import type { PublicationService } from "../publication/service.js";
import { FeedbackQueue, type Delivery } from "../github/queue.js";
import { FeedbackRepository, FeedbackReservationError } from "../github/repository.js";
import type { JiraRepository } from "../jira/repository.js";
import type { DispatchRepository } from "./repository.js";

export class DispatchError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DispatchError";
  }
}

const TARGET_REF_PATTERN = /^[A-Za-z0-9._/-]{1,200}$/;

const DispatchInputSchema = z
  .object({
    repository: z
      .string()
      .min(3)
      .max(201)
      .regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/, "repository must be owner/name"),
    targetRef: z.string().max(200).optional(),
    objective: z.string().max(16_000).optional(),
    model: z.string().max(128).optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
    executionMode: z.enum(["inline", "subagent"]).optional(),
    startMode: z.enum(START_MODES).optional(),
    supervisionPolicy: z.enum(SUPERVISION_POLICIES).optional(),
    inactivityTimeoutMs: z.number().int().min(60_000).max(21_600_000).optional(),
    resumeFromRunId: z.string().uuid().optional(),
    pendingAnswer: z
      .string()
      .max(CHECKPOINT_LIMITS.maxPendingAnswerChars)
      .optional(),
  })
  .strict();

export type DispatchInput = z.infer<typeof DispatchInputSchema>;

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function manualFeedbackKey(actorId: string, key: string): string {
  if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new DispatchError(400, "INVALID_REQUEST", "Idempotency-Key header is required");
  }
  return `manual:${actorId}:${sha256Hex(key)}`;
}

// Slash is outside the public key alphabet.
function followupKey(sourceKey: string): string {
  return `feedback/${sha256Hex(sourceKey)}`;
}

export interface FollowupDispatchInput {
  receipt: VerifiedPublicationReceipt;
  objective: string;
  actor: { id: string; login: string; type: "operator" | "dev-token" | "github" };
  sourceKey: string;
  delivery?: Delivery;
}

function validateTargetRef(ref: string): string {
  if (
    !TARGET_REF_PATTERN.test(ref) ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.includes("\0")
  ) {
    throw new DispatchError(400, "INVALID_REQUEST", "targetRef is invalid");
  }
  return ref;
}

function validateObjective(objective: string): string {
  if (objective.trim().length === 0 || objective.length > 16_000 || objective.includes("\0")) {
    throw new DispatchError(400, "INVALID_REQUEST", "objective must be a non-empty bounded string");
  }
  return objective;
}

function validateAnswer(answer: string | undefined): string | null {
  if (answer === undefined) return null;
  if (answer.includes("\0") || answer.length > CHECKPOINT_LIMITS.maxPendingAnswerChars) {
    throw new DispatchError(400, "INVALID_REQUEST", "pendingAnswer is invalid or too long");
  }
  if (answer.trim().length === 0) return null;
  return answer;
}

function actorFromAudit(actor: AuditActor): AuditActor {
  return actor;
}

export interface DispatchResult {
  statusCode: number;
  body: {
    run: RunDetail;
    dispatch: { id: string; state: string; idempotentReplay: boolean };
  };
}

export interface SystemDispatchInput {
  workItemId: string;
  leaseOwner: string;
  actor: { id: string; login: string };
  repository: string;
  targetRef: string;
  objective: string;
  model: string;
  thinkingLevel?: ThinkingLevel | null;
  executionMode: "inline" | "subagent";
}

export interface SystemDispatchResult {
  runId: string;
  dispatchId: string;
  idempotentReplay: boolean;
  alreadyDispatched: boolean;
}

type DispatchActorType = "operator" | "dev-token" | "jira";

function isRetryableGitHubStatus(status: number): boolean {
  return status === 0 || status === 429 || status >= 500;
}

export class DispatchService {
  constructor(
    private readonly deps: {
      config: ControlPlaneConfig;
      pool: Pool;
      runs: RunsRepository;
      events: EventsRepository;
      dispatch: DispatchRepository;
      checkpoints: CheckpointsRepository;
      audit: AuditRepository;
      metrics: MetricsRegistry;
      github: GitHubClient;
      orchestration: OrchestrationRepository;
      orchestrationService?: OrchestrationService;
      publications?: PublicationService;
      jira?: JiraRepository;
      onCancelRequested?: (runId: string) => void;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private async detailWithOrchestration(run: RunRecord): Promise<RunDetail> {
    const orchestration = await this.deps.orchestration.snapshot(run.id).catch(() => null);
    return {
      ...toRunDetail(run),
      ...(orchestration !== null ? { orchestration } : {}),
    };
  }

  parseAndValidate(
    body: unknown,
    actor: { id: string; login: string },
  ):
    | { ok: true; input: DispatchInput }
    | { ok: false; error: DispatchError } {
    const parsed = DispatchInputSchema.safeParse(body);
    if (!parsed.success) {
      return {
        ok: false,
        error: new DispatchError(400, "INVALID_REQUEST", "Dispatch request failed validation"),
      };
    }
    const input = parsed.data;
    const [owner, name] = input.repository.split("/");
    if (owner === undefined || name === undefined) {
      return { ok: false, error: new DispatchError(400, "INVALID_REQUEST", "repository is invalid") };
    }
    const allowed = findAllowedRepository(this.deps.config, owner, name);
    if (allowed === null) {
      return {
        ok: false,
        error: new DispatchError(403, "REPOSITORY_NOT_ALLOWED", "Repository is not allowlisted"),
      };
    }
    if (input.pendingAnswer !== undefined && input.resumeFromRunId === undefined) {
      return {
        ok: false,
        error: new DispatchError(400, "INVALID_REQUEST", "pendingAnswer requires resumeFromRunId"),
      };
    }
    void actor;
    return { ok: true, input };
  }

  private async loadRunOrThrow(runId: string | null): Promise<RunRecord | null> {
    if (runId === null) return null;
    return this.deps.runs.findById(runId);
  }

  async dispatch(
    rawBody: unknown,
    actor: { id: string; login: string; type: DispatchActorType },
    idempotencyKey: string | undefined,
  ): Promise<DispatchResult> {
    return this.dispatchPending(rawBody, actor, idempotencyKey);
  }

  async replayFollowup(parentRunId: string, actorId: string, sourceKey: string): Promise<string | null> {
    const prior = await this.deps.dispatch.findByKey(actorId, followupKey(sourceKey));
    if (!prior) return null;
    if (prior.request.parentRunId !== parentRunId || !prior.runId) {
      throw new DispatchError(409, "IDEMPOTENCY_CONFLICT", "Idempotency-Key was reused for a different request");
    }
    if (prior.state === "failed") throw new DispatchError(502, "DISPATCH_FAILED", "Dispatch previously failed");
    return prior.runId;
  }

  async dispatchFollowup(input: FollowupDispatchInput): Promise<DispatchResult> {
    const { receipt, actor } = input;
    const { owner, name, id } = receipt.repository;
    if (!this.deps.config.githubFeedback?.repositories.some((r) => r.id === id && r.owner === owner && r.name === name)) {
      throw new DispatchError(403, "REPOSITORY_NOT_ALLOWED", "Feedback is not enabled for this repository");
    }
    const parent = await this.deps.runs.findById(receipt.runId);
    if (!parent || !parent.model || !parent.executionMode) throw new FeedbackReservationError("STALE_RECEIPT");
    validateObjective(input.objective);
    const key = followupKey(input.delivery ? `${id}:${input.sourceKey}` : input.sourceKey);
    return this.dispatchPending({
      repository: `${owner}/${name}`, targetRef: receipt.headSha, model: parent.model,
      thinkingLevel: parent.thinkingLevel ?? undefined, executionMode: parent.executionMode,
      startMode: "automatic", supervisionPolicy: "factory_v1", objective: "Address verified pull request feedback",
    }, actor, key, { ...input, workItemId: parent.workItemId });
  }

  private async dispatchPending(
    rawBody: unknown,
    actor: { id: string; login: string; type: DispatchActorType | "github" },
    idempotencyKey: string | undefined,
    followup?: FollowupDispatchInput & { workItemId: string | null },
  ): Promise<DispatchResult> {
    const validated = this.parseAndValidate(rawBody, actor);
    if (!validated.ok) {
      await this.deps.audit.recordBestEffort({
        actor: actorFromAudit({ type: actor.type, id: actor.id, login: actor.login }),
        action: "run_dispatch",
        target: "dispatch",
        result: "denied",
        details: { code: validated.error.code },
      });
      throw validated.error;
    }
    if (!idempotencyKey || (!followup && !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey))) {
      throw new DispatchError(400, "INVALID_REQUEST", "Idempotency-Key header is required");
    }
    const input = validated.input;
    const [ownerRaw, nameRaw] = input.repository.split("/");
    const allowed = findAllowedRepository(this.deps.config, ownerRaw ?? "", nameRaw ?? "");
    if (allowed === null) {
      throw new DispatchError(403, "REPOSITORY_NOT_ALLOWED", "Repository is not allowlisted");
    }
    const owner = allowed.owner;
    const name = allowed.name;
    const workflowRef = this.deps.config.githubOidc?.allowedWorkflowRefs[0] ?? this.deps.config.allowedWorkflowRefs[0];
    if (workflowRef === undefined) {
      throw new DispatchError(503, "DISPATCH_NOT_CONFIGURED", "No allowed workflow ref is configured");
    }
    if (this.deps.config.githubApp === undefined) {
      throw new DispatchError(503, "DISPATCH_NOT_CONFIGURED", "GitHub App is not configured");
    }
    const workflowRepository = this.deps.config.githubWorkflowRepository;
    if (workflowRepository === undefined) {
      throw new DispatchError(
        503,
        "DISPATCH_NOT_CONFIGURED",
        "Trusted workflow repository is not configured",
      );
    }

    // Resolve resume source/metadata before idempotency hashing so identical
    // requests hash identically and invalid resume sources never create runs.
    let targetRef: string;
    let objective: string;
    let model: string;
    let thinkingLevel: ThinkingLevel | null = null;
    let executionMode: "inline" | "subagent";
    const startMode: StartMode = input.startMode ?? "manual";
    let supervisionPolicy: DispatchSupervisionPolicy = input.supervisionPolicy ?? "legacy";
    let publicationBaseRef: string | null = null;
    let resumeFromRunId: string | null = null;
    let checkpointId: string | null = null;
    let pendingAnswer: string | null = null;
    if (input.resumeFromRunId !== undefined) {
      resumeFromRunId = input.resumeFromRunId;
      const sourceRun = await this.deps.runs.findById(resumeFromRunId);
      if (!sourceRun) {
        throw new DispatchError(404, "RUN_NOT_FOUND", "Resume source run was not found");
      }
      if (
        sourceRun.repositoryOwner.toLowerCase() !== owner.toLowerCase() ||
        sourceRun.repositoryName.toLowerCase() !== name.toLowerCase() ||
        (allowed.id !== undefined && sourceRun.repositoryId !== allowed.id)
      ) {
        throw new DispatchError(403, "REPOSITORY_NOT_ALLOWED", "Resume source repository is not authorized");
      }
      if (sourceRun.status !== "checkpointed" || sourceRun.endedAt === null || !sourceRun.orchestration) {
        throw new DispatchError(409, "CHECKPOINT_UNAVAILABLE", "Resume requires a finalized checkpoint and its source policy");
      }
      // A restored iteration has no update authority. The internal follow-up
      // policy is only assigned at admission of a new receipt-linked child.
      supervisionPolicy = sourceRun.orchestration.supervisionPolicy === "legacy" ? "legacy" : "factory_v1";
      if (input.supervisionPolicy !== undefined && input.supervisionPolicy !== supervisionPolicy) {
        throw new DispatchError(400, "INVALID_REQUEST", "Resume supervisionPolicy must match the checkpoint source");
      }
      const checkpoint = await this.deps.checkpoints.findLatestBySourceRun(resumeFromRunId);
      if (!checkpoint) {
        throw new DispatchError(409, "CHECKPOINT_UNAVAILABLE", "Resume source has no checkpoint");
      }
      if (
        checkpoint.summary.sourceRunId !== sourceRun.id ||
        checkpoint.summary.checkpointId !== checkpoint.id ||
        checkpoint.summary.baseSha !== sourceRun.sha ||
        checkpoint.summary.repository === null ||
        checkpoint.summary.repository.owner.toLowerCase() !== owner.toLowerCase() ||
        checkpoint.summary.repository.name.toLowerCase() !== name.toLowerCase() ||
        checkpoint.summary.repository.id !== sourceRun.repositoryId
      ) {
        throw new DispatchError(409, "CHECKPOINT_UNAVAILABLE", "Checkpoint identity does not match its source run");
      }
      if (supervisionPolicy === "factory_v1") {
        publicationBaseRef = await this.deps.runs.publicationBaseRef(sourceRun);
      }
      targetRef = input.targetRef ?? checkpoint.summary.baseSha;
      if (targetRef !== checkpoint.summary.baseSha) {
        throw new DispatchError(
          400,
          "INVALID_REQUEST",
          "Resume targetRef must match the checkpoint base SHA",
        );
      }
      validateTargetRef(targetRef);
      // A feedback objective is host-only, including when a checkpoint is resumed.
      const source = await this.deps.pool.query<{ feedback: boolean }>(
        "SELECT publication_receipt_id IS NOT NULL AS feedback FROM runs WHERE id=$1", [sourceRun.id],
      );
      objective = validateObjective(input.objective ??
        (source.rows[0]?.feedback === false ? sourceRun.objective : null) ?? "Resume checkpointed run");
      model = input.model ?? checkpoint.summary.model ?? sourceRun.model ?? "";
      thinkingLevel =
        input.thinkingLevel ?? checkpoint.summary.thinkingLevel ?? sourceRun.thinkingLevel ?? null;
      executionMode =
        input.executionMode ??
        (checkpoint.summary.executionMode === "subagent" ? "subagent" : "inline");
      checkpointId = checkpoint.id;
      pendingAnswer = validateAnswer(input.pendingAnswer);
    } else {
      if (input.targetRef === undefined) {
        throw new DispatchError(400, "INVALID_REQUEST", "targetRef is required");
      }
      targetRef = validateTargetRef(input.targetRef);
      if (input.objective === undefined) {
        throw new DispatchError(400, "INVALID_REQUEST", "objective is required");
      }
      objective = validateObjective(input.objective);
      model = input.model ?? (this.deps.config.allowedModels[0] ?? "");
      thinkingLevel = input.thinkingLevel ?? null;
      executionMode = input.executionMode ?? "inline";
      if (input.pendingAnswer !== undefined) {
        throw new DispatchError(400, "INVALID_REQUEST", "pendingAnswer requires resumeFromRunId");
      }
    }
    if (!this.deps.config.allowedModels.includes(model)) {
      throw new DispatchError(400, "MODEL_NOT_ALLOWED", "Model is not allowlisted");
    }
    if (executionMode !== "inline" && executionMode !== "subagent") {
      throw new DispatchError(400, "INVALID_REQUEST", "executionMode is invalid");
    }

    const requestSummary = {
      repository: `${owner}/${name}`,
      workflowRepository: `${workflowRepository.owner}/${workflowRepository.name}`,
      workflowRepositoryId: workflowRepository.id,
      targetRef,
      objective,
      model,
      thinkingLevel,
      executionMode,
      inactivityTimeoutMs: input.inactivityTimeoutMs ?? null,
      startMode,
      supervisionPolicy,
      resumeFromRunId,
      checkpointId,
      ...(publicationBaseRef !== null ? { publicationBaseRef } : {}),
      hasPendingAnswer: pendingAnswer !== null,
      ...(followup ? { parentRunId: followup.receipt.runId, receiptId: followup.receipt.receiptId } : {}),
    };
    const requestHash = sha256Hex(
      stableJson({ ...requestSummary, pendingAnswerHash: pendingAnswer === null ? null : sha256Hex(pendingAnswer) }),
    );

    // Only a server-verified mention gets a separate quota. Approval checks,
    // run ownership and audit still use the immutable human id.
    const quotaActor = followup?.delivery && followup.delivery.action !== "completed"
      ? `github:mention:${followup.delivery.senderId}` : actor.id;
    const existingBefore = await this.deps.dispatch.findByKey(quotaActor, idempotencyKey);
    if (existingBefore) {
      if (existingBefore.requestHash !== requestHash) {
        await this.deps.audit.recordBestEffort({
          actor: { type: actor.type, id: actor.id, login: actor.login },
          action: "run_dispatch",
          target: `${owner}/${name}`,
          result: "denied",
          details: { reason: "idempotency_conflict" },
        });
        throw new DispatchError(409, "IDEMPOTENCY_CONFLICT", "Idempotency-Key was reused for a different request");
      }
      if (existingBefore.state === "failed") {
        throw new DispatchError(
          502,
          "DISPATCH_FAILED",
          existingBefore.error ?? "Dispatch previously failed",
          { runId: existingBefore.runId, idempotentReplay: true },
        );
      }
      const run = await this.loadRunOrThrow(existingBefore.runId);
      if (run) {
        return {
          statusCode: 202,
          body: {
            run: await this.detailWithOrchestration(run),
            dispatch: {
              id: existingBefore.id,
              state: existingBefore.state,
              idempotentReplay: true,
            },
          },
        };
      }
    }

    // Validate immutable repository identity and reject forks before creating a
    // pending record or dispatching anything.
    let repositoryId = allowed.id;
    const requestOptions = { feedback: followup !== undefined };
    try {
      const info = await this.deps.github.getRepositoryInfo(owner, name, requestOptions);
      if (
        info.owner.toLowerCase() !== owner.toLowerCase() ||
        info.name.toLowerCase() !== name.toLowerCase() ||
        info.fullName.toLowerCase() !== `${owner}/${name}`.toLowerCase()
      ) {
        throw new DispatchError(400, "REPOSITORY_NOT_ALLOWED", "GitHub repository identity mismatch");
      }
      if (info.fork) {
        throw new DispatchError(400, "REPOSITORY_FORK_NOT_ALLOWED", "Fork repositories are not allowed");
      }
      if (repositoryId !== undefined && info.id !== repositoryId) {
        throw new DispatchError(400, "REPOSITORY_NOT_ALLOWED", "GitHub repository id does not match allowlist");
      }
      repositoryId = repositoryId ?? info.id;
    } catch (error) {
      if (error instanceof DispatchError) throw error;
      await this.deps.audit.recordBestEffort({
        actor: { type: actor.type, id: actor.id, login: actor.login },
        action: "run_dispatch",
        target: `${owner}/${name}`,
        result: "failure",
        details: { reason: "github_repository_lookup_failed" },
      });
      if (followup && error instanceof GitHubApiError && isRetryableGitHubStatus(error.status)) throw error;
      throw new DispatchError(502, "GITHUB_API_ERROR", "GitHub repository validation failed");
    }

    const newRunId = randomUUID();
    const dispatchId = randomUUID();
    const checkoutNonce = checkoutNonceForRun(
      this.deps.config.sessionSecret,
      newRunId,
    );
    const nowIso = new Date(this.now()).toISOString();
    const inserted = await withTransaction(this.deps.pool, async (client) => {
      // Serialize per-repository active count and actor rate-limit checks.
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dispatch-repo:${repositoryId}`]);
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`dispatch-actor:${quotaActor}`]);
      const feedback = new FeedbackRepository(this.deps.pool);
      if (followup || checkpointId !== null) {
        const existing = await this.deps.dispatch.findByKey(quotaActor, idempotencyKey, client);
        if (existing) return { inserted: false as const, existing };
      }
      const coalesced = followup && !followup.delivery ? await feedback.activeChild(client, followup.receipt) : null;
      if (checkpointId !== null) {
        const checkpoint = await client.query(
          `SELECT id FROM checkpoints WHERE id = $1 AND source_run_id = $2 AND repository_id = $3
             AND base_sha = $4 AND status = 'available' AND expires_at > $5 FOR UPDATE`,
          [checkpointId, resumeFromRunId, repositoryId, targetRef, new Date(this.now()).toISOString()],
        );
        if (!checkpoint.rowCount) {
          throw new DispatchError(409, "CHECKPOINT_UNAVAILABLE", "Checkpoint is not available");
        }
        const active = await client.query(
          `SELECT 1 FROM runs WHERE resume_from_checkpoint_id = $1 AND ended_at IS NULL
             AND status NOT IN ('completed','failed','cancelled','checkpointed') LIMIT 1`,
          [checkpointId],
        );
        if (active.rowCount) {
          throw new DispatchError(409, "CHECKPOINT_ALREADY_RESUMING", "Checkpoint already has an active resume run");
        }
      }
      const activeRuns = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM runs
         WHERE repository_id = $1 AND ended_at IS NULL
           AND status NOT IN ('completed','failed','cancelled','checkpointed')`,
        [repositoryId],
      );
      if (!coalesced && Number(activeRuns.rows[0]?.count ?? 0) >= this.deps.config.maxRunsPerRepository) {
        throw new DispatchError(429, "TOO_MANY_ACTIVE_RUNS", "Repository has too many active runs");
      }
      const hourAgo = new Date(this.now() - 60 * 60 * 1000).toISOString();
      const dispatchRateLimit =
        actor.type === "jira"
          ? (this.deps.config.jira?.maxDispatchesPerHour ?? this.deps.config.maxDispatchesPerUserPerHour)
          : this.deps.config.maxDispatchesPerUserPerHour;
      const recent = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM dispatch_requests
         WHERE actor_id = $1 AND created_at >= $2`,
        [quotaActor, hourAgo],
      );
      if (Number(recent.rows[0]?.count ?? 0) >= dispatchRateLimit) {
        throw new DispatchError(429, "DISPATCH_RATE_LIMITED", "Dispatch rate limit exceeded");
      }
      const dispatchInserted = await this.deps.dispatch.insertPending(
        {
          id: dispatchId,
          idempotencyKey,
          actorId: quotaActor,
          requestHash,
          repository: { owner, name, id: repositoryId },
          workflowRef,
          request: coalesced ? { ...requestSummary, coalesced: true } : requestSummary,
          runId: coalesced ?? newRunId,
        },
        client,
      );
      if (!dispatchInserted.inserted) {
        return { inserted: false as const, existing: dispatchInserted.record };
      }
      if (coalesced) {
        // This key consumes actor quota but never creates or sends another dispatch.
        await this.deps.dispatch.markDispatched(dispatchId, coalesced, client);
        await this.deps.audit.record({
          actor, runId: coalesced, action: "run_iterate_coalesced", result: "success", correlationId: idempotencyKey,
        }, client);
        return { inserted: false as const, existing: { ...dispatchInserted.record, state: "dispatched" as const } };
      }
      const run = await this.deps.runs.create(
        {
          id: newRunId,
          repository: { owner, name, id: repositoryId },
          workflowRepository,
          githubRunId: null,
          githubRunAttempt: null,
          ref: targetRef,
          sha: checkpointId !== null || followup ? targetRef : "0".repeat(40),
          target: undefined,
          objective: followup?.objective ?? objective,
          model,
          ...(thinkingLevel !== null ? { thinkingLevel } : {}),
          executionMode,
          status: "queued",
          dispatchRequestId: dispatchId,
          dispatchState: "pending",
          dispatchedAt: nowIso,
          createdBy: actor.login,
          workflowRef,
          checkoutBindingHash: sha256Hex(checkoutNonce),
          ...(resumeFromRunId !== null ? { resumeFromRunId } : {}),
          ...(checkpointId !== null ? { resumeFromCheckpointId: checkpointId } : {}),
          ...(pendingAnswer !== null ? { resumeAnswer: pendingAnswer } : {}),
        },
        client,
      );
      await this.deps.orchestration.ensure(
        run.id,
        {
          startMode,
          supervisionPolicy: followup ? "factory_pr_followup_v1" : supervisionPolicy,
          bootstrapState:
            resumeFromRunId !== null
              ? "skipped_resume"
              : startMode === "automatic"
                ? "pending"
                : "not_required",
        },
        client,
      );
      if (followup) {
        const { receipt, delivery, workItemId, sourceKey } = followup;
        const trigger = !delivery ? "manual" : delivery.action === "completed" ? "ci" : "mention";
        await feedback.reserve(client, {
          receipt, trigger, sourceKey, runId: run.id, actorId: actor.id,
        });
        if (workItemId && !await this.deps.jira?.linkFollowup(client, workItemId, receipt, run.id, dispatchId)) {
          throw new DispatchError(409, "WORK_ITEM_SUPERSEDED", "Jira work item is no longer current");
        }
        if (delivery && !await FeedbackQueue.admit(client, delivery, receipt.receiptId, run.id)) {
          throw new FeedbackReservationError("PR_BUSY");
        }
      }
      return { inserted: true as const, run };
    });

    if (!inserted.inserted) {
      if (inserted.existing.requestHash !== requestHash) {
        throw new DispatchError(409, "IDEMPOTENCY_CONFLICT", "Idempotency-Key was reused for a different request");
      }
      if (inserted.existing.state === "failed") {
        throw new DispatchError(502, "DISPATCH_FAILED", inserted.existing.error ?? "Dispatch failed", {
          runId: inserted.existing.runId,
          idempotentReplay: true,
        });
      }
      const run = await this.loadRunOrThrow(inserted.existing.runId);
      if (!run) throw new DispatchError(404, "RUN_NOT_FOUND", "Dispatched run was not found");
      return {
        statusCode: 202,
        body: {
          run: await this.detailWithOrchestration(run),
          dispatch: {
            id: inserted.existing.id,
            state: inserted.existing.state,
            idempotentReplay: true,
          },
        },
      };
    }

    const run = inserted.run;
    const inputs: Record<string, string> = {
      target_repository_owner: owner,
      target_repository_name: name,
      target_repository_id: String(repositoryId),
      target_ref: targetRef,
      objective,
      model,
      thinking_level: thinkingLevel ?? "default",
      execution_mode: executionMode,
      start_mode: startMode,
      supervision_policy: supervisionPolicy,
      control_plane_run_id: run.id,
      checkout_nonce: checkoutNonce,
      resume_from_run_id: resumeFromRunId ?? "",
      inactivity_timeout_ms:
        input.inactivityTimeoutMs !== undefined ? String(input.inactivityTimeoutMs) : "",
    };
    try {
      await this.deps.github.dispatchWorkflow(
        workflowRepository.owner,
        workflowRepository.name,
        workflowRef,
        inputs,
        requestOptions,
      );
    } catch {
      const errorMessage = "GitHub workflow dispatch failed";
      await this.deps.runs.updateDispatchState(run.id, "failed", errorMessage).catch(() => undefined);
      await this.deps.dispatch.markState(dispatchId, "failed", errorMessage).catch(() => undefined);
      const finalized = await finalizePendingRun(
        this.deps.pool,
        this.deps.events,
        run.id,
        this.deps.config.maxEventBytes,
        {
          status: "failed",
          reason: "dispatch_failed",
          summary: null,
          branch: null,
          pullRequest: null,
          artifacts: [],
          error: errorMessage,
        },
      ).catch(() => ({ event: null }));
      if (finalized.event) {
        this.deps.metrics.inc("run_dispatch_failed_total");
        await this.deps.orchestrationService?.refreshRun(run.id).catch(() => undefined);
      }
      await this.deps.audit.recordBestEffort({
        actor: { type: actor.type, id: actor.id, login: actor.login },
        runId: run.id,
        action: "run_dispatch",
        target: `${owner}/${name}`,
        result: "failure",
        details: { reason: "dispatch_api_failed" },
      });
      throw new DispatchError(502, "DISPATCH_FAILED", errorMessage, { runId: run.id });
    }

    await this.deps.dispatch.markDispatched(dispatchId, run.id);
    const updated = await this.deps.runs.updateDispatchState(run.id, "dispatched", null);
    const dispatchedRun = (await this.deps.runs.findById(run.id)) ?? updated ?? run;
    this.deps.metrics.inc("run_dispatched_total");
    await this.deps.audit.recordBestEffort({
      actor: { type: actor.type, id: actor.id, login: actor.login },
      runId: run.id,
      action: "run_dispatch",
      target: `${owner}/${name}`,
      result: "success",
      correlationId: idempotencyKey,
      details: {
        repository: `${owner}/${name}`,
        workflowRepository: `${workflowRepository.owner}/${workflowRepository.name}`,
        workflowRef,
        model,
        thinkingLevel,
        executionMode,
        startMode,
        supervisionPolicy,
        resumeFromRunId,
        checkpointId,
        idempotencyKey,
      },
    });
    return {
      statusCode: 202,
      body: {
        run: await this.detailWithOrchestration(dispatchedRun),
        dispatch: { id: dispatchId, state: "dispatched", idempotentReplay: false },
      },
    };
  }

  /**
   * Narrow internal dispatch interface used by the Jira intake scheduler.
   * It reuses the fixed workflow/repository/model validation, durable pending
   * run/dispatch correlation, repository concurrency, and machine-actor rate
   * quota without exposing any browser endpoint or generic bearer principal.
   */
  async dispatchSystem(input: SystemDispatchInput): Promise<SystemDispatchResult> {
    const actor: { id: string; login: string; type: "jira" } = {
      id: input.actor.id,
      login: input.actor.login,
      type: "jira",
    };
    const idempotencyKey = `jira:${input.workItemId}`;
    const validated = this.parseAndValidate(
      {
        repository: input.repository,
        targetRef: input.targetRef,
        objective: input.objective,
        model: input.model,
        ...(input.thinkingLevel != null ? { thinkingLevel: input.thinkingLevel } : {}),
        executionMode: input.executionMode,
        startMode: "automatic",
        supervisionPolicy: "factory_v1",
      },
      { id: input.actor.id, login: input.actor.login },
    );
    if (!validated.ok) throw validated.error;
    const parsedInput = validated.input;
    const [ownerRaw, nameRaw] = parsedInput.repository.split("/");
    const allowed = findAllowedRepository(this.deps.config, ownerRaw ?? "", nameRaw ?? "");
    if (allowed === null) {
      throw new DispatchError(403, "REPOSITORY_NOT_ALLOWED", "Repository is not allowlisted");
    }
    if (allowed.id === undefined) {
      throw new DispatchError(
        403,
        "REPOSITORY_NOT_ALLOWED",
        "Repository must have an immutable numeric id",
        { retryable: false },
      );
    }
    const owner = allowed.owner;
    const name = allowed.name;
    const repositoryId = allowed.id;
    const workflowRef =
      this.deps.config.githubOidc?.allowedWorkflowRefs[0] ??
      this.deps.config.allowedWorkflowRefs[0];
    if (workflowRef === undefined) {
      throw new DispatchError(503, "DISPATCH_NOT_CONFIGURED", "No allowed workflow ref is configured", {
        retryable: false,
      });
    }
    if (this.deps.config.githubApp === undefined) {
      throw new DispatchError(503, "DISPATCH_NOT_CONFIGURED", "GitHub App is not configured", {
        retryable: false,
      });
    }
    if (this.deps.jira === undefined) {
      throw new DispatchError(503, "DISPATCH_NOT_CONFIGURED", "Work item repository is not configured", {
        retryable: false,
      });
    }
    const workflowRepository = this.deps.config.githubWorkflowRepository;
    if (workflowRepository === undefined) {
      throw new DispatchError(
        503,
        "DISPATCH_NOT_CONFIGURED",
        "Trusted workflow repository is not configured",
        { retryable: false },
      );
    }
    const targetRef = validateTargetRef(parsedInput.targetRef ?? "");
    const objective = validateObjective(parsedInput.objective ?? "");
    const model = parsedInput.model ?? "";
    if (!this.deps.config.allowedModels.includes(model)) {
      throw new DispatchError(400, "MODEL_NOT_ALLOWED", "Model is not allowlisted", {
        retryable: false,
      });
    }
    const thinkingLevel: ThinkingLevel | null = parsedInput.thinkingLevel ?? null;
    const executionMode = parsedInput.executionMode ?? "inline";
    const startMode: StartMode = "automatic";
    const supervisionPolicy: SupervisionPolicy = "factory_v1";
    const requestSummary = {
      repository: `${owner}/${name}`,
      workflowRepository: `${workflowRepository.owner}/${workflowRepository.name}`,
      workflowRepositoryId: workflowRepository.id,
      targetRef,
      objective,
      model,
      thinkingLevel,
      executionMode,
      inactivityTimeoutMs: null,
      startMode,
      supervisionPolicy,
      resumeFromRunId: null,
      checkpointId: null,
      hasPendingAnswer: false,
    };
    const requestHash = sha256Hex(
      stableJson({ ...requestSummary, pendingAnswerHash: null }),
    );
    const existingBefore = await this.deps.dispatch.findByKey(actor.id, idempotencyKey);
    let run: RunRecord;
    let dispatchId: string;
    let idempotentReplay = false;
    let alreadyDispatched = false;
    if (existingBefore) {
      if (existingBefore.requestHash !== requestHash) {
        throw new DispatchError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Work item dispatch request hash changed",
          { retryable: false },
        );
      }
      if (existingBefore.state === "failed") {
        throw new DispatchError(
          502,
          "DISPATCH_FAILED",
          existingBefore.error ?? "Dispatch previously failed",
          { retryable: false, runId: existingBefore.runId, idempotentReplay: true },
        );
      }
      if (existingBefore.state === "cancelled") {
        throw new DispatchError(409, "WORK_ITEM_CANCELLED", "Work item dispatch was cancelled", {
          retryable: false,
          cancelled: true,
          runId: existingBefore.runId,
        });
      }
      const existingRun = await this.deps.runs.findById(existingBefore.runId ?? "");
      if (!existingRun) {
        throw new DispatchError(404, "RUN_NOT_FOUND", "Dispatched run was not found", {
          retryable: false,
        });
      }
      if (existingBefore.state === "dispatched" || existingRun.githubRunId !== null) {
        idempotentReplay = true;
        alreadyDispatched = true;
        run = existingRun;
        dispatchId = existingBefore.id;
      } else {
        if (existingRun.endedAt !== null) {
          throw new DispatchError(
            502,
            "DISPATCH_FAILED",
            existingBefore.error ?? existingRun.errorSummary ?? "Dispatch previously failed",
            { retryable: false, runId: existingRun.id },
          );
        }
        idempotentReplay = true;
        run = existingRun;
        dispatchId = existingBefore.id;
      }
    } else {
      try {
        const info = await this.deps.github.getRepositoryInfo(owner, name);
        if (
          info.owner.toLowerCase() !== owner.toLowerCase() ||
          info.name.toLowerCase() !== name.toLowerCase() ||
          info.fullName.toLowerCase() !== `${owner}/${name}`.toLowerCase()
        ) {
          throw new DispatchError(400, "REPOSITORY_NOT_ALLOWED", "GitHub repository identity mismatch", {
            retryable: false,
          });
        }
        if (info.fork) {
          throw new DispatchError(400, "REPOSITORY_FORK_NOT_ALLOWED", "Fork repositories are not allowed", {
            retryable: false,
          });
        }
        if (info.id !== repositoryId) {
          throw new DispatchError(400, "REPOSITORY_NOT_ALLOWED", "GitHub repository id does not match allowlist", {
            retryable: false,
          });
        }
      } catch (error) {
        if (error instanceof DispatchError) {
          if (error.details === undefined) {
            throw new DispatchError(error.status, error.code, error.message, { retryable: false });
          }
          throw error;
        }
        const status = error instanceof GitHubApiError ? error.status : 0;
        const retryable = isRetryableGitHubStatus(status);
        await this.deps.audit.recordBestEffort({
          actor,
          action: "jira_dispatch",
          target: `${owner}/${name}`,
          result: "failure",
          details: { reason: "github_repository_lookup_failed", retryable, status },
        });
        throw new DispatchError(
          retryable ? 503 : 502,
          "GITHUB_API_ERROR",
          "GitHub repository validation failed",
          { retryable, status },
        );
      }
      const newRunId = randomUUID();
      const newDispatchId = randomUUID();
      const checkoutNonce = checkoutNonceForRun(
        this.deps.config.sessionSecret,
        newRunId,
      );
      const nowIso = new Date(this.now()).toISOString();
      const inserted = await withTransaction(this.deps.pool, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          `dispatch-repo:${repositoryId}`,
        ]);
        const activeRuns = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM runs
           WHERE repository_id = $1 AND ended_at IS NULL
             AND status NOT IN ('completed','failed','cancelled','checkpointed')`,
          [repositoryId],
        );
        if (Number(activeRuns.rows[0]?.count ?? 0) >= this.deps.config.maxRunsPerRepository) {
          throw new DispatchError(429, "TOO_MANY_ACTIVE_RUNS", "Repository has too many active runs", {
            retryable: true,
          });
        }
        const hourAgo = new Date(this.now() - 60 * 60 * 1000).toISOString();
        const dispatchRateLimit =
          this.deps.config.jira?.maxDispatchesPerHour ??
          this.deps.config.maxDispatchesPerUserPerHour;
        const recent = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM dispatch_requests
           WHERE actor_id = $1 AND created_at >= $2`,
          [actor.id, hourAgo],
        );
        if (Number(recent.rows[0]?.count ?? 0) >= dispatchRateLimit) {
          throw new DispatchError(429, "DISPATCH_RATE_LIMITED", "Dispatch rate limit exceeded", {
            retryable: true,
          });
        }
        const lockedWorkItem = await this.deps.jira!.lockForDispatch(
          client,
          input.workItemId,
          input.leaseOwner,
          nowIso,
        );
        if (lockedWorkItem === null) {
          throw new DispatchError(409, "WORK_ITEM_WITHDRAWN", "Work item lease is no longer active", {
            retryable: false,
            cancelled: true,
          });
        }
        const dispatchInserted = await this.deps.dispatch.insertPending(
          {
            id: newDispatchId,
            idempotencyKey,
            actorId: actor.id,
            requestHash,
            repository: { owner, name, id: repositoryId },
            workflowRef,
            request: requestSummary,
            runId: newRunId,
          },
          client,
        );
        if (!dispatchInserted.inserted) {
          return { inserted: false as const, existing: dispatchInserted.record };
        }
        const createdRun = await this.deps.runs.create(
          {
            id: newRunId,
            repository: { owner, name, id: repositoryId },
            workflowRepository,
            githubRunId: null,
            githubRunAttempt: null,
            ref: targetRef,
            sha: "0".repeat(40),
            target: undefined,
            objective,
            model,
            ...(thinkingLevel !== null ? { thinkingLevel } : {}),
            executionMode,
            status: "queued",
            dispatchRequestId: newDispatchId,
            dispatchState: "pending",
            dispatchedAt: nowIso,
            createdBy: actor.login,
            workflowRef,
            checkoutBindingHash: sha256Hex(checkoutNonce),
            workItemId: input.workItemId,
          },
          client,
        );
        await this.deps.orchestration.ensure(
          createdRun.id,
          {
            startMode,
            supervisionPolicy,
            bootstrapState: "pending",
          },
          client,
        );
        const linked = await this.deps.jira!.linkDispatch(client, {
          workItemId: input.workItemId,
          leaseOwner: input.leaseOwner,
          runId: createdRun.id,
          dispatchRequestId: newDispatchId,
        });
        if (linked === null) {
          throw new DispatchError(409, "WORK_ITEM_WITHDRAWN", "Work item withdrawal won the dispatch race", {
            retryable: false,
            cancelled: true,
          });
        }
        return { inserted: true as const, run: createdRun };
      });
      if (!inserted.inserted) {
        if (inserted.existing.requestHash !== requestHash) {
          throw new DispatchError(
            409,
            "IDEMPOTENCY_CONFLICT",
            "Work item dispatch request hash changed",
            { retryable: false },
          );
        }
        if (inserted.existing.state === "failed") {
          throw new DispatchError(
            502,
            "DISPATCH_FAILED",
            inserted.existing.error ?? "Dispatch failed",
            { retryable: false, runId: inserted.existing.runId },
          );
        }
        if (inserted.existing.state === "cancelled") {
          throw new DispatchError(409, "WORK_ITEM_CANCELLED", "Work item dispatch was cancelled", {
            retryable: false,
            cancelled: true,
            runId: inserted.existing.runId,
          });
        }
        const loaded = await this.deps.runs.findById(inserted.existing.runId ?? "");
        if (!loaded) {
          throw new DispatchError(404, "RUN_NOT_FOUND", "Dispatched run was not found", {
            retryable: false,
          });
        }
        run = loaded;
        dispatchId = inserted.existing.id;
        idempotentReplay = true;
        alreadyDispatched =
          inserted.existing.state === "dispatched" || loaded.githubRunId !== null;
      } else {
        run = inserted.run;
        dispatchId = newDispatchId;
      }
    }

    if (alreadyDispatched) {
      return {
        runId: run.id,
        dispatchId,
        idempotentReplay,
        alreadyDispatched: true,
      };
    }

    const leaseStillActive = await withTransaction(this.deps.pool, async (client) => {
      const locked = await this.deps.jira!.lockForDispatch(
        client,
        input.workItemId,
        input.leaseOwner,
        new Date(this.now()).toISOString(),
      );
      return locked !== null;
    });
    if (!leaseStillActive) {
      await this.cancelRun(run.id, actor, input.workItemId).catch(() => undefined);
      throw new DispatchError(409, "WORK_ITEM_WITHDRAWN", "Work item was withdrawn before dispatch", {
        retryable: false,
        cancelled: true,
        runId: run.id,
      });
    }

    const inputs: Record<string, string> = {
      target_repository_owner: owner,
      target_repository_name: name,
      target_repository_id: String(repositoryId),
      target_ref: targetRef,
      objective,
      model,
      thinking_level: thinkingLevel ?? "default",
      execution_mode: executionMode,
      start_mode: startMode,
      supervision_policy: supervisionPolicy,
      control_plane_run_id: run.id,
      checkout_nonce: checkoutNonceForRun(this.deps.config.sessionSecret, run.id),
      resume_from_run_id: "",
      inactivity_timeout_ms: "",
    };
    try {
      await this.deps.github.dispatchWorkflow(
        workflowRepository.owner,
        workflowRepository.name,
        workflowRef,
        inputs,
      );
    } catch (error) {
      const status = error instanceof GitHubApiError ? error.status : 0;
      const retryable = isRetryableGitHubStatus(status);
      if (retryable) {
        const errorMessage = "GitHub workflow dispatch failed transiently";
        await this.deps.runs
          .updateDispatchState(run.id, "retrying", errorMessage)
          .catch(() => undefined);
        await this.deps.dispatch
          .markState(dispatchId, "retrying", errorMessage)
          .catch(() => undefined);
        await this.deps.audit.recordBestEffort({
          actor,
          runId: run.id,
          action: "jira_dispatch",
          target: `${owner}/${name}`,
          result: "failure",
          correlationId: idempotencyKey,
          details: { retryable: true, status, code: "DISPATCH_RETRYABLE" },
        });
        this.deps.metrics.inc("jira_dispatch_failures_total");
        throw new DispatchError(503, "DISPATCH_RETRYABLE", errorMessage, {
          retryable: true,
          status,
          runId: run.id,
          dispatchId,
        });
      }
      const errorMessage = "GitHub workflow dispatch failed";
      await this.failPendingSystemDispatch(run.id, dispatchId, errorMessage);
      await this.deps.audit.recordBestEffort({
        actor,
        runId: run.id,
        action: "jira_dispatch",
        target: `${owner}/${name}`,
        result: "failure",
        correlationId: idempotencyKey,
        details: { retryable: false, status, code: "DISPATCH_FAILED" },
      });
      this.deps.metrics.inc("jira_dispatch_failures_total");
      throw new DispatchError(502, "DISPATCH_FAILED", errorMessage, {
        retryable: false,
        status,
        runId: run.id,
        dispatchId,
      });
    }

    await this.deps.dispatch.markDispatched(dispatchId, run.id);
    await this.deps.runs.updateDispatchState(run.id, "dispatched", null);
    this.deps.metrics.inc("run_dispatched_total");
    this.deps.metrics.inc("jira_dispatch_success_total");
    await this.deps.audit.recordBestEffort({
      actor,
      runId: run.id,
      action: "jira_dispatch",
      target: `${owner}/${name}`,
      result: "success",
      correlationId: idempotencyKey,
      details: {
        repository: `${owner}/${name}`,
        workflowRepository: `${workflowRepository.owner}/${workflowRepository.name}`,
        workflowRef,
        model,
        executionMode,
        startMode,
        supervisionPolicy,
      },
    });
    return {
      runId: run.id,
      dispatchId,
      idempotentReplay,
      alreadyDispatched: false,
    };
  }

  async failPendingSystemDispatch(
    runId: string,
    dispatchRequestId: string | null,
    errorMessage: string,
  ): Promise<void> {
    await this.deps.runs.updateDispatchState(runId, "failed", errorMessage).catch(() => undefined);
    if (dispatchRequestId !== null) {
      await this.deps.dispatch.markState(dispatchRequestId, "failed", errorMessage).catch(() => undefined);
    }
    const finalized = await finalizePendingRun(
      this.deps.pool,
      this.deps.events,
      runId,
      this.deps.config.maxEventBytes,
      {
        status: "failed",
        reason: "dispatch_failed",
        summary: null,
        branch: null,
        pullRequest: null,
        artifacts: [],
        error: errorMessage,
      },
    ).catch(() => ({ event: null }));
    if (finalized.event) {
      this.deps.metrics.inc("run_dispatch_failed_total");
      await this.deps.orchestrationService?.refreshRun(runId).catch(() => undefined);
    }
  }

  async cancelRun(
    runId: string,
    actor: { id: string; login: string; type: DispatchActorType },
    correlationId?: string,
  ): Promise<{ statusCode: number; body: { run: RunDetail } }> {
    const run = await this.deps.runs.findById(runId);
    if (!run) throw new DispatchError(404, "RUN_NOT_FOUND", "Run not found");
    const terminalStatuses: ReadonlySet<ControlRunStatus> = new Set([
      "completed",
      "failed",
      "cancelled",
      "checkpointed",
    ]);
    if (run.endedAt !== null || terminalStatuses.has(run.status)) {
      throw new DispatchError(409, "RUN_ALREADY_FINISHED", `Run is already ${run.status}`);
    }
    if (run.cancelRequestedAt !== null) {
      await this.deps.publications
        ?.cancelActiveForRun(run.id, "run_cancelled", "Run cancellation was requested")
        .catch(() => undefined);
      if (run.status === "disconnected") {
        this.deps.onCancelRequested?.(run.id);
      }
      return {
        statusCode: 202,
        body: { run: await this.detailWithOrchestration(run) },
      };
    }
    if (run.githubRunId === null) {
      const finalized = await finalizePendingRun(
        this.deps.pool,
        this.deps.events,
        run.id,
        this.deps.config.maxEventBytes,
        {
          status: "cancelled",
          reason: "cancelled_before_dispatch",
          summary: null,
          branch: null,
          pullRequest: null,
          artifacts: [],
          error: null,
        },
        { allowDisconnected: true },
      );
      if (!finalized.event) {
        throw new DispatchError(409, "CANCEL_NOT_AVAILABLE", "Run cancellation is not available");
      }
      await this.deps.runs.updateDispatchState(run.id, "cancelled", null).catch(() => undefined);
      if (run.dispatchRequestId !== null) {
        await this.deps.dispatch.markState(run.dispatchRequestId, "cancelled", null).catch(() => undefined);
      }
      await this.deps.audit.recordBestEffort({
        actor: { type: actor.type, id: actor.id, login: actor.login },
        runId: run.id,
        action: "run_cancel",
        target: run.id,
        result: "success",
        correlationId: correlationId ?? null,
        details: { mechanism: "local_pending_cancel" },
      });
      this.deps.metrics.inc("run_cancelled_total");
      await this.deps.publications
        ?.cancelActiveForRun(run.id, "run_cancelled", "Run was cancelled before publication")
        .catch(() => undefined);
      await this.deps.orchestrationService?.refreshRun(run.id).catch(() => undefined);
      const updated = await this.deps.runs.findById(run.id);
      return {
        statusCode: 202,
        body: { run: await this.detailWithOrchestration(updated ?? run) },
      };
    }
    if (this.deps.config.githubApp === undefined) {
      throw new DispatchError(503, "CANCEL_NOT_CONFIGURED", "GitHub App is not configured");
    }
    try {
      const workflowRepository =
        run.workflowRepository ?? this.deps.config.githubWorkflowRepository;
      if (workflowRepository === undefined) {
        throw new DispatchError(
          503,
          "CANCEL_NOT_CONFIGURED",
          "Trusted workflow repository is not configured",
        );
      }
      await this.deps.github.cancelWorkflowRun(
        workflowRepository.owner,
        workflowRepository.name,
        run.githubRunId,
      );
    } catch (error) {
      if (error instanceof DispatchError) throw error;
      await this.deps.audit.recordBestEffort({
        actor: { type: actor.type, id: actor.id, login: actor.login },
        runId: run.id,
        action: "run_cancel",
        target: run.id,
        result: "failure",
        correlationId: correlationId ?? null,
        details: { mechanism: "github_actions_cancel_api" },
      });
      throw new DispatchError(502, "CANCEL_FAILED", "GitHub Actions cancellation failed");
    }
    const updated = await this.deps.runs.markCancelRequested(run.id);
    if ((updated ?? run).status === "disconnected") {
      this.deps.onCancelRequested?.(run.id);
    }
    await this.deps.orchestrationService?.refreshRun(run.id).catch(() => undefined);
    await this.deps.audit.recordBestEffort({
      actor: { type: actor.type, id: actor.id, login: actor.login },
      runId: run.id,
      action: "run_cancel",
      target: run.id,
      result: "success",
      correlationId: correlationId ?? null,
      details: {
        mechanism: "github_actions_cancel_api",
        githubRunId: run.githubRunId,
      },
    });
    this.deps.metrics.inc("run_cancelled_total");
    await this.deps.publications
      ?.cancelActiveForRun(run.id, "run_cancelled", "Run was cancelled by an operator")
      .catch(() => undefined);
    return {
      statusCode: 202,
      body: { run: await this.detailWithOrchestration(updated ?? run) },
    };
  }

  async sweepPendingDispatches(): Promise<number> {
    const cutoff = new Date(this.now() - this.deps.config.dispatchTimeoutMs).toISOString();
    const pending = await this.deps.runs.listPendingDispatchesOlderThan(cutoff, 100);
    let finalizedCount = 0;
    for (const run of pending) {
      const finalized = await finalizePendingRun(
        this.deps.pool,
        this.deps.events,
        run.id,
        this.deps.config.maxEventBytes,
        {
          status: "failed",
          reason: "dispatch_timeout",
          summary: null,
          branch: null,
          pullRequest: null,
          artifacts: [],
          error: "Runner did not connect before the dispatch timeout",
        },
      ).catch(() => ({ event: null }));
      if (!finalized.event) continue;
      finalizedCount += 1;
      await this.deps.orchestrationService?.refreshRun(run.id).catch(() => undefined);
      const cancelled = finalized.event.type === "run_finalized" && finalized.event.payload.status === "cancelled";
      const state = cancelled ? "cancelled" : "failed";
      await this.deps.runs
        .updateDispatchState(run.id, state, cancelled ? null : "Runner did not connect before the dispatch timeout")
        .catch(() => undefined);
      if (run.dispatchRequestId !== null) {
        await this.deps.dispatch
          .markState(run.dispatchRequestId, state, cancelled ? null : "dispatch_timeout")
          .catch(() => undefined);
      }
      await this.deps.audit.recordBestEffort({
        actor: { type: "system", login: "dispatch_timeout" },
        runId: run.id,
        action: cancelled ? "run_finalized" : "run_dispatch_timeout",
        target: run.id,
        result: cancelled ? "success" : "failure",
        details: { reason: cancelled ? "cancelled" : "dispatch_timeout" },
      });
      if (!cancelled) this.deps.metrics.inc("run_dispatch_timeouts_total");
    }
    return finalizedCount;
  }
}
