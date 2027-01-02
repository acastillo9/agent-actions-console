import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  PROTOCOL_VERSION,
  PUBLICATION_LIMITS,
  PublicationBundleUploadSchema,
  PublicationCandidateSchema,
  PublicationFailureSchema,
  PublicationRunnerFailureSchema,
  deriveFactoryPolicyEvidenceFromProjection,
  factoryBootstrapEvidence,
  factoryGatesFromEvidence,
  inferFinishOptionIdFromChoice,
  isProtectedPublicationBranch,
  isProtectedPublicationPath,
  isValidPublicationBranchName,
  missingFactoryPrerequisites,
  normalizePublicationBaseRef,
  publicationBaseBranchName,
  publicationCandidateCanonicalString,
  type DialogResponseCommand,
  type FactoryApprovalRecord,
  type FactoryPublicationState,
  type PublicationCandidate,
  type PublicationFailure,
  type PublicationFailureCode,
  type PublicationIssue,
  type PublicationPolicy,
  type PublicationSnapshot,
  type RunnerPublicationUpdate,
  type RunPullRequestRef,
  type WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";
import type { Pool, PoolClient } from "pg";
import type { EncryptedArtifactStore } from "../artifacts/store.js";
import type { AuditRepository } from "../audit.js";
import type { ControlPlaneConfig } from "../config.js";
import { withTransaction } from "../db/migrations.js";
import type { EventsRepository } from "../events/repository.js";
import { FeedbackRepository, FeedbackReservationError } from "../github/repository.js";
import type { MetricsRegistry } from "../metrics.js";
import type { OrchestrationRepository } from "../orchestration/repository.js";
import type { Redactor } from "../redaction.js";
import type { RunnerConnection, RunRegistry } from "../relay/run-registry.js";
import type { Queryable, RunRecord, RunsRepository } from "../runs/repository.js";
import { publicationError, toPublicationFailure, type PublicationError } from "./errors.js";
import { PublisherGitHubClient } from "./github.js";
import { FixedPublisher } from "./publisher.js";
import {
  PublicationRepository,
  toPublicationSnapshot,
  type PublicationArtifactRecord,
  type PublicationClaim,
  type PublicationReceiptRecord,
  type PublicationRequestRecord,
} from "./repository.js";

function hashHex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function candidateHashOf(candidate: PublicationCandidate): string {
  return hashHex(publicationCandidateCanonicalString(candidate));
}

function isoNow(now: () => number): string {
  return new Date(now()).toISOString();
}

function redactFailure(
  redactor: Redactor,
  failure: PublicationFailure,
): PublicationFailure {
  return {
    code: failure.code,
    message: redactor.redactText(failure.message, PUBLICATION_LIMITS.maxErrorMessageChars),
    retryable: failure.retryable,
  };
}

export interface PublicationServiceDeps {
  config: ControlPlaneConfig;
  pool: Pool;
  runs: RunsRepository;
  events: EventsRepository;
  orchestrationRepo: OrchestrationRepository;
  audit: AuditRepository;
  redactor: Redactor;
  metrics: MetricsRegistry;
  artifactStore: EncryptedArtifactStore | null;
  registry: RunRegistry;
  publisherRemoteUrlFor?: (repository: { owner: string; name: string; id: number }) => string;
  now?: () => number;
}

interface PublicationActor {
  type: FactoryApprovalRecord["actorType"];
  id: string | null;
  role: FactoryApprovalRecord["actorRole"];
}

export type PublicationBindingCheck =
  | { ok: true }
  | { ok: false; code: "PUBLICATION_UNAVAILABLE"; message: string };

export class PublicationService {
  readonly repo: PublicationRepository;
  private readonly feedback: FeedbackRepository;
  private readonly now: () => number;
  private readonly publisher: FixedPublisher | null;
  private drainPromise: Promise<void> | null = null;
  private closing = false;
  private onRunChanged: ((runId: string) => void | Promise<void>) | null = null;
  private readonly activeJobs = new Map<string, Promise<void>>();

  constructor(private readonly deps: PublicationServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.repo = new PublicationRepository(deps.pool);
    this.feedback = new FeedbackRepository(deps.pool);
    if (
      deps.config.publishingEnabled &&
      deps.config.githubPublisher !== undefined &&
      deps.artifactStore !== null
    ) {
      const github = new PublisherGitHubClient(deps.config.githubPublisher, {
        now: this.now,
        timeoutMs: deps.config.publisherTimeoutMs,
      });
      this.publisher = new FixedPublisher({
        config: deps.config,
        store: deps.artifactStore,
        github,
        redactor: deps.redactor,
        ...(deps.publisherRemoteUrlFor !== undefined
          ? { remoteUrlFor: deps.publisherRemoteUrlFor }
          : {}),
        now: this.now,
      });
    } else {
      this.publisher = null;
    }
  }

  get enabled(): boolean {
    return (
      this.deps.config.publishingEnabled &&
      this.deps.config.githubPublisher !== undefined &&
      this.deps.artifactStore !== null &&
      this.publisher !== null
    );
  }

  setOnRunChanged(callback: (runId: string) => void | Promise<void>): void {
    this.onRunChanged = callback;
  }

  private notifyRunChanged(runId: string): void {
    const callback = this.onRunChanged;
    if (callback === null) return;
    void Promise.resolve()
      .then(() => callback(runId))
      .catch(() => undefined);
  }

  async policyForRun(runId: string, db: Queryable = this.deps.pool): Promise<PublicationPolicy> {
    const run = await this.deps.runs.findById(runId, db);
    const record = run?.orchestration;
    if (await this.feedback.isFollowupResume(runId, db)) {
      return {
        hosted: true, publishAvailable: false, completionRequiresPublication: true,
        reason: "Checkpoint resumes cannot publish PR updates",
      };
    }
    const followup = await this.feedback.targetForRun(runId, db);
    if (followup !== null) {
      if (
        !run || run.cancelRequestedAt !== null ||
        record?.supervisionPolicy !== "factory_pr_followup_v1" || record.startMode !== "automatic" ||
        run.ref !== followup.priorHeadSha || run.sha !== followup.priorHeadSha ||
        run.resumeFromRunId !== null || run.resumeFromCheckpointId !== null ||
        !this.deps.config.githubFeedback?.repositories.some(({ owner, name, id }) =>
          owner === run.repositoryOwner && name === run.repositoryName && id === run.repositoryId)
      ) {
        throw publicationError("publication_disabled", "Follow-up run is not eligible", false);
      }
    }
    if (!run || !record || record.supervisionPolicy === "legacy") {
      // Legacy/manual runs are not enrolled in hosted secure publication and keep
      // their existing opt-in finish behavior from the runner configuration.
      return {
        hosted: false,
        publishAvailable: false,
        completionRequiresPublication: false,
        reason: "Hosted publication applies only to supervised factory runs",
      };
    }
    const baseRef = followup?.baseRef ?? await this.deps.runs.publicationBaseRef(run, db);
    if (!baseRef) {
      return {
        hosted: true, publishAvailable: false, completionRequiresPublication: true,
        reason: "No trusted target branch is available for publication",
      };
    }
    return {
      hosted: true,
      publishAvailable: this.enabled,
      completionRequiresPublication: true,
      reason: !this.deps.config.publishingEnabled
        ? "Secure publication is disabled on this control plane"
        : this.publisher === null ? "Publisher App or encrypted artifact store is not configured" : null,
      ...(followup ? { followup } : {}),
      ...(run.resumeFromCheckpointId !== null ? { resumeBaseRef: baseRef } : {}),
    };
  }

  async snapshotForRun(runId: string, queryable?: Queryable): Promise<PublicationSnapshot | null> {
    return this.repo.snapshotForRun(runId, queryable).catch(() => null);
  }

  async receiptForRun(runId: string): Promise<PublicationReceiptRecord | null> {
    return this.repo.findReceiptByRunId(runId).catch(() => null);
  }

  async publicationGateForRun(runId: string): Promise<FactoryPublicationState> {
    const record = await this.repo.findLatestByRunId(runId).catch(() => null);
    if (record === null) return "not_required";
    if (record.state === "verified") {
      const receipt = await this.repo.findReceiptByRequestId(record.id).catch(() => null);
      return receipt !== null ? "verified" : "pending";
    }
    if (record.state === "failed" || record.state === "cancelled") return "failed";
    return "pending";
  }

  async createCandidateForRun(
    run: RunRecord,
    submission: {
      toolCallId?: string | null;
      candidate?: PublicationCandidate;
      failure?: PublicationFailure;
    },
  ): Promise<{ snapshot: PublicationSnapshot; created: boolean }> {
    if (!this.enabled) {
      throw publicationError(
        "publication_disabled",
        "Secure publication is disabled or Publisher App is not configured",
        false,
      );
    }
    const policy = await this.policyForRun(run.id);
    if (!policy.publishAvailable) {
      throw publicationError(
        "publication_disabled",
        policy.reason ?? "Publication is not available for this run",
        false,
      );
    }
    let candidate: PublicationCandidate | null = null;
    let candidateHash: string | null = null;
    const issues: PublicationIssue[] = [];
    let protectedPaths: string[] = [];
    let publishable = false;
    let failure: PublicationFailure | null = null;
    if (submission.candidate !== undefined) {
      const parsed = PublicationCandidateSchema.safeParse(submission.candidate);
      if (!parsed.success) {
        failure = {
          code: "candidate_invalid",
          message: "Publication candidate metadata failed validation",
          retryable: true,
        };
      } else {
        const raw = parsed.data as PublicationCandidate;
        if (
          raw.runId !== run.id ||
          raw.repository.id !== run.repositoryId ||
          raw.repository.owner.toLowerCase() !== run.repositoryOwner.toLowerCase() ||
          raw.repository.name.toLowerCase() !== run.repositoryName.toLowerCase()
        ) {
          failure = {
            code: "candidate_repository_mismatch",
            message: "Candidate run/repository identity does not match the registered run",
            retryable: false,
          };
        } else if (!isDeepStrictEqual(raw.followup, policy.followup)) {
          failure = {
            code: "candidate_invalid",
            message: "Candidate linkage does not match the run's verified PR target",
            retryable: false,
          };
        } else {
          const expectedBaseRef = policy.followup?.baseRef ?? policy.resumeBaseRef ?? normalizePublicationBaseRef(run.ref);
          const baseBranch = publicationBaseBranchName(raw.baseRef);
          const computedProtected = raw.diff.files
            .map((file) => file.path)
            .filter((path) => isProtectedPublicationPath(path))
            .sort();
          const normalizedCandidate: PublicationCandidate = {
            ...raw,
            protectedPaths: computedProtected,
            diff: {
              ...raw.diff,
              preview: this.deps.redactor
                .redactText(raw.diff.preview, PUBLICATION_LIMITS.maxDiffPreviewChars)
                .slice(0, PUBLICATION_LIMITS.maxDiffPreviewChars),
            },
          };
          candidate = normalizedCandidate;
          protectedPaths = computedProtected;
          candidateHash = candidateHashOf(normalizedCandidate);
          if (baseBranch === null || raw.baseRef !== expectedBaseRef) {
            issues.push({
              code: "candidate_base_ref_invalid",
              message: "Candidate base branch does not match the registered publication target",
            });
          }
          if (raw.baseSha !== (policy.followup?.baseSha ?? run.sha)) {
            issues.push({
              code: "candidate_base_invalid",
              message: "Candidate base commit does not match the registered publication target",
            });
          }
          if (!isValidPublicationBranchName(normalizedCandidate.branch)) {
            issues.push({
              code: "candidate_branch_invalid",
              message: "Candidate branch name is not a valid feature branch",
            });
          } else if (isProtectedPublicationBranch(normalizedCandidate.branch, baseBranch)) {
            issues.push({
              code: "direct_base_push",
              message: "Direct publication from a base/protected branch is forbidden",
            });
          }
          if (normalizedCandidate.headSha === normalizedCandidate.baseSha ||
              normalizedCandidate.headSha === policy.followup?.priorHeadSha) {
            issues.push({
              code: "candidate_no_changes",
              message: "Candidate has no committed changes relative to the base SHA",
            });
          }
          if (!normalizedCandidate.cleanTree) {
            issues.push({
              code: "candidate_dirty_tree",
              message:
                "Publication requires a clean worktree; uncommitted/untracked leftovers are not committed",
            });
          }
          if (computedProtected.length > 0 || raw.protectedPaths.length > 0) {
            issues.push({
              code: "protected_path",
              message:
                "Candidate modifies protected .github/workflows paths; manual handling is required",
            });
          }
          if (normalizedCandidate.diff.fileCount === 0) {
            issues.push({
              code: "candidate_no_changes",
              message: "Candidate diff manifest is empty",
            });
          }
          if (issues.length === 0) {
            publishable = true;
          } else {
            failure = {
              code: issues[0]?.code ?? "candidate_invalid",
              message: issues[0]?.message ?? "Candidate is not publishable",
              retryable:
                issues[0]?.code === "candidate_dirty_tree" ||
                issues[0]?.code === "candidate_no_changes",
            };
          }
        }
      }
    } else if (submission.failure !== undefined) {
      const parsedFailure = PublicationFailureSchema.safeParse(submission.failure);
      failure = redactFailure(
        this.deps.redactor,
        parsedFailure.success
          ? (parsedFailure.data as PublicationFailure)
          : {
              code: "candidate_invalid",
              message: "Candidate capture failed",
              retryable: true,
            },
      );
    } else {
      failure = {
        code: "candidate_invalid",
        message: "Candidate submission is missing",
        retryable: false,
      };
    }

    const toolCallId =
      submission.toolCallId === undefined || submission.toolCallId === null
        ? null
        : submission.toolCallId.slice(0, 256);
    let idempotentExisting: PublicationRequestRecord | null = null;
    let superseded: PublicationRequestRecord | null = null;
    let createdId: string | null = null;
    try {
      await withTransaction(this.deps.pool, async (client) => {
        const lockedRun = await this.repo.lockRun(client, run.id);
        if (!lockedRun?.active || lockedRun.stopped) {
          throw publicationError("run_not_active", "Run is not active", false);
        }
        const existing = await this.repo.lockActiveByRunId(client, run.id);
        if (existing !== null) {
          if (
            existing.toolCallId === toolCallId &&
            existing.candidateHash === candidateHash &&
            (candidateHash !== null ||
              (existing.failure?.code ?? null) === (failure?.code ?? null))
          ) {
            idempotentExisting = existing;
            return;
          }
          if (
            existing.state === "uploading" ||
            existing.state === "publishing" ||
            existing.state === "pushed" ||
            existing.state === "pr_created"
          ) {
            throw publicationError(
              "candidate_superseded",
              "A publication request is already in progress and cannot be superseded",
              false,
            );
          }
          const supersededFailure: PublicationFailure = {
            code: existing.state === "approved" ? "candidate_changed" : "candidate_superseded",
            message:
              existing.state === "approved"
                ? "Candidate changed after approval; fresh approval is required"
                : "Candidate was superseded by a newer finish request",
            retryable: true,
          };
          superseded = await this.repo.update(
            existing.id,
            {
              state: existing.state === "approved" ? "failed" : "cancelled",
              failure: supersededFailure,
              leaseOwner: null,
              leaseExpiresAt: null,
            },
            client,
          );
          await this.deps.audit.record(
            {
              actor: { type: "system", login: "publication" },
              runId: run.id,
              action: "publication_candidate_superseded",
              target: existing.id,
              result: "failure",
              details: { code: supersededFailure.code },
            },
            client,
          );
        }
        const id = randomUUID();
        const idempotencyKey = hashHex(
          `publication:${run.id}:${candidateHash ?? `failure:${failure?.code ?? "invalid"}`}:${id}`,
        );
        const baseInput = {
          id,
          runId: run.id,
          repository: {
            owner: run.repositoryOwner,
            name: run.repositoryName,
            id: run.repositoryId,
          },
          toolCallId,
          candidate,
          candidateHash,
          baseRef: candidate?.baseRef ?? null,
          baseSha: candidate?.baseSha ?? null,
          branch: candidate?.branch ?? null,
          headSha: candidate?.headSha ?? null,
          idempotencyKey,
          publishable,
          issues,
          protectedPaths,
          failure,
          now: isoNow(this.now),
        };
        let record = await this.repo.create({ ...baseInput, state: "requested" }, client);
        record =
          (await this.repo.update(id, { state: "candidate_pending" }, client)) ?? record;
        if (candidate !== null && publishable) {
          record =
            (await this.repo.update(id, { state: "awaiting_approval", failure: null }, client)) ??
            record;
          await this.deps.audit.record(
            {
              actor: { type: "runner", login: `${run.repositoryOwner}/${run.repositoryName}` },
              runId: run.id,
              action: "publication_candidate_created",
              target: id,
              result: "success",
              details: {
                requestId: id,
                candidateHash,
                branch: candidate.branch,
                headSha: candidate.headSha,
                baseSha: candidate.baseSha,
                fileCount: candidate.diff.fileCount,
                additions: candidate.diff.additions,
                deletions: candidate.diff.deletions,
              },
            },
            client,
          );
          this.deps.metrics.inc("publication_candidates_total");
        } else {
          const effectiveFailure: PublicationFailure =
            failure ?? {
              code: "candidate_invalid",
              message: "Candidate is not publishable",
              retryable: false,
            };
          record =
            (await this.repo.update(
              id,
              { state: "failed", failure: effectiveFailure },
              client,
            )) ?? record;
          await this.deps.audit.record(
            {
              actor: { type: "runner", login: `${run.repositoryOwner}/${run.repositoryName}` },
              runId: run.id,
              action: "publication_candidate_failed",
              target: id,
              result: "failure",
              details: {
                requestId: id,
                code: effectiveFailure.code,
                ...(candidateHash !== null ? { candidateHash } : {}),
              },
            },
            client,
          );
          this.deps.metrics.inc("publication_failures_total");
        }
        createdId = record.id;
      });
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === "23505"
      ) {
        throw publicationError(
          "candidate_superseded",
          "An active publication already exists for this repository/branch/head",
          false,
        );
      }
      throw error;
    }
    if (superseded !== null) await this.sendRunnerUpdate(superseded);
    const existingOutcome = idempotentExisting as PublicationRequestRecord | null;
    if (existingOutcome !== null) {
      const snapshot = await this.repo.snapshotForRequest(existingOutcome.id);
      if (snapshot === null) throw publicationError("internal_error", "Publication snapshot missing");
      return { snapshot, created: false };
    }
    const newOutcomeId = createdId as string | null;
    if (newOutcomeId !== null) {
      this.notifyRunChanged(run.id);
      const snapshot = await this.repo.snapshotForRequest(newOutcomeId);
      if (snapshot === null) throw publicationError("internal_error", "Publication snapshot missing");
      return { snapshot, created: true };
    }
    throw publicationError("internal_error", "Publication candidate was not created");
  }

  private async checkFinishPrerequisites(
    runId: string,
    db: Queryable = this.deps.pool,
  ): Promise<PublicationFailure | null> {
    const record = await this.deps.orchestrationRepo.snapshot(runId, db);
    if (!record || record.supervisionPolicy === "legacy") {
      return { code: "workflow_incomplete", message: "Factory policy unavailable", retryable: false };
    }
    // Read fresh evidence even if the dialog was rendered earlier. Only durable
    // decisions can satisfy design and plan approval on initial factory runs.
    const projection = await this.deps.events.latestWorkflowProjection(runId, db);
    const evidence = deriveFactoryPolicyEvidenceFromProjection(
      projection && { ...projection, approvals: [] },
      {
        ...factoryBootstrapEvidence(record),
        durableApprovals: record.approvals,
        verificationException: record.verificationException !== null,
      },
    );
    const policy = record.supervisionPolicy;
    const missing = missingFactoryPrerequisites(factoryGatesFromEvidence(evidence, policy), policy);
    if (!missing.length) return null;
    return {
      code: "workflow_incomplete",
      message: `Finish blocked. Missing: ${missing.join(", ")}. Resolve these requirements before requesting finish again.`,
      retryable: false,
    };
  }

  private async independentApprover(
    runId: string, actor?: PublicationActor, db?: Queryable, publishing = false,
  ): Promise<boolean> {
    if (!actor?.id || (actor.role !== "approver" && actor.role !== "admin") ||
        (actor.type !== "operator" && (actor.type !== "dev-token" || this.deps.config.production))) return false;
    const initiator = await this.repo.feedbackInitiator(runId, db, publishing);
    return !!initiator && initiator !== actor.id;
  }

  // Derive update authority from the host, never just the uploaded candidate. A
  // missing predecessor or a resume must not select first-publication behavior.
  private async updatePrior(
    record: PublicationRequestRecord,
    db: Queryable = this.deps.pool,
  ): Promise<PublicationReceiptRecord | null> {
    const { runId, candidate } = record;
    const policy = await this.policyForRun(runId, db).catch((error: unknown) => {
      if (error instanceof FeedbackReservationError) {
        throw publicationError("candidate_superseded", "The prior PR receipt is unavailable");
      }
      throw error;
    });
    if (policy.hosted && !policy.publishAvailable) {
      throw publicationError("publication_disabled", policy.reason ?? "Hosted publication is unavailable");
    }
    const target = policy.followup;
    if (!target && !candidate?.followup) return null;
    if (!target || !candidate || !isDeepStrictEqual(candidate.followup, target) ||
        !record.publishable || !record.candidateHash || candidateHashOf(candidate) !== record.candidateHash ||
        candidate.runId !== runId || !isDeepStrictEqual(candidate.repository, record.repository) ||
        candidate.headSha !== record.headSha || candidate.headSha === target.priorHeadSha ||
        record.branch !== target.branch || record.baseRef !== target.baseRef || record.baseSha !== target.baseSha) {
      throw publicationError("candidate_changed", "Publication no longer matches the approved PR target");
    }
    const prior = await this.repo.findReceiptByRepositoryPrNumber(record.repository.id, target.prNumber, db);
    if (!prior || prior.receiptId !== target.publicationReceiptId || !isDeepStrictEqual(prior.repository, record.repository) ||
        (record.prNumber !== null && record.prNumber !== prior.prNumber) ||
        (record.prUrl !== null && record.prUrl !== prior.prUrl)) {
      throw publicationError("candidate_superseded", "The prior PR receipt is no longer current");
    }
    return prior;
  }

  private async validUpdateApproval(
    record: PublicationRequestRecord,
    client: PoolClient,
    binding?: { approval: FactoryApprovalRecord; command: DialogResponseCommand },
  ): Promise<boolean> {
    const id = binding?.approval.id ?? record.approvalRecordId;
    if (!id) return false;
    await this.repo.lockApproval(client, id);
    const latest = await this.deps.orchestrationRepo.findLatestFinishApproval(record.runId, client);
    if (!latest || latest.id !== id || latest.runId !== record.runId || latest.timedOut ||
        !latest.structuredApprovalId || !latest.dialogRequestId || !latest.toolCallId || latest.toolCallId !== record.toolCallId ||
        latest.outcome !== "approved" || !latest.approved || inferFinishOptionIdFromChoice(latest.selectedChoice) !== "push_pr" ||
        Date.parse(latest.recordedAt) < Date.parse(record.createdAt) ||
        !await this.independentApprover(record.runId, {
          type: latest.actorType, id: latest.actorId, role: latest.actorRole,
        }, client, binding === undefined)) return false;
    if (binding) {
      return record.approvalRecordId === null && record.approvalConsumedAt === null && record.approvedAt === null &&
        isDeepStrictEqual(latest, binding.approval) && binding.command.requestId === latest.dialogRequestId &&
        "value" in binding.command.response && binding.command.response.value === latest.selectedChoice &&
        latest.publicationRequestId === null && latest.candidateHash === null && latest.approvalConsumedAt === null;
    }
    return latest.publicationRequestId === record.id && latest.candidateHash === record.candidateHash &&
      latest.actorId === record.approvalActorId && latest.actorType === record.approvalActorType &&
      latest.actorLogin === record.approvalActorLogin && latest.actorRole === record.approvalActorRole &&
      latest.selectedChoice === record.approvalSelectedChoice && record.approvedAt !== null &&
      latest.approvalConsumedAt === record.approvalConsumedAt &&
      (record.state === "approved" ? record.approvalConsumedAt === null : record.approvalConsumedAt !== null);
  }

  async validateOperatorDialogBinding(
    runId: string,
    projection: WorkflowProjectionSnapshot | null,
    command: DialogResponseCommand,
    actor?: PublicationActor,
  ): Promise<PublicationBindingCheck> {
    const approval = projection?.approvals.find(
      (candidate) => candidate.dialogRequestId === command.requestId,
    );
    if (!approval || approval.kind !== "finish") return { ok: true };
    const response = command.response;
    if ("cancelled" in response || ("confirmed" in response && !response.confirmed)) return { ok: true };
    const choice = "value" in response
      ? approval.choices.find((candidate) => candidate.label === response.value)
      : undefined;
    const option = inferFinishOptionIdFromChoice(choice?.label ?? null);
    const pushPrSelected = choice?.approved === true && option === "push_pr";
    const hasBinding =
      command.publicationRequestId !== undefined || command.candidateHash !== undefined;
    if (!pushPrSelected && hasBinding) {
      return {
        ok: false,
        code: "PUBLICATION_UNAVAILABLE",
        message: "Publication binding is only valid for an explicit push_pr finish selection",
      };
    }
    // A keep_branch selection also completes a finish gate. Leave negative
    // choices and ordinary feedback available even when the evidence changed.
    if ("value" in response && !choice?.approved && option !== "keep_branch") return { ok: true };
    const policy = await this.policyForRun(runId).catch(() => null);
    if (!policy) {
      return { ok: false, code: "PUBLICATION_UNAVAILABLE", message: "Cannot verify the current publication policy" };
    }
    if (!policy.hosted) {
      // Legacy/manual runs are not enrolled in hosted publication and keep the
      // pre-Plan-2 unbound finish flow.
      if (hasBinding) {
        return {
          ok: false,
          code: "PUBLICATION_UNAVAILABLE",
          message: "Hosted publication candidate binding is not available for this run",
        };
      }
      return { ok: true };
    }
    const failure = await this.checkFinishPrerequisites(runId);
    if (failure) return { ok: false, code: "PUBLICATION_UNAVAILABLE", message: failure.message };
    if (!pushPrSelected) return { ok: true };
    if (!policy.publishAvailable) {
      return {
        ok: false,
        code: "PUBLICATION_UNAVAILABLE",
        message: policy.reason ?? "Publishing is not available for this run",
      };
    }
    if (policy.followup && !await this.independentApprover(runId, actor)) {
      return { ok: false, code: "PUBLICATION_UNAVAILABLE", message: "PR updates require an independent human approver" };
    }
    const active = await this.repo.findActiveByRunId(runId);
    if (
      active === null ||
      active.state !== "awaiting_approval" ||
      !isDeepStrictEqual(active.candidate?.followup, policy.followup) ||
      (policy.followup && (!active.toolCallId || active.toolCallId !== approval.toolCallId ||
        !await this.updatePrior(active).catch(() => null))) ||
      !active.publishable ||
      active.candidateHash === null
    ) {
      return {
        ok: false,
        code: "PUBLICATION_UNAVAILABLE",
        message: "No publishable candidate is awaiting candidate-bound approval",
      };
    }
    if (
      command.publicationRequestId !== active.id ||
      command.candidateHash !== active.candidateHash
    ) {
      return {
        ok: false,
        code: "PUBLICATION_UNAVAILABLE",
        message:
          "Displayed publication candidate no longer matches the active candidate; refresh and re-approve",
      };
    }
    return { ok: true };
  }

  async handleApprovalDecision(
    runId: string,
    approval: FactoryApprovalRecord,
    command: DialogResponseCommand | null,
  ): Promise<void> {
    if (approval.kind !== "finish") return;
    const pushPrApproved =
      approval.outcome === "approved" &&
      approval.approved &&
      inferFinishOptionIdFromChoice(approval.selectedChoice) === "push_pr";
    if (!pushPrApproved) {
      const code: PublicationFailureCode =
        approval.outcome === "cancelled"
          ? "approval_cancelled"
          : approval.outcome === "expired"
            ? "approval_expired"
            : approval.outcome === "declined"
              ? "approval_declined"
              : "non_approval";
      await this.revokeActiveForNonApproval(
        runId,
        code,
        "Finish approval did not explicitly select push_pr for the exact candidate",
      );
      return;
    }
    const now = isoNow(this.now);
    let updatedRecord: PublicationRequestRecord | null = null;
    await withTransaction(this.deps.pool, async (client) => {
      await this.repo.lockRun(client, runId);
      const active = await this.repo.lockActiveByRunId(client, runId);
      if (active === null) return;
      const prior = await this.updatePrior(active, client);
      if (active.state === "approved" || active.state === "uploading") {
        if (
          active.approvalRecordId === approval.id &&
          active.candidateHash !== null &&
          command?.publicationRequestId === active.id &&
          command?.candidateHash === active.candidateHash &&
          (!prior || await this.validUpdateApproval(active, client))
        ) {
          updatedRecord = active;
          return;
        }
      }
      const approvalReused =
        (approval.approvalConsumedAt !== undefined &&
          approval.approvalConsumedAt !== null) ||
        (approval.publicationRequestId !== undefined &&
          approval.publicationRequestId !== null &&
          approval.publicationRequestId !== active.id) ||
        (approval.candidateHash !== undefined &&
          approval.candidateHash !== null &&
          approval.candidateHash !== active.candidateHash);
      const bindingMatches =
        command !== null &&
        command.publicationRequestId === active.id &&
        active.candidateHash !== null &&
        command.candidateHash === active.candidateHash;
      const roleAllowed = approval.actorRole === "approver" || approval.actorRole === "admin";
      const validBinding =
        active.state === "awaiting_approval" &&
        active.publishable &&
        bindingMatches &&
        roleAllowed &&
        !approvalReused &&
        (!prior || await this.validUpdateApproval(active, client, { approval, command }));
      const failure: PublicationFailure | null = validBinding
        ? await this.checkFinishPrerequisites(runId, client)
        : {
            code: approvalReused ? "approval_consumed" : "approval_mismatch",
            message: approvalReused
              ? "Finish approval was already consumed or bound to a different publication request/candidate"
              : "Finish push_pr approval was not bound to the exact awaiting candidate/request or an authorized approver",
            retryable: false,
          };
      if (failure) {
        const failed = await this.repo.update(
          active.id,
          { state: "failed", failure, leaseOwner: null, leaseExpiresAt: null },
          client,
        );
        await this.deps.audit.record(
          {
            actor: { type: "system", login: "publication" },
            runId,
            action: "publication_approval_rejected",
            target: active.id,
            result: "denied",
            details: { code: failure.code, approvalRecordId: approval.id },
          },
          client,
        );
        this.deps.metrics.inc("publication_failures_total");
        updatedRecord = failed;
        return;
      }
      const approved = await this.repo.update(
        active.id,
        {
          state: "approved",
          failure: null,
          approvalRecordId: approval.id,
          approvalActorType: approval.actorType,
          approvalActorId: approval.actorId,
          approvalActorLogin: approval.actorLogin,
          approvalActorRole: approval.actorRole,
          approvalSelectedChoice: approval.selectedChoice,
          approvedAt: now,
          approvalConsumedAt: null,
          leaseOwner: null,
          leaseExpiresAt: null,
        },
        client,
      );
      if (active.candidateHash !== null) {
        await this.repo.bindApprovalRecord(
          approval.id,
          active.id,
          active.candidateHash,
          client,
        );
      }
      await this.deps.audit.record(
        {
          actor: {
            type: approval.actorType === "dev-token" ? "operator" : (approval.actorType ?? "operator"),
            id: approval.actorId,
            login: approval.actorLogin,
          },
          runId,
          action: "publication_approved",
          target: active.id,
          result: "success",
          details: {
            requestId: active.id,
            candidateHash: active.candidateHash,
            approvalRecordId: approval.id,
            actorRole: approval.actorRole,
            selectedChoice: approval.selectedChoice,
          },
        },
        client,
      );
      this.deps.metrics.inc("publication_approvals_total");
      updatedRecord = approved;
    });
    if (updatedRecord !== null) {
      await this.sendRunnerUpdate(updatedRecord);
      this.notifyRunChanged(runId);
    }
  }

  async onApprovalReport(
    runId: string,
    kind: "design" | "plan" | "finish" | "security_sensitive",
    outcome: string,
    _approved: boolean,
    _selectedChoice: string | null,
  ): Promise<void> {
    if (kind !== "finish") return;
    if (outcome === "pending") return;
    if (outcome === "approved") {
      // Agent-reported approval is never approval by itself; publication approval is
      // only granted from an observed host-recorded dialog response decision.
      return;
    }
    const code: PublicationFailureCode =
      outcome === "cancelled"
        ? "approval_cancelled"
        : outcome === "expired"
          ? "approval_expired"
          : outcome === "declined"
            ? "approval_declined"
            : "non_approval";
    await this.revokeActiveForNonApproval(
      runId,
      code,
      "Finish approval resolved without an explicit push_pr approval for the candidate",
    );
  }

  async onDialogCancelledOrExpired(
    runId: string,
    resolution: "cancelled" | "expired",
  ): Promise<void> {
    await this.revokeActiveForNonApproval(
      runId,
      resolution === "expired" ? "approval_expired" : "approval_cancelled",
      `Finish approval dialog ${resolution}; publication candidate was not approved`,
    );
  }

  async revokeActiveForNonApproval(
    runId: string,
    code: PublicationFailureCode,
    message: string,
    prePushOnly = false,
  ): Promise<void> {
    const failure: PublicationFailure = {
      code,
      message: this.deps.redactor.redactText(message, PUBLICATION_LIMITS.maxErrorMessageChars),
      retryable: false,
    };
    let updated: PublicationRequestRecord | null = null;
    await withTransaction(this.deps.pool, async (client) => {
      const active = await this.repo.lockActiveByRunId(client, runId);
      if (active === null) return;
      if (active.state === "verified") return;
      if (prePushOnly && ["publishing", "pushed", "pr_created"].includes(active.state)) return;
      updated = await this.repo.update(
        active.id,
        { state: "cancelled", failure, leaseOwner: null, leaseExpiresAt: null },
        client,
      );
      await this.deps.audit.record(
        {
          actor: { type: "system", login: "publication" },
          runId,
          action: "publication_cancelled",
          target: active.id,
          result: "failure",
          details: { requestId: active.id, code, state: active.state },
        },
        client,
      );
      this.deps.metrics.inc("publication_cancellations_total");
    });
    const cancelledOutcome = updated as PublicationRequestRecord | null;
    if (cancelledOutcome !== null) {
      await this.sendRunnerUpdate(cancelledOutcome);
      this.notifyRunChanged(cancelledOutcome.runId);
    }
  }

  async cancelActiveForRun(
    runId: string,
    code: PublicationFailureCode,
    message: string,
  ): Promise<void> {
    await this.revokeActiveForNonApproval(runId, code, message);
  }

  async storeBundle(
    run: RunRecord,
    requestId: string,
    rawUpload: unknown,
  ): Promise<{ snapshot: PublicationSnapshot; idempotent: boolean }> {
    if (this.deps.artifactStore === null) {
      throw publicationError(
        "publication_not_configured",
        "Encrypted artifact store is not configured",
        false,
      );
    }
    const parsedUpload = PublicationBundleUploadSchema.safeParse(rawUpload);
    if (!parsedUpload.success) {
      throw publicationError("bundle_invalid", "Publication bundle upload is invalid", false);
    }
    const upload = parsedUpload.data;
    if (
      !/^[A-Za-z0-9+/]+={0,2}$/.test(upload.bundle.data) ||
      upload.bundle.bytes <= 0 ||
      upload.bundle.bytes > PUBLICATION_LIMITS.maxBundleBytes
    ) {
      throw publicationError("bundle_invalid", "Publication bundle payload is invalid or too large", false);
    }
    let decoded: Buffer;
    try {
      decoded = Buffer.from(upload.bundle.data, "base64");
    } catch {
      throw publicationError("bundle_invalid", "Publication bundle payload is not valid base64", false);
    }
    if (
      decoded.byteLength !== upload.bundle.bytes ||
      decoded.byteLength > PUBLICATION_LIMITS.maxBundleBytes ||
      hashHex(decoded) !== upload.bundle.sha256
    ) {
      throw publicationError("bundle_corrupt", "Publication bundle bytes do not match its manifest", false);
    }
    const uploadCandidate = upload.candidate;
    const uploadCandidateHash = candidateHashOf(uploadCandidate);
    const storageKey = `publications/${requestId}/candidate.bundle`;
    let storedBlob = false;
    let toThrow: PublicationError | null = null;
    let result: { snapshot: PublicationSnapshot; idempotent: boolean } | null = null;
    let updatedRecord: PublicationRequestRecord | null = null;
    await withTransaction(this.deps.pool, async (client) => {
      const lockedRun = await this.repo.lockRun(client, run.id);
      const record = await this.repo.lockById(client, requestId);
      if (record === null) {
        toThrow = publicationError("bundle_invalid", "Publication request was not found", false);
        return;
      }
      if (record.runId !== run.id) {
        toThrow = publicationError("bundle_conflict", "Publication request belongs to another run", false);
        return;
      }
      if (!lockedRun?.active || (lockedRun.stopped && !record.candidate?.followup)) {
        toThrow = publicationError("run_not_active", "Run is not active", false);
        return;
      }
      if (
        (run.resumeFromCheckpointId !== null && record.state === "verified") ||
        await this.feedback.isFollowupResume(run.id, client)
      ) {
        toThrow = publicationError(
          "checkpoint_resume",
          "Checkpoint resume never replays publication",
          false,
        );
        return;
      }
      const existingArtifact = await this.repo.findArtifact(record.id, "candidate.bundle", client);
      if (existingArtifact !== null) {
        if (
          record.candidateHash === uploadCandidateHash &&
          existingArtifact.bytes === decoded.byteLength &&
          existingArtifact.sha256 === upload.bundle.sha256
        ) {
          const receipt = await this.repo.findReceiptByRequestId(record.id, client);
          result = {
            snapshot: toPublicationSnapshot(record, existingArtifact, receipt),
            idempotent: true,
          };
          return;
        }
        toThrow = publicationError(
          "bundle_conflict",
          "A different publication bundle was already stored for this request",
          false,
        );
        return;
      }
      if (record.candidateHash === null || record.candidate === null) {
        toThrow = publicationError("approval_missing", "Publication request has no approved candidate", false);
        return;
      }
      const target = await this.feedback.targetForRun(run.id, client);
      if (uploadCandidateHash !== record.candidateHash || !isDeepStrictEqual(uploadCandidate.followup, target ?? undefined)) {
        const failure: PublicationFailure = {
          code: "candidate_changed",
          message: "Uploaded candidate no longer matches the approved candidate or PR target",
          retryable: false,
        };
        if (
          record.state === "approved" ||
          record.state === "awaiting_approval" ||
          record.state === "uploading"
        ) {
          updatedRecord = await this.repo.update(
            record.id,
            { state: "failed", failure, leaseOwner: null, leaseExpiresAt: null },
            client,
          );
          await this.deps.audit.record(
            {
              actor: { type: "system", login: "publication" },
              runId: run.id,
              action: "publication_failed",
              target: record.id,
              result: "failure",
              details: { requestId: record.id, code: failure.code },
            },
            client,
          );
        }
        toThrow = publicationError("candidate_changed", failure.message, false);
        return;
      }
      if (record.state === "awaiting_approval" || record.state === "candidate_pending" || record.state === "requested") {
        toThrow = publicationError(
          "approval_missing",
          "Publication bundle cannot be uploaded before candidate-bound approval",
          false,
        );
        return;
      }
      if (record.state !== "approved") {
        toThrow = publicationError(
          "bundle_conflict",
          `Publication request is not awaiting a bundle in state ${record.state}`,
          false,
        );
        return;
      }
      if (!record.publishable || record.protectedPaths.length > 0 || uploadCandidate.cleanTree !== true) {
        toThrow = publicationError(
          "protected_path",
          "Approved candidate is not publishable",
          false,
        );
        return;
      }
      if (await this.updatePrior(record, client) && !await this.validUpdateApproval(record, client)) {
        throw publicationError("approval_mismatch", "A fresh independent approval of this PR update is required");
      }
      const nowIso = isoNow(this.now);
      try {
        const stored = await this.deps.artifactStore!.put(storageKey, decoded);
        if (stored.bytes !== decoded.byteLength || stored.sha256 !== upload.bundle.sha256) {
          throw new Error("Stored bundle hash mismatch");
        }
        storedBlob = true;
        const artifact = await this.repo.insertArtifact(
          {
            publicationRequestId: record.id,
            name: "candidate.bundle",
            bytes: stored.bytes,
            sha256: stored.sha256,
            storageKey,
          },
          client,
        );
        updatedRecord = await this.repo.update(
          record.id,
          {
            state: "uploading",
            failure: null,
            approvalConsumedAt: nowIso,
            leaseOwner: null,
            leaseExpiresAt: null,
          },
          client,
        );
        if (record.approvalRecordId !== null) {
          await this.repo.markApprovalConsumed(record.approvalRecordId, nowIso, client);
        }
        const receipt = await this.repo.findReceiptByRequestId(record.id, client);
        result = {
          snapshot: toPublicationSnapshot(updatedRecord ?? record, artifact, receipt),
          idempotent: false,
        };
        await this.deps.audit.record(
          {
            actor: {
              type: "runner",
              login: `${run.repositoryOwner}/${run.repositoryName}`,
            },
            runId: run.id,
            action: "publication_bundle_uploaded",
            target: record.id,
            result: "success",
            details: {
              requestId: record.id,
              candidateHash: record.candidateHash,
              bytes: stored.bytes,
              sha256: stored.sha256,
            },
          },
          client,
        );
        this.deps.metrics.inc("publication_bundles_uploaded_total");
        this.deps.metrics.inc("publication_bundle_bytes_total", stored.bytes);
      } catch (error) {
        toThrow = publicationError(
          "internal_error",
          "Encrypted publication bundle storage failed",
          true,
        );
        void error;
      }
    });
    if (storedBlob && toThrow !== null) {
      await this.deps.artifactStore.deletePrefix(`publications/${requestId}`).catch(() => undefined);
    }
    if (toThrow !== null) {
      throw toThrow;
    }
    if (result === null) {
      throw publicationError("internal_error", "Publication bundle upload produced no result");
    }
    const uploadOutcome = updatedRecord as PublicationRequestRecord | null;
    if (uploadOutcome !== null) {
      await this.sendRunnerUpdate(uploadOutcome);
      this.notifyRunChanged(uploadOutcome.runId);
      void this.kick();
    }
    return result;
  }

  async reportRunnerFailure(
    run: RunRecord,
    requestId: string,
    rawFailure: unknown,
  ): Promise<PublicationSnapshot> {
    const parsed = PublicationRunnerFailureSchema.safeParse(rawFailure);
    if (!parsed.success) {
      throw publicationError("candidate_invalid", "Publication failure report is invalid", false);
    }
    const failure = redactFailure(this.deps.redactor, parsed.data as PublicationFailure);
    let updated: PublicationRequestRecord | null = null;
    await withTransaction(this.deps.pool, async (client) => {
      const record = await this.repo.lockById(client, requestId);
      if (record === null || record.runId !== run.id) {
        throw publicationError("bundle_invalid", "Publication request was not found", false);
      }
      if (record.state === "verified" || record.state === "failed" || record.state === "cancelled") {
        updated = record;
        return;
      }
      if (
        record.state === "publishing" ||
        record.state === "pushed" ||
        record.state === "pr_created"
      ) {
        throw publicationError(
          "candidate_superseded",
          "Publication side effects already started; runner failure report cannot change it",
          false,
        );
      }
      updated = await this.repo.update(
        record.id,
        { state: "failed", failure, leaseOwner: null, leaseExpiresAt: null },
        client,
      );
      await this.deps.audit.record(
        {
          actor: { type: "runner", login: `${run.repositoryOwner}/${run.repositoryName}` },
          runId: run.id,
          action: "publication_failed",
          target: record.id,
          result: "failure",
          details: { requestId: record.id, code: failure.code },
        },
        client,
      );
      this.deps.metrics.inc("publication_failures_total");
    });
    const failureOutcome = updated as PublicationRequestRecord | null;
    if (failureOutcome !== null) {
      await this.sendRunnerUpdate(failureOutcome);
      this.notifyRunChanged(failureOutcome.runId);
    }
    const snapshot = await this.repo.snapshotForRequest(requestId);
    if (snapshot === null) throw publicationError("internal_error", "Publication snapshot missing");
    return snapshot;
  }

  async onRunnerRegistered(runId: string): Promise<void> {
    const latest = await this.repo.findLatestByRunId(runId).catch(() => null);
    if (latest !== null) {
      await this.sendRunnerUpdate(latest);
    }
  }

  async onRunnerOffline(runId: string): Promise<void> {
    const { rows } = await this.deps.pool.query<{ status: string }>(
      "SELECT status FROM runs WHERE id=$1 AND ended_at IS NOT NULL AND parent_run_id IS NOT NULL", [runId],
    );
    const run = rows[0];
    if (!run) return;
    await this.revokeActiveForNonApproval(
      runId, run.status === "cancelled" ? "run_cancelled" : "run_not_active",
      "Follow-up finalized before publication", true,
    );
  }

  async reconcile(): Promise<void> {
    for (const runId of await this.repo.strandedFollowups().catch(() => [])) {
      await this.onRunnerOffline(runId).catch(() => undefined);
    }
    const awaiting = await this.repo.listAwaitingUpload(50).catch(() => []);
    for (const record of awaiting) {
      const connection = this.deps.registry.getRunner(record.runId);
      if (connection !== undefined) {
        await this.sendRunnerUpdate(record, connection).catch(() => undefined);
      }
    }
    await this.drain().catch(() => undefined);
  }

  kick(): Promise<void> {
    if (this.closing) return Promise.resolve();
    const scheduled = Promise.resolve().then(() => this.drain());
    return scheduled.catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closing = true;
    const active = this.drainPromise;
    if (active !== null) {
      await Promise.race([
        active.catch(() => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2_000);
          timer.unref?.();
        }),
      ]);
    }
  }

  async drain(): Promise<void> {
    if (this.drainPromise !== null) return this.drainPromise;
    this.drainPromise = (async () => {
      const concurrency = this.deps.config.publisherConcurrency;
      for (;;) {
        while (this.activeJobs.size < concurrency && !this.closing) {
          const claimed = await withTransaction(this.deps.pool, (client) =>
            this.repo.claimNext(
              `publisher-${randomUUID()}`,
              {
                now: isoNow(this.now),
                leaseExpiresAt: new Date(this.now() + this.deps.config.publisherLeaseMs).toISOString(),
                maxAttempts: this.deps.config.publisherMaxAttempts,
                inProgressIds: [...this.activeJobs.keys()],
              },
              client,
            ),
          ).catch(() => null);
          if (claimed === null) break;
          const job = this.processClaimed(claimed)
            .catch(() => undefined)
            .finally(() => {
              this.activeJobs.delete(claimed.record.id);
            });
          this.activeJobs.set(claimed.record.id, job);
        }
        if (this.activeJobs.size === 0) break;
        await Promise.race(this.activeJobs.values());
        if (this.closing) {
          await Promise.allSettled(this.activeJobs.values());
          break;
        }
      }
    })().finally(() => {
      this.drainPromise = null;
    });
    return this.drainPromise;
  }

  private async checkUpdateClaim(
    record: PublicationRequestRecord,
    client: PoolClient,
    prior?: PublicationReceiptRecord,
  ): Promise<PublicationReceiptRecord | null> {
    const current = await this.updatePrior(record, client);
    if (prior && (current?.receiptId !== prior.receiptId || current.prUrl !== prior.prUrl)) {
      throw publicationError("candidate_superseded", "Verified PR predecessor changed during publication");
    }
    if (!current) return null;
    if (!await this.validUpdateApproval(record, client)) {
      throw publicationError("approval_mismatch", "PR update approval or predecessor no longer matches");
    }
    const failure = await this.checkFinishPrerequisites(record.runId, client);
    if (failure) throw publicationError(failure.code, failure.message);
    return current;
  }

  private async transitionWithLease(
    record: PublicationRequestRecord,
    patch: Parameters<PublicationRepository["update"]>[1],
    beforeWrite?: { prior: PublicationReceiptRecord | null },
  ): Promise<PublicationRequestRecord> {
    const updated = await withTransaction(this.deps.pool, async (client) => {
      if (beforeWrite && !(await this.repo.lockRun(client, record.runId))?.active) {
        throw publicationError("run_not_active", "Run is no longer active");
      }
      const current = await this.repo.lockById(client, record.id);
      if (current === null || current.runId !== record.runId || current.leaseOwner !== record.leaseOwner || current.state !== record.state ||
          current.candidateHash !== record.candidateHash) {
        throw publicationError(
          "candidate_superseded",
          "Publication state changed concurrently or was cancelled",
          false,
        );
      }
      if (beforeWrite?.prior) await this.checkUpdateClaim(current, client, beforeWrite.prior);
      return this.repo.update(record.id, patch, client);
    });
    if (updated === null) {
      throw publicationError("internal_error", "Publication transition returned no row");
    }
    return updated;
  }

  // Offline failure is final. Inspect the exact in-flight update without
  // authorizing a write or converting the observation into a late receipt.
  private async offlineFailure(record: PublicationRequestRecord): Promise<PublicationFailure | null> {
    const publisher = this.publisher;
    if (!publisher || !record.candidate?.followup || !record.approvalConsumedAt ||
        !["publishing", "pushed", "pr_created"].includes(record.state)) return null;
    const run = await this.deps.runs.findById(record.runId);
    if (!run?.endedAt || run.result?.reason !== "runner_unreachable") return null;
    const prior = await this.updatePrior(record);
    if (!prior) return null;
    const { token } = await publisher.resolveRepositoryAccess(record);
    const head = await publisher.queryRemoteBranchForRequest(record, token);
    if (head === prior.headSha) {
      return { code: "push_failed", message: "Prior head observed after offline finalization", retryable: false };
    }
    if (head !== record.headSha) {
      return { code: "remote_head_advanced", message: "PR branch is missing or has moved", retryable: false };
    }
    await publisher.verifyPullRequest(record, prior.prNumber, token, prior.prUrl);
    return {
      code: "run_not_active", retryable: false,
      message: "Approved update observed after offline finalization; manual reconciliation required",
    };
  }

  private async processClaimed({ record: claimed, mode }: PublicationClaim): Promise<void> {
    const startedAt = this.now();
    const publisher = this.publisher;
    const store = this.deps.artifactStore;
    const readOnly = mode === "read_only";
    try {
      if (mode === "inactive") {
        await this.revokeActiveForNonApproval(claimed.runId, "run_not_active", "Run is no longer active");
        return;
      }
      if (publisher === null || store === null) {
        throw publicationError("publication_not_configured", "Publisher is not configured", false);
      }
      const prior = await withTransaction(this.deps.pool, async (client) => {
        await this.repo.lockRun(client, claimed.runId);
        return this.checkUpdateClaim(claimed, client);
      });
      if (readOnly && (claimed.state === "uploading" || !claimed.publishable ||
          !claimed.approvalRecordId || !claimed.approvalConsumedAt || !claimed.candidate ||
          claimed.candidateHash !== candidateHashOf(claimed.candidate))) {
        throw publicationError("lease_expired", "Read-only recovery requires a previously approved publication attempt");
      }
      // Recheck a queued bundle before first access. An uncertain push or PR
      // creation must still be reconciled against GitHub during recovery.
      if (!prior && claimed.state === "uploading") {
        const failure = await this.checkFinishPrerequisites(claimed.runId);
        if (failure) throw publicationError(failure.code, failure.message, false);
      }
      const access = await publisher.resolveRepositoryAccess(claimed);
      let record: PublicationRequestRecord = claimed;
      const beforeWrite = async (operation: "push" | "create_pr"): Promise<void> => {
        if (readOnly || (prior && operation === "create_pr")) {
          throw publicationError("lease_expired", "Publication write is unavailable");
        }
        record = await this.transitionWithLease(record, {
          state: operation === "push" ? "publishing" : "pushed",
          failure: null,
          leaseOwner: claimed.leaseOwner,
          leaseExpiresAt: new Date(this.now() + this.deps.config.publisherLeaseMs).toISOString(),
        }, { prior });
      };
      if (readOnly && !prior && record.state !== "pr_created") {
        const head = await publisher.queryRemoteBranchForRequest(record, access.token);
        const existing = head && head === record.headSha ? await publisher.findExistingPullRequest(record) : null;
        if (!existing) throw publicationError("lease_expired", "Read-only recovery found no matching open pull request");
        record = await this.transitionWithLease(record, {
          state: "pr_created", prNumber: existing.number, prUrl: existing.url, failure: null,
          leaseOwner: claimed.leaseOwner,
          leaseExpiresAt: new Date(this.now() + this.deps.config.publisherLeaseMs).toISOString(),
        });
      }
      if (!readOnly && (record.state === "uploading" || record.state === "publishing")) {
        const artifact = await this.repo.findArtifact(record.id, "candidate.bundle");
        if (artifact === null) {
          throw publicationError("bundle_missing", "Publication bundle artifact is missing", false);
        }
        await publisher.validateAndPush(record, artifact, access.token, {
          onBeforePush: () => beforeWrite("push"), ...(prior ? { priorPrUrl: prior.prUrl } : {}),
        });
        record = await this.transitionWithLease(record, {
          state: "pushed",
          failure: null,
          leaseOwner: claimed.leaseOwner,
          leaseExpiresAt: new Date(
            this.now() + this.deps.config.publisherLeaseMs,
          ).toISOString(),
        });
        if (record.state === "pushed") {
          await this.deps.audit.recordBestEffort({
            actor: { type: "system", login: "publisher" },
            runId: record.runId,
            action: "publication_pushed",
            target: record.id,
            result: "success",
            details: {
              requestId: record.id,
              candidateHash: record.candidateHash,
              branch: record.branch,
              headSha: record.headSha,
            },
          });
          this.deps.metrics.inc("publication_pushes_total");
        }
      }
      if (!readOnly && !prior && record.state === "pushed") {
        const candidate = record.candidate;
        if (candidate === null) {
          throw publicationError("candidate_invalid", "Publication request has no approved candidate");
        }
        let remoteHead = await publisher.queryRemoteBranchForRequest(record, access.token);
        if (remoteHead === null) {
          const artifact = await this.repo.findArtifact(record.id, "candidate.bundle");
          if (artifact === null) {
            throw publicationError("bundle_missing", "Publication bundle artifact is missing", false);
          }
          await publisher.validateAndPush(record, artifact, access.token, { onBeforePush: () => beforeWrite("push") });
          record = await this.transitionWithLease(record, {
            state: "pushed",
            failure: null,
            leaseOwner: claimed.leaseOwner,
            leaseExpiresAt: new Date(
              this.now() + this.deps.config.publisherLeaseMs,
            ).toISOString(),
          });
          remoteHead = candidate.headSha;
        }
        if (remoteHead !== candidate.headSha) {
          throw publicationError(
            "remote_conflict",
            "Remote publication branch head does not match the approved candidate",
            false,
          );
        }
        const prResult = await publisher.findOrCreatePullRequest(record, () => beforeWrite("create_pr"));
        record = await this.transitionWithLease(record, {
          state: "pr_created",
          prNumber: prResult.pr.number,
          prUrl: prResult.pr.url,
          failure: null,
          leaseOwner: claimed.leaseOwner,
          leaseExpiresAt: new Date(
            this.now() + this.deps.config.publisherLeaseMs,
          ).toISOString(),
        });
        if (record.state === "pr_created") {
          await this.deps.audit.recordBestEffort({
            actor: { type: "system", login: "publisher" },
            runId: record.runId,
            action: prResult.reused ? "publication_pr_reused" : "publication_pr_created",
            target: record.id,
            result: "success",
            details: {
              requestId: record.id,
              prNumber: prResult.pr.number,
              prUrl: prResult.pr.url,
            },
          });
          this.deps.metrics.inc(
            prResult.reused ? "publication_prs_reused_total" : "publication_prs_created_total",
          );
        }
      }
      // An update goes directly from pushed to verification. Even after restart
      // there is no branch recreation or find/create-PR step for a child.
      if (record.state === "pr_created" || (prior && (record.state === "pushed" || record.state === "publishing"))) {
        const prNumber = prior?.prNumber ?? record.prNumber;
        if (prNumber === null) {
          throw publicationError(
            "pr_verification_failed",
            "Publication request has no pull request number to verify",
            false,
          );
        }
        if (prior) {
          const head = await publisher.queryRemoteBranchForRequest(record, access.token);
          if (record.state === "publishing" && !record.failure && head === prior.headSha) {
            throw publicationError("push_failed", "Prior head observed after interrupted push; fresh approval required");
          }
          if (head !== record.headSha) {
            throw publicationError("remote_head_advanced", "Updated PR branch is missing or has moved");
          }
          if (readOnly) {
            const artifact = await this.repo.findArtifact(record.id, "candidate.bundle");
            if (!artifact) throw publicationError("bundle_missing", "Missing PR update bundle during recovery");
            await publisher.revalidateBundle(record, artifact, access.token);
          }
        }
        const verified = await publisher.verifyPullRequest(record, prNumber, access.token, prior?.prUrl);
        const verifiedAt = isoNow(this.now);
        let persisted: PublicationRequestRecord | null = null;
        await withTransaction(this.deps.pool, async (client) => {
          const run = await this.repo.lockRun(client, record.runId);
          if (!run?.active && !(run?.offline && !prior)) {
            throw publicationError("run_not_active", "Run is no longer active");
          }
          const locked = await this.repo.lockById(client, record.id);
          if (locked === null || locked.runId !== record.runId || locked.state !== record.state || locked.leaseOwner !== claimed.leaseOwner ||
              (prior?.prNumber ?? locked.prNumber) !== verified.number || locked.candidateHash !== claimed.candidateHash) {
            throw publicationError(
              "candidate_superseded",
              "Publication request changed before verification could be persisted",
              false,
            );
          }
          if (prior) await this.checkUpdateClaim(locked, client, prior);
          let receipt = await this.repo.findReceiptByRequestId(locked.id, client);
          if (receipt === null) {
            receipt = await this.repo.insertReceipt(
              {
                requestId: locked.id,
                previousReceiptId: prior?.receiptId ?? null,
                runId: locked.runId,
                repository: locked.repository,
                baseRef: locked.baseRef ?? "",
                baseSha: locked.baseSha ?? "",
                branch: locked.branch ?? "",
                headSha: locked.headSha ?? "",
                candidateHash: locked.candidateHash ?? "",
                idempotencyKey: locked.idempotencyKey,
                prNumber: verified.number,
                prUrl: verified.url,
                verifiedAt,
              },
              client,
            );
          }
          persisted = await this.repo.update(
            locked.id,
            {
              state: "verified",
              failure: null,
              prNumber: verified.number,
              prUrl: verified.url,
              leaseOwner: null,
              leaseExpiresAt: null,
            },
            client,
          );
          const pullRequest: RunPullRequestRef = {
            url: verified.url,
            number: verified.number,
            verified: true,
            source: "verified",
            receiptId: receipt.receiptId,
          };
          await client.query(
            "UPDATE runs SET pull_request = $2::jsonb, updated_at = now() WHERE id = $1 AND ended_at IS NULL",
            [locked.runId, JSON.stringify(pullRequest)],
          );
          await this.deps.audit.record(
            {
              actor: { type: "system", login: "publisher" },
              runId: locked.runId,
              action: "publication_verified",
              target: locked.id,
              result: "success",
              details: {
                requestId: locked.id,
                receiptId: receipt.receiptId,
                candidateHash: locked.candidateHash,
                prNumber: verified.number,
                prUrl: verified.url,
                verificationSource: "github_api",
              },
            },
            client,
          );
          this.deps.metrics.inc("publications_verified_total");
        });
        const verifiedOutcome = persisted as PublicationRequestRecord | null;
        if (verifiedOutcome !== null) {
          await this.sendRunnerUpdate(verifiedOutcome);
          this.notifyRunChanged(verifiedOutcome.runId);
        }
      }
    } catch (error) {
      const current = await this.repo.findById(claimed.id).catch(() => null);
      if (
        current === null || current.leaseOwner !== claimed.leaseOwner ||
        current.state === "verified" ||
        current.state === "failed" ||
        current.state === "cancelled"
      ) {
        return;
      }
      const offline = await this.offlineFailure(current).catch(toPublicationFailure);
      const failure = redactFailure(this.deps.redactor, offline ?? toPublicationFailure(error));
      const attempts = current.publisherAttempts;
      // An ambiguous write gets a read-only inspection even on the last attempt.
      // A completed inspection never reschedules itself. Only a crash or failure
      // to persist the disposition leaves the lease for expiry and reclamation.
      const uncertainUpdate = current.candidate?.followup && current.state !== "uploading";
      const canRetry = mode === "publish" && failure.retryable &&
        (attempts < this.deps.config.publisherMaxAttempts || uncertainUpdate);
      if (!canRetry) failure.retryable = false;
      if (canRetry) {
        const updated = await this.transitionWithLease(current, {
          failure, leaseOwner: null, leaseExpiresAt: null,
        }).catch(() => null);
        this.deps.metrics.inc("publication_retries_total");
        const retryOutcome = updated as PublicationRequestRecord | null;
        if (retryOutcome !== null) {
          await this.sendRunnerUpdate(retryOutcome);
          this.notifyRunChanged(retryOutcome.runId);
        }
      } else {
        const updated = await this.transitionWithLease(current, {
          state: "failed", failure, leaseOwner: null, leaseExpiresAt: null,
        }).catch(() => null);
        this.deps.metrics.inc("publication_failures_total");
        if (updated !== null) {
          await this.deps.audit.recordBestEffort({
            actor: { type: "system", login: "publisher" },
            runId: updated.runId,
            action: "publication_failed",
            target: updated.id,
            result: "failure",
            details: {
              requestId: updated.id,
              code: failure.code,
              retryable: failure.retryable,
              attempts,
              ...(offline?.code === "run_not_active" ? { manualReconciliation: true } : {}),
            },
          });
          const failedOutcome = updated as PublicationRequestRecord | null;
          if (failedOutcome !== null) {
            await this.sendRunnerUpdate(failedOutcome);
            this.notifyRunChanged(failedOutcome.runId);
          }
        }
      }
    } finally {
      this.deps.metrics.observeDuration("publication_publish_ms", this.now() - startedAt);
    }
  }

  async onRunFinalized(
    runId: string,
    status: string,
    finishOption: string | null,
    receipt: { requestId: string; candidateHash: string; prNumber: number } | null,
  ): Promise<void> {
    if (
      status === "completed" &&
      finishOption === "push_pr" &&
      receipt !== null
    ) {
      return;
    }
    const code: PublicationFailureCode =
      status === "checkpointed"
        ? "checkpoint_resume"
        : status === "cancelled"
          ? "run_cancelled"
          : "run_not_active";
    await this.revokeActiveForNonApproval(
      runId,
      code,
      `Run finalized (${status}) without a verified publication receipt`,
    );
  }

  private buildRunnerUpdate(
    record: PublicationRequestRecord,
    artifact: PublicationArtifactRecord | null,
    receipt: PublicationReceiptRecord | null,
  ): RunnerPublicationUpdate {
    const action: RunnerPublicationUpdate["action"] =
      record.state === "approved" && artifact === null ? "upload_bundle" : "none";
    const snapshot = toPublicationSnapshot(record, artifact, receipt);
    return {
      requestId: record.id,
      candidateHash: record.candidateHash,
      state: record.state,
      action,
      failure: record.failure,
      receipt: snapshot.receipt,
    };
  }

  private async sendRunnerUpdate(
    record: PublicationRequestRecord,
    connectionOverride?: RunnerConnection,
  ): Promise<void> {
    const connection = connectionOverride ?? this.deps.registry.getRunner(record.runId);
    if (connection === undefined) return;
    const artifact = await this.repo.findArtifact(record.id, "candidate.bundle").catch(() => null);
    const receipt = await this.repo.findReceiptByRequestId(record.id).catch(() => null);
    const publication = this.buildRunnerUpdate(record, artifact, receipt);
    connection.send({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_publication",
      publication,
    });
  }
}

export type { PublicationArtifactRecord, PublicationReceiptRecord, PublicationRequestRecord };
