import {
  RELAY_LIMITS,
  evaluateFactoryCompletion,
  type AcceptedFinalOutcome,
  type BridgeEvent,
  type BridgeEventFor,
  type CheckpointSummary,
  type FactoryPublicationState,
  type FactoryVerificationException,
  type RunFinalizedPayload,
  type RunnerPublicationUpdate,
  type StartMode,
  type SupervisionPolicy,
  type VerifiedPublicationReceipt,
} from "@agent-actions-console/protocol";
import { writeRunArtifacts } from "./artifacts.js";
import { redactText } from "./redact.js";
import type { FinalSnapshot, LocalRun } from "./run.js";
import { RunCommandError } from "./commands.js";

export type LifecycleIntent = "normal" | "cancelled" | "timeout" | "failure" | "checkpoint";

export interface LifecycleOptions {
  run: LocalRun;
  artifactDir: string;
  inactivityTimeoutMs: number;
  awaitingHumanTimeoutMs?: number;
  deadlineMs?: number;
  env?: NodeJS.ProcessEnv;
  settleTimeoutMs?: number;
  cancelSnapshotTimeoutMs?: number;
  startMode?: StartMode;
  supervisionPolicy?: SupervisionPolicy;
  verificationException?: FactoryVerificationException | null;
  publicationWaitTimeoutMs?: number;
  onFinalized?: (event: BridgeEventFor<"run_finalized">) => void;
  onError?: (message: string) => void;
}

export interface OutcomeWithoutArtifacts {
  status: RunFinalizedPayload["status"];
  reason: string;
  summary: string | null;
  branch: string | null;
  commit?: string | null;
  pullRequest: RunFinalizedPayload["pullRequest"];
  error: string | null;
  finishOption?: RunFinalizedPayload["finishOption"];
  publicationReceipt?: RunFinalizedPayload["publicationReceipt"];
}

function publicationGateFromUpdate(
  update: RunnerPublicationUpdate | null,
): FactoryPublicationState {
  if (update === null || update.state === null) return "not_required";
  if (update.state === "verified" && update.receipt !== null) return "verified";
  if (update.state === "failed" || update.state === "cancelled") return "failed";
  return "pending";
}

function boundedSummary(snapshot: FinalSnapshot | null): string | null {
  const text = snapshot?.lastAssistant?.text;
  if (typeof text !== "string" || text.trim().length === 0) return null;
  return text.length > RELAY_LIMITS.maxSummaryChars
    ? `${text.slice(0, RELAY_LIMITS.maxSummaryChars - 12)}…[truncated]`
    : text;
}

function boundedBranch(branch: string | null): string | null {
  if (branch === null) return null;
  const trimmed = branch.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, RELAY_LIMITS.maxBranchChars);
}

export function classifyNormalOutcome(
  snapshot: FinalSnapshot | null,
  settleFailed: boolean,
): OutcomeWithoutArtifacts {
  if (settleFailed) {
    return {
      status: "failed",
      reason: "settle_timeout",
      summary: boundedSummary(snapshot),
      branch: null,
      pullRequest: null,
      error: "Agent did not settle before the shutdown timeout",
    };
  }
  const last = snapshot?.lastAssistant;
  if (last && (last.stopReason === "error" || last.errorMessage !== null)) {
    return {
      status: "failed",
      reason: "provider_error",
      summary: boundedSummary(snapshot),
      branch: null,
      pullRequest: null,
      error: last.errorMessage ?? "Provider reported an error",
    };
  }
  if (snapshot?.state.status === "failed" && snapshot.state.lastError) {
    return {
      status: "failed",
      reason: "pi_failure",
      summary: boundedSummary(snapshot),
      branch: null,
      pullRequest: null,
      error: snapshot.state.lastError,
    };
  }
  return {
    status: "completed",
    reason: "normal_completion",
    summary: boundedSummary(snapshot),
    branch: null,
    pullRequest: null,
    error: null,
  };
}

export class LifecycleController {
  private readonly run: LocalRun;
  private readonly artifactDir: string;
  private readonly inactivityTimeoutMs: number;
  private readonly awaitingHumanTimeoutMs: number;
  private readonly deadlineMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly settleTimeoutMs: number;
  private readonly cancelSnapshotTimeoutMs: number;
  private readonly publicationWaitTimeoutMs: number;
  private startMode: StartMode;
  private supervisionPolicy: SupervisionPolicy;
  private verificationException: FactoryVerificationException | null;
  private publication: RunnerPublicationUpdate | null = null;
  private publicationWaiters = new Set<() => void>();
  private readonly onFinalized?: (event: BridgeEventFor<"run_finalized">) => void;
  private readonly onError?: (message: string) => void;

  private intent: LifecycleIntent | null = null;
  private snapshot: FinalSnapshot | null = null;
  private snapshotAttempted = false;
  private settleFailed = false;
  private finalized = false;
  private finalizing: Promise<BridgeEventFor<"run_finalized"> | null> | null = null;
  private normalFinalizePromise: Promise<BridgeEventFor<"run_finalized"> | null> | null = null;
  private inactivityTimer: NodeJS.Timeout | null = null;
  private awaitingHumanTimer: NodeJS.Timeout | null = null;
  private deadlineTimer: NodeJS.Timeout | null = null;
  private awaitingHuman = false;
  private unsubscribe: (() => void) | null = null;

  constructor(options: LifecycleOptions) {
    this.run = options.run;
    this.artifactDir = options.artifactDir;
    this.inactivityTimeoutMs = options.inactivityTimeoutMs;
    this.awaitingHumanTimeoutMs =
      options.awaitingHumanTimeoutMs ??
      (options.inactivityTimeoutMs > 0 ? options.inactivityTimeoutMs : 0);
    this.deadlineMs = options.deadlineMs ?? 0;
    this.env = options.env ?? process.env;
    this.settleTimeoutMs = options.settleTimeoutMs ?? 15_000;
    this.cancelSnapshotTimeoutMs = options.cancelSnapshotTimeoutMs ?? 1_500;
    this.publicationWaitTimeoutMs = options.publicationWaitTimeoutMs ?? 30_000;
    this.startMode = options.startMode ?? "manual";
    this.supervisionPolicy = options.supervisionPolicy ?? "legacy";
    this.verificationException = options.verificationException ?? null;
    if (options.onFinalized) this.onFinalized = options.onFinalized;
    if (options.onError) this.onError = options.onError;
  }

  updateRunnerPolicy(policy: {
    supervisionPolicy: SupervisionPolicy;
    verificationException: FactoryVerificationException | null;
  }): void {
    this.supervisionPolicy = policy.supervisionPolicy;
    this.verificationException = policy.verificationException;
  }

  updatePublication(update: RunnerPublicationUpdate): void {
    this.publication = update;
    for (const waiter of [...this.publicationWaiters]) waiter();
  }

  /**
   * Rewrites the uploaded summary after the control plane returns the
   * authoritative accepted outcome. `events.jsonl` intentionally preserves the
   * runner's original attempted finalization; the summary carries both outcomes.
   */
  rewriteArtifactsForAcceptedOutcome(
    accepted: AcceptedFinalOutcome,
    attempted: AcceptedFinalOutcome,
  ): void {
    try {
      writeRunArtifacts({
        artifactDir: this.artifactDir,
        runId: this.run.runId,
        outcome: {
          status: accepted.status,
          reason: accepted.reason,
          summary: accepted.summary,
          branch: accepted.branch,
          commit: accepted.commit ?? null,
          pullRequest: accepted.pullRequest,
          artifacts: [],
          error: accepted.error,
          finishOption: accepted.finishOption ?? null,
          publicationReceipt: accepted.publicationReceipt ?? null,
          ...(accepted.messageCount !== undefined
            ? { messageCount: accepted.messageCount }
            : {}),
          ...(accepted.sessionId !== undefined ? { sessionId: accepted.sessionId } : {}),
        },
        snapshot: this.snapshot,
        events: this.run.eventsSnapshot(),
        env: this.env,
        attemptedOutcome: attempted,
        acceptedOutcome: accepted,
      });
    } catch (error) {
      this.onError?.(
        `Failed to rewrite run artifacts after final acknowledgment: ${redactText(
          error instanceof Error ? error.message : String(error),
          RELAY_LIMITS.maxErrorChars,
          this.env,
        ).text}`,
      );
    }
  }

  private waitForPublicationChange(timeoutMs: number): Promise<void> {
    if (timeoutMs <= 0) return Promise.resolve();
    return new Promise<void>((resolveWait) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.publicationWaiters.delete(finish);
        resolveWait();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      this.publicationWaiters.add(finish);
    });
  }

  private async awaitFactoryPublication(
    derivationOptions: Parameters<typeof evaluateFactoryCompletion>[1],
  ): Promise<
    | { kind: "not_required" }
    | { kind: "verified"; receipt: VerifiedPublicationReceipt }
    | { kind: "failed"; error: string }
  > {
    const pre = evaluateFactoryCompletion(this.run.workflowEvidenceSnapshot(), derivationOptions, {
      supervisionPolicy: this.supervisionPolicy,
      requirePublicationForPushPr: false,
    });
    if (pre.finishOption !== "push_pr" || this.supervisionPolicy === "legacy") {
      return { kind: "not_required" };
    }
    const deadline = Date.now() + this.publicationWaitTimeoutMs;
    for (;;) {
      const update = this.publication;
      if (update?.state === "verified" && update.receipt !== null) {
        if (update.receipt.runId !== this.run.runId) {
          return {
            kind: "failed",
            error: "Verified publication receipt does not belong to this run",
          };
        }
        return { kind: "verified", receipt: update.receipt };
      }
      if (update?.state === "failed" || update?.state === "cancelled") {
        const failure = update.failure;
        return {
          kind: "failed",
          error: redactText(
            failure !== null
              ? `Publication ${update.state}: ${failure.code}: ${failure.message}`
              : `Publication ${update.state}`,
            RELAY_LIMITS.maxErrorChars,
            this.env,
          ).text,
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          kind: "failed",
          error: `Publication was not verified before the wait timeout (${this.publicationWaitTimeoutMs}ms)`,
        };
      }
      await this.waitForPublicationChange(Math.min(remaining, 250));
    }
  }

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.run.subscribe((event) => {
      this.handleRunEvent(event);
    });
    const initialState = this.run.getStateSnapshot();
    if (initialState.pendingDialogIds.length > 0) {
      this.awaitingHuman = true;
      this.startAwaitingHumanTimer();
    }
    this.recordActivity();
    if (this.deadlineMs > 0) {
      this.deadlineTimer = setTimeout(() => {
        this.deadlineTimer = null;
        void this.handleDeadline();
      }, this.deadlineMs);
      this.deadlineTimer.unref?.();
    }
  }

  dispose(): void {
    if (this.inactivityTimer) {
      clearTimeout(this.inactivityTimer);
      this.inactivityTimer = null;
    }
    if (this.awaitingHumanTimer) {
      clearTimeout(this.awaitingHumanTimer);
      this.awaitingHumanTimer = null;
    }
    if (this.deadlineTimer) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  recordActivity(): void {
    if (this.finalized || this.awaitingHuman) return;
    if (this.inactivityTimer) clearTimeout(this.inactivityTimer);
    if (this.inactivityTimeoutMs <= 0) return;
    this.inactivityTimer = setTimeout(() => {
      this.inactivityTimer = null;
      if (this.finalized || this.finalizing || this.intent !== null) return;
      // A run that is still spawning Pi is bounded by startupTimeoutMs; give it
      // another inactivity window rather than killing a healthy startup. A run
      // that never starts (not_started, waiting for a browser) still times out.
      if (this.run.getStateSnapshot().status === "starting") {
        this.recordActivity();
        return;
      }
      void this.timeout("inactivity_timeout", "Run exceeded the inactivity timeout");
    }, this.inactivityTimeoutMs);
    this.inactivityTimer.unref?.();
  }

  private startAwaitingHumanTimer(): void {
    if (this.awaitingHumanTimer) clearTimeout(this.awaitingHumanTimer);
    if (this.awaitingHumanTimeoutMs <= 0) return;
    this.awaitingHumanTimer = setTimeout(() => {
      this.awaitingHumanTimer = null;
      void this.timeout(
        "awaiting_human_timeout",
        "Run exceeded the awaiting-human timeout while a dialog was pending; nothing was auto-approved",
      );
    }, this.awaitingHumanTimeoutMs);
    this.awaitingHumanTimer.unref?.();
  }

  /** Called by LocalRun.shutdown() before Pi is closed. */
  async prepareNormalShutdown(run: LocalRun): Promise<void> {
    if (this.intent === null) {
      this.intent = "normal";
    } else if (this.intent !== "normal") {
      if (this.snapshot === null && !this.snapshotAttempted && this.intent !== "cancelled") {
        this.snapshotAttempted = true;
        this.snapshot = await run.collectFinalSnapshot().catch(() => null);
      }
      return;
    }
    const state = run.getStateSnapshot();
    const active = state.agentActive || state.status === "streaming";
    if (active) {
      try {
        await run.abort(true);
      } catch {
        // Best effort; shutdown still closes Pi gracefully.
      }
      const settled = await run.waitForSettled(this.settleTimeoutMs);
      if (!settled) {
        this.settleFailed = true;
        this.onError?.("Agent did not settle before shutdown timeout");
      }
    }
    this.snapshot = await run.collectFinalSnapshot().catch(() => null);
  }

  /** Called after LocalRun.shutdown() has emitted its stop events and command ack. */
  finalizeAfterShutdown(): Promise<BridgeEventFor<"run_finalized"> | null> {
    if (this.finalizing) return this.finalizing;
    if (this.intent === "failure" || this.intent === "cancelled" || this.intent === "timeout") {
      return Promise.resolve(null);
    }
    if (this.intent === "checkpoint") return Promise.resolve(null);
    if (this.normalFinalizePromise) return this.normalFinalizePromise;
    this.normalFinalizePromise = (async () => {
      if (this.finalized) return null;
      let outcome = classifyNormalOutcome(this.snapshot, this.settleFailed);
      if (outcome.status === "completed" && this.supervisionPolicy !== "legacy") {
        const derivationOptions = {
          startMode: this.startMode,
          verificationException: this.verificationException !== null,
          publication: publicationGateFromUpdate(this.publication),
        };
        const includePublication = await this.awaitFactoryPublication(derivationOptions);
        if (includePublication.kind === "failed") {
          const pre = evaluateFactoryCompletion(this.run.workflowEvidenceSnapshot(), derivationOptions, {
            supervisionPolicy: this.supervisionPolicy,
            requirePublicationForPushPr: false,
          });
          outcome = {
            ...outcome,
            status: "failed",
            reason: "publication_failed",
            error: redactText(
              includePublication.error,
              RELAY_LIMITS.maxErrorChars,
              this.env,
            ).text,
            branch: null,
            commit: null,
            pullRequest: null,
            finishOption: pre.finishOption,
            publicationReceipt: null,
          };
        } else {
          const publicationGate: FactoryPublicationState =
            includePublication.kind === "verified" ? "verified" : "not_required";
          const evaluation = evaluateFactoryCompletion(
            this.run.workflowEvidenceSnapshot(),
            { ...derivationOptions, publication: publicationGate },
            { supervisionPolicy: this.supervisionPolicy, requirePublicationForPushPr: true },
          );
          if (!evaluation.allowed) {
            outcome = {
              ...outcome,
              status: "failed",
              reason: "workflow_incomplete",
              error: redactText(
                evaluation.summary,
                RELAY_LIMITS.maxErrorChars,
                this.env,
              ).text,
              branch: null,
              commit: null,
              pullRequest: null,
              finishOption: evaluation.finishOption,
              publicationReceipt: null,
            };
          } else if (includePublication.kind === "verified") {
            const receipt = includePublication.receipt;
            outcome = {
              ...outcome,
              finishOption: evaluation.finishOption,
              branch: receipt.branch,
              commit: receipt.headSha,
              pullRequest: {
                url: receipt.prUrl,
                number: receipt.prNumber,
                verified: true,
                source: "verified",
                receiptId: receipt.receiptId,
              },
              publicationReceipt: receipt,
            };
          } else {
            outcome = { ...outcome, finishOption: evaluation.finishOption };
          }
        }
      }
      return this.emitOutcome(outcome);
    })();
    return this.normalFinalizePromise;
  }

  failRun(reason: string, error: string): Promise<BridgeEventFor<"run_finalized"> | null> {
    return this.fail(reason, error);
  }

  private async collectSnapshotBounded(timeoutMs: number): Promise<FinalSnapshot | null> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        this.run.collectFinalSnapshot().catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async cancel(reason = "cancelled"): Promise<BridgeEventFor<"run_finalized"> | null> {
    if (this.finalized) return null;
    if (this.finalizing) return this.finalizing;
    this.intent = "cancelled";
    this.snapshotAttempted = true;
    this.finalizing = (async () => {
      // Bound snapshot RPC collection so GitHub Actions SIGINT/SIGTERM
      // cancellation finalizes before the runner's ~10s SIGKILL cutoff.
      const snapshot =
        this.snapshot ?? (await this.collectSnapshotBounded(this.cancelSnapshotTimeoutMs));
      this.snapshot = snapshot;
      if (this.run.pid !== undefined) {
        try {
          await this.run.shutdownDirect();
        } catch {
          // Cancellation still publishes its terminal state.
        }
      }
      return this.emitOutcome({
        status: "cancelled",
        reason: reason.slice(0, 128),
        summary: boundedSummary(snapshot),
        branch: null,
        pullRequest: null,
        error: null,
      });
    })();
    return this.finalizing;
  }

  async finalizeCheckpointed(
    summary: CheckpointSummary,
  ): Promise<BridgeEventFor<"run_finalized"> | null> {
    if (this.finalized) return null;
    if (this.finalizing) return this.finalizing;
    this.intent = "checkpoint";
    this.finalizing = (async () => {
      const snapshot = this.snapshot ?? (await this.run.collectFinalSnapshot().catch(() => null));
      this.snapshot = snapshot;
      if (this.run.pid !== undefined) {
        try {
          await this.run.shutdownDirect();
        } catch {
          // Checkpoint remains durable even if shutdown is rough.
        }
      }
      return this.emitOutcome({
        status: "checkpointed",
        reason: (summary.reason || "checkpoint").slice(0, 128),
        summary: boundedSummary(snapshot),
        branch: null,
        pullRequest: null,
        error: null,
      });
    })();
    return this.finalizing;
  }

  private async handleDeadline(): Promise<void> {
    if (this.intent !== null || this.finalizing || this.finalized) return;
    try {
      const summary = await this.run.performCheckpoint("checkpoint_deadline");
      await this.finalizeCheckpointed(summary);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Checkpoint at deadline could not be created";
      this.onError?.(`Deadline checkpoint failed: ${message}`);
      const reason =
        error instanceof RunCommandError && error.code === "CHECKPOINT_UNSAFE_BOUNDARY"
          ? "checkpoint_unsafe_boundary"
          : "checkpoint_failed";
      await this.fail(reason, message);
    }
  }

  private async timeout(reason: string, error: string): Promise<void> {
    if (this.intent !== null || this.finalizing || this.finalized) return;
    this.intent = "timeout";
    this.finalizing = (async () => {
      const snapshot = await this.run.collectFinalSnapshot().catch(() => null);
      this.snapshot = snapshot;
      if (this.run.pid !== undefined) {
        try {
          await this.run.shutdownDirect();
        } catch {
          // Publish timeout even if shutdown is rough.
        }
      }
      return this.emitOutcome({
        status: "failed",
        reason: reason.slice(0, 128),
        summary: boundedSummary(snapshot),
        branch: null,
        pullRequest: null,
        error: redactText(error, RELAY_LIMITS.maxErrorChars, this.env).text,
      });
    })();
    await this.finalizing;
  }

  private handleRunEvent(event: BridgeEvent): void {
    if (event.type === "run_state") {
      const waiting = event.payload.pendingDialogIds.length > 0;
      if (waiting && !this.awaitingHuman) {
        this.awaitingHuman = true;
        if (this.inactivityTimer) {
          clearTimeout(this.inactivityTimer);
          this.inactivityTimer = null;
        }
        this.startAwaitingHumanTimer();
      } else if (!waiting && this.awaitingHuman) {
        this.awaitingHuman = false;
        if (this.awaitingHumanTimer) {
          clearTimeout(this.awaitingHumanTimer);
          this.awaitingHumanTimer = null;
        }
        this.recordActivity();
      }
    }
    this.recordActivity();
    if (this.finalized || this.finalizing) return;
    if (event.type === "process_exit" && !event.payload.expected) {
      const detail =
        event.payload.error ??
        `code ${event.payload.code ?? "null"}, signal ${event.payload.signal ?? "null"}`;
      void this.fail("pi_exit", `Pi process exited unexpectedly (${detail})`);
      return;
    }
    if (event.type === "run_state" && event.payload.status === "failed") {
      void this.fail(
        this.run.getFailureReason() ?? "pi_failure",
        event.payload.lastError ?? "Pi run failed",
      );
    }
  }

  private async fail(reason: string, error: string): Promise<BridgeEventFor<"run_finalized"> | null> {
    if (this.finalized) return null;
    if (this.finalizing) return this.finalizing;
    this.intent = "failure";
    this.finalizing = (async () => {
      const snapshot = await this.run.collectFinalSnapshot().catch(() => null);
      this.snapshot = snapshot;
      if (this.run.pid !== undefined) {
        try {
          await this.run.shutdownDirect();
        } catch {
          // Best effort.
        }
      }
      return this.emitOutcome({
        status: "failed",
        reason: reason.slice(0, 128),
        summary: boundedSummary(snapshot),
        branch: null,
        pullRequest: null,
        error: redactText(error, RELAY_LIMITS.maxErrorChars, this.env).text,
      });
    })();
    return this.finalizing;
  }

  private emitOutcome(
    outcome: OutcomeWithoutArtifacts,
  ): BridgeEventFor<"run_finalized"> | null {
    if (this.finalized) return null;
    this.dispose();
    let finishMetadata: {
      branch: string | null;
      commit: string | null;
      pullRequest: RunFinalizedPayload["pullRequest"];
      finishOption: RunFinalizedPayload["finishOption"];
    } | null = null;
    try {
      finishMetadata = this.run.getFinishMetadata();
    } catch {
      finishMetadata = null;
    }
    const effectiveOutcome: OutcomeWithoutArtifacts =
      outcome.status === "checkpointed"
        ? {
            ...outcome,
            branch: null,
            commit: null,
            pullRequest: null,
          }
        : {
            ...outcome,
            branch: outcome.branch ?? boundedBranch(finishMetadata?.branch ?? null),
            commit: outcome.commit ?? finishMetadata?.commit ?? null,
            pullRequest: outcome.pullRequest ?? finishMetadata?.pullRequest ?? null,
            finishOption: outcome.finishOption ?? finishMetadata?.finishOption ?? null,
          };
    let artifacts: RunFinalizedPayload["artifacts"] = [];
    try {
      const written = writeRunArtifacts({
        artifactDir: this.artifactDir,
        runId: this.run.runId,
        outcome: {
          ...effectiveOutcome,
          artifacts: [],
          messageCount: this.snapshot?.messageCount,
          sessionId: this.snapshot?.sessionId ?? null,
        },
        snapshot: this.snapshot,
        events: this.run.eventsSnapshot(),
        env: this.env,
      });
      artifacts = written.artifacts;
    } catch (error) {
      this.onError?.(
        `Failed to write run artifacts: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const payload: RunFinalizedPayload = {
      status: effectiveOutcome.status,
      reason: effectiveOutcome.reason,
      summary: effectiveOutcome.summary,
      branch: effectiveOutcome.branch,
      commit: effectiveOutcome.commit ?? null,
      pullRequest: effectiveOutcome.pullRequest,
      artifacts,
      error: effectiveOutcome.error,
      finishOption: outcome.status === "checkpointed" ? null : (effectiveOutcome.finishOption ?? null),
      publicationReceipt:
        outcome.status === "checkpointed" ? null : (effectiveOutcome.publicationReceipt ?? null),
      ...(this.snapshot !== null
        ? {
            messageCount: this.snapshot.messageCount,
            sessionId: this.snapshot.sessionId,
          }
        : {}),
    };
    this.finalized = true;
    const event = this.run.emitRunFinalized(payload);
    this.onFinalized?.(event);
    return event;
  }
}
