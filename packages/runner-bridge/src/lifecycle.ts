import {
  RELAY_LIMITS,
  type BridgeEvent,
  type BridgeEventFor,
  type RunFinalizedPayload,
} from "@agent-actions-console/protocol";
import { writeRunArtifacts } from "./artifacts.js";
import { redactText } from "./redact.js";
import type { FinalSnapshot, LocalRun } from "./run.js";

export type LifecycleIntent = "normal" | "cancelled" | "timeout" | "failure";

export interface LifecycleOptions {
  run: LocalRun;
  artifactDir: string;
  inactivityTimeoutMs: number;
  env?: NodeJS.ProcessEnv;
  settleTimeoutMs?: number;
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
  private readonly env: NodeJS.ProcessEnv;
  private readonly settleTimeoutMs: number;
  private readonly onFinalized?: (event: BridgeEventFor<"run_finalized">) => void;
  private readonly onError?: (message: string) => void;

  private intent: LifecycleIntent | null = null;
  private snapshot: FinalSnapshot | null = null;
  private settleFailed = false;
  private finalized = false;
  private finalizing: Promise<BridgeEventFor<"run_finalized"> | null> | null = null;
  private normalFinalizePromise: Promise<BridgeEventFor<"run_finalized"> | null> | null = null;
  private inactivityTimer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(options: LifecycleOptions) {
    this.run = options.run;
    this.artifactDir = options.artifactDir;
    this.inactivityTimeoutMs = options.inactivityTimeoutMs;
    this.env = options.env ?? process.env;
    this.settleTimeoutMs = options.settleTimeoutMs ?? 15_000;
    if (options.onFinalized) this.onFinalized = options.onFinalized;
    if (options.onError) this.onError = options.onError;
  }

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.run.subscribe((event) => {
      this.handleRunEvent(event);
    });
    this.recordActivity();
  }

  dispose(): void {
    if (this.inactivityTimer) {
      clearTimeout(this.inactivityTimer);
      this.inactivityTimer = null;
    }
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  recordActivity(): void {
    if (this.finalized) return;
    if (this.inactivityTimer) clearTimeout(this.inactivityTimer);
    if (this.inactivityTimeoutMs <= 0) return;
    this.inactivityTimer = setTimeout(() => {
      this.inactivityTimer = null;
      void this.timeout();
    }, this.inactivityTimeoutMs);
    this.inactivityTimer.unref?.();
  }

  /** Called by LocalRun.shutdown() before Pi is closed. */
  async prepareNormalShutdown(run: LocalRun): Promise<void> {
    if (this.intent === null) {
      this.intent = "normal";
    } else if (this.intent !== "normal") {
      if (this.snapshot === null) {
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
    if (this.normalFinalizePromise) return this.normalFinalizePromise;
    this.normalFinalizePromise = (async () => {
      if (this.finalized) return null;
      return this.emitOutcome(classifyNormalOutcome(this.snapshot, this.settleFailed));
    })();
    return this.normalFinalizePromise;
  }

  failRun(reason: string, error: string): Promise<BridgeEventFor<"run_finalized"> | null> {
    return this.fail(reason, error);
  }

  async cancel(reason = "cancelled"): Promise<BridgeEventFor<"run_finalized"> | null> {
    if (this.finalized) return null;
    if (this.finalizing) return this.finalizing;
    this.intent = "cancelled";
    this.finalizing = (async () => {
      const snapshot = this.snapshot ?? (await this.run.collectFinalSnapshot().catch(() => null));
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

  private async timeout(): Promise<void> {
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
        reason: "inactivity_timeout",
        summary: boundedSummary(snapshot),
        branch: null,
        pullRequest: null,
        error: "Run exceeded the inactivity timeout",
      });
    })();
    await this.finalizing;
  }

  private handleRunEvent(event: BridgeEvent): void {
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
      void this.fail("pi_failure", event.payload.lastError ?? "Pi run failed");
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
    } | null = null;
    try {
      finishMetadata = this.run.getFinishMetadata();
    } catch {
      finishMetadata = null;
    }
    const effectiveOutcome: OutcomeWithoutArtifacts = {
      ...outcome,
      branch: outcome.branch ?? boundedBranch(finishMetadata?.branch ?? null),
      commit: outcome.commit ?? finishMetadata?.commit ?? null,
      pullRequest: outcome.pullRequest ?? finishMetadata?.pullRequest ?? null,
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
