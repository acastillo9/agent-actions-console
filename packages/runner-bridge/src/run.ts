import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  CHECKPOINT_LIMITS,
  COMMAND_TYPES,
  CONNECTION_SCOPED_EVENTS,
  EVENT_LIMITS,
  FACTORY_FINISH_CHECK_TITLE,
  LIMITS,
  PROTOCOL_VERSION,
  WORKFLOW_LIMITS,
  deriveFactoryPolicyEvidence,
  factoryGatesFromEvidence,
  isThinkingLevel,
  missingFactoryPrerequisites,
  normalizeVerificationCommand,
  parseCommandBytes,
  type BridgeEvent,
  type BridgeEventFor,
  type BrowserCommand,
  type CheckpointResumeDescriptor,
  type CheckpointSummary,
  type CheckpointVersions,
  type CommandType,
  type DialogMethod,
  type DialogResponse,
  type ErrorCode,
  type EventPayloads,
  type EventType,
  type ExtensionUiRequestPayload,
  type FactoryPolicyDerivationOptions,
  type QueueSnapshot,
  type RunFinalizedPayload,
  type RunPullRequestRef,
  type RunStatePayload,
  type StreamingMode,
  type SupervisionPolicy,
  type ThinkingLevel,
  type WorkflowArtifactSnapshot,
  type WorkflowCapabilities,
  type WorkflowProjectionSnapshot,
  type WorkflowReportPayload,
} from "@agent-actions-console/protocol";
import {
  BRIDGE_VERSION,
  CheckpointError,
  captureCheckpoint,
  restoreCheckpoint,
  type CheckpointRepositoryIdentity,
} from "./checkpoint.js";
import {
  PiCommandError,
  PiClientUnavailableError,
  PiRequestTimeoutError,
  PiProcessExitError,
  type PiDiagnostic,
} from "./pi/client.js";
import type { PiAssistantMessageEvent, PiExtensionUiRequest, PiMessage, PiSessionEvent } from "./pi/types.js";
import {
  PiSession,
  PiSessionStateError,
  type PiSessionExit,
} from "./pi/session.js";
import type { BridgeConfig } from "./config.js";
import { EventLog } from "./event-log.js";
import { redactError, redactText, redactToolPreview, redactValue } from "./redact.js";
import {
  RunCommandError,
  dialogResponseToPi,
  executeCommand,
  validateDialogResponse,
  type CommandClientContext,
  type CommandHost,
} from "./commands.js";
import {
  collectGitDiffSnapshot,
  collectKnownArtifactSnapshots,
  snapshotsEquivalent,
} from "./superpowers/artifact-collector.js";
import {
  detectCapabilityTool,
  detectObservedVerification,
  makeObservedVerificationReport,
  parseCompanionToolEnd,
  parseCompanionToolStart,
  type PendingCompanionCall,
} from "./superpowers/companion.js";
import {
  buildWorkflowProjection,
  defaultWorkflowCapabilities,
  workflowProjectionSignature,
} from "./superpowers/projector.js";
import { WorkflowEvidenceLog } from "./superpowers/evidence-log.js";

const TOOL_UPDATE_INTERVAL_MS = 500;
const MAX_TOOL_PREVIEWS = 512;

const ARTIFACT_REFRESH_TOOLS = new Set([
  "write",
  "edit",
  "bash",
  "powershell",
  "apply_patch",
  "write_file",
  "create_file",
]);

export interface CheckpointContext {
  repository: CheckpointRepositoryIdentity | null;
  baseSha: string;
  lineage: string[];
  versions: Partial<CheckpointVersions>;
  model?: string | null;
  thinkingLevel?: ThinkingLevel | null;
  now?: () => number;
}

export interface RunOptions {
  config: BridgeConfig;
  runId?: string;
  env?: NodeJS.ProcessEnv;
  workflow?: Partial<WorkflowCapabilities>;
  /** Read live factory policy, including any exception granted after Pi started. */
  factoryPolicy?: () => FactoryPolicyDerivationOptions & { supervisionPolicy?: SupervisionPolicy };
  onShutdownRequested?: () => void;
  /**
   * Optional hook run before LocalRun closes Pi. Remote runners use it to
   * wait for agent_settled and collect final state/messages.
   */
  beforeShutdown?: (run: LocalRun) => Promise<void>;
  checkpointContext?: CheckpointContext;
  checkpointUploader?: (summary: CheckpointSummary, artifacts: Array<{ name: string; data: Buffer }>) => Promise<void>;
  checkpointDownloader?: (checkpoint: CheckpointSummary) => Promise<Record<string, Buffer>>;
  resume?: CheckpointResumeDescriptor;
  onCheckpointRequested?: (summary: CheckpointSummary) => void;
  /**
   * Hosted publication hook: fired once when Pi begins a finish approval
   * request so the host can capture a committed candidate from Git state.
   */
  onFinishApprovalRequested?: (input: { toolCallId: string }) => void;
}

export interface FinalSnapshot {
  state: RunStatePayload;
  sessionId: string | null;
  messageCount: number;
  lastAssistant: {
    text: string;
    stopReason: string | null;
    errorMessage: string | null;
  } | null;
  messages: Array<{
    role: string;
    text: string;
    stopReason: string | null;
    errorMessage: string | null;
  }>;
}

interface DialogRecord {
  requestId: string;
  method: DialogMethod;
  status: "pending" | "answered" | "cancelled" | "expired";
  timer?: NodeJS.Timeout;
}

type StoredOutcome =
  | { commandType: CommandType; ok: true; data?: unknown }
  | {
      commandType: CommandType;
      ok: false;
      error: { code: ErrorCode; message: string; details?: unknown };
    };

interface ActiveMessage {
  id: string;
  role: string;
  timestamp?: number;
}

const DIALOG_METHODS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor"]);
const SUPPORTED_UI_METHODS: ReadonlySet<string> = new Set([
  "select",
  "confirm",
  "input",
  "editor",
  "notify",
  "setStatus",
  "setWidget",
  "setTitle",
  "set_editor_text",
]);

export class LocalRun implements CommandHost {
  readonly runId: string;
  private readonly config: BridgeConfig;
  private readonly env: NodeJS.ProcessEnv;
  private readonly redactEnv: NodeJS.ProcessEnv;
  private readonly eventLog: EventLog;
  private readonly workflowEvidence = new WorkflowEvidenceLog();
  private lastAssistantMessageText: string | null = null;
  private readonly session: PiSession;
  private readonly onShutdownRequested?: () => void;
  private readonly beforeShutdown?: (run: LocalRun) => Promise<void>;
  private readonly checkpointContext?: CheckpointContext;
  private readonly checkpointUploader?: (
    summary: CheckpointSummary,
    artifacts: Array<{ name: string; data: Buffer }>,
  ) => Promise<void>;
  private readonly checkpointDownloader?: (
    checkpoint: CheckpointSummary,
  ) => Promise<Record<string, Buffer>>;
  private readonly onCheckpointRequested?: (summary: CheckpointSummary) => void;
  private readonly onFinishApprovalRequested?: (input: { toolCallId: string }) => void;
  private readonly requestedFinishCandidates = new Set<string>();
  private readonly activeToolCalls = new Set<string>();
  private readonly lastToolPreviewAt = new Map<string, number>();
  private readonly activeCommands = new Map<string, CommandType>();
  private pendingResume: CheckpointResumeDescriptor | null;
  private resumeCompleted = false;
  private pendingAnswerDelivered = false;
  private checkpointRequested = false;
  private checkpointCreated = false;
  private lastCheckpointSummary: CheckpointSummary | null = null;
  private currentCommandId: string | null = null;
  private failureReason: string | null = null;

  private state: RunStatePayload;
  private readonly subscribers = new Set<(event: BridgeEvent) => void>();
  private readonly dialogs = new Map<string, DialogRecord>();
  private readonly commandOutcomes = new Map<string, StoredOutcome>();
  private readonly inFlightCommands = new Map<string, Promise<void>>();
  private readonly laneQueues: Record<"session" | "dialog" | "control", Promise<void>> = {
    session: Promise.resolve(),
    dialog: Promise.resolve(),
    control: Promise.resolve(),
  };
  private activeMessage: ActiveMessage | null = null;
  private messageCounter = 0;
  private toolCounter = 0;
  private settledCount = 0;
  private shutdownCompleted = false;
  private readonly workflowCapabilities: WorkflowCapabilities;
  private readonly factoryPolicy: RunOptions["factoryPolicy"];
  private readonly workflowSnapshots = new Map<string, WorkflowArtifactSnapshot>();
  private readonly pendingCompanionCalls = new Map<string, PendingCompanionCall>();
  private readonly pendingToolCalls = new Map<string, { toolName: string; args: unknown }>();
  private lastWorkflowProjection: WorkflowProjectionSnapshot | null = null;
  private lastWorkflowSignature: string | null = null;
  private pendingCostUsd: number | null | undefined = undefined;

  constructor(options: RunOptions) {
    this.config = options.config;
    this.factoryPolicy = options.factoryPolicy;
    this.runId = options.runId ?? randomUUID();
    this.env = options.env ?? {};
    this.redactEnv = { ...process.env, ...this.env };
    if (options.onShutdownRequested !== undefined) {
      this.onShutdownRequested = options.onShutdownRequested;
    }
    if (options.beforeShutdown !== undefined) {
      this.beforeShutdown = options.beforeShutdown;
    }
    if (options.checkpointContext !== undefined) {
      this.checkpointContext = options.checkpointContext;
    }
    if (options.checkpointUploader !== undefined) {
      this.checkpointUploader = options.checkpointUploader;
    }
    if (options.checkpointDownloader !== undefined) {
      this.checkpointDownloader = options.checkpointDownloader;
    }
    if (options.onCheckpointRequested !== undefined) {
      this.onCheckpointRequested = options.onCheckpointRequested;
    }
    if (options.onFinishApprovalRequested !== undefined) {
      this.onFinishApprovalRequested = options.onFinishApprovalRequested;
    }
    this.pendingResume = options.resume ?? null;
    this.workflowCapabilities = defaultWorkflowCapabilities({
      detachedCi: options.workflow?.detachedCi ?? false,
      finishPublishEnabled:
        options.workflow?.finishPublishEnabled ?? this.config.finishPublishEnabled ?? false,
      executionMode: options.workflow?.executionMode ?? this.config.executionMode ?? "inline",
      companionConfigured:
        options.workflow?.companionConfigured ??
        this.config.companionExtensionConfigured ??
        false,
      subagentAvailable: options.workflow?.subagentAvailable ?? false,
      taskToolAvailable: options.workflow?.taskToolAvailable ?? false,
    });

    this.eventLog = new EventLog({
      maxEvents: this.config.replayBufferEvents,
      maxBytes: this.config.replayBufferBytes,
    });

    this.state = {
      status: "not_started",
      agentActive: false,
      sessionId: null,
      sessionFile: null,
      model: null,
      cwd: this.config.cwd,
      queue: { steering: [], followUp: [] },
      pendingDialogIds: [],
      lastError: null,
    };

    const finishPublishEnabled = this.workflowCapabilities.finishPublishEnabled;
    const policyEnv =
      typeof this.env.RUN_FINISH_PUBLISH_POLICY === "string" &&
      this.env.RUN_FINISH_PUBLISH_POLICY.length > 0
        ? this.env.RUN_FINISH_PUBLISH_POLICY
        : finishPublishEnabled
          ? "local_enabled"
          : "local_disabled";
    this.session = new PiSession({
      config: this.config,
      env: {
        ...this.env,
        RUN_SUPERVISION_POLICY: this.factoryPolicy ? this.factoryPolicy().supervisionPolicy ?? "factory_v1" : "legacy",
        RUN_FINISH_PUBLISH_POLICY: policyEnv,
        RUN_FINISH_PUBLISH_ENABLED: finishPublishEnabled ? "true" : "false",
      },
    });
    this.session.onEvent((event) => this.onPiEvent(event));
    this.session.onUiRequest((request) => this.onPiUiRequest(request));
    this.session.onDiagnostic((diagnostic) => this.onPiDiagnostic(diagnostic));
    this.session.onExit((exit) => this.onPiExit(exit));

    // Initial state is part of replay so a fresh browser always learns run status.
    this.appendEvent("run_state", this.copyState());
  }

  get latestSequence(): number {
    return this.eventLog.latestSequence;
  }

  get oldestSequence(): number | null {
    return this.eventLog.oldestSequence;
  }

  get activeClientCount(): number {
    return this.subscribers.size;
  }

  get pid(): number | undefined {
    return this.session.getPid();
  }

  subscribe(listener: (event: BridgeEvent) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  getStateSnapshot(): RunStatePayload {
    return this.copyState();
  }

  eventsSnapshot(): BridgeEvent[] {
    return this.eventLog.allEvents();
  }

  /**
   * Returns workflow-projection and factory-policy source events retained
   * independently of EventLog replay-buffer eviction.
   */
  workflowEvidenceSnapshot(): BridgeEvent[] {
    return this.workflowEvidence.allEvents();
  }

  /**
   * Rebuilds the workflow projection from retained workflow evidence without
   * mutating history. Used by tests and final metadata collection.
   */
  getWorkflowProjection(): WorkflowProjectionSnapshot {
    const snapshot = buildWorkflowProjection(
      this.workflowEvidenceSnapshot(),
      this.workflowCapabilities,
    );
    this.lastWorkflowProjection = snapshot;
    return snapshot;
  }

  /**
   * Refreshes artifacts at the finalization boundary and returns observed
   * finish metadata (branch/PR) for run_finalized.
   */
  getFinishMetadata(): {
    branch: string | null;
    commit: string | null;
    pullRequest: RunPullRequestRef | null;
    finishOption: "push_pr" | "keep_branch" | "merge_local" | null;
  } {
    this.refreshWorkflowArtifacts();
    const projection = this.getWorkflowProjection();
    // Only surface branch/PR metadata in run_finalized after an explicit finish
    // decision; cancelled/unselected runs never imply a branch or PR was made.
    if (projection.finish.selectedChoice === null) {
      return { branch: null, commit: null, pullRequest: null, finishOption: null };
    }
    return {
      branch: projection.finish.branch,
      commit: projection.finish.commit,
      pullRequest: projection.finish.pullRequest,
      finishOption: projection.finish.selectedOption,
    };
  }

  async waitForSettled(timeoutMs: number): Promise<boolean> {
    if (
      !this.state.agentActive &&
      !this.session.isStreaming() &&
      this.state.status !== "streaming"
    ) {
      return true;
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
      timer.unref?.();
      const unsubscribe = this.subscribe((event) => {
        if (event.type === "agent_settled") finish(true);
      });
    });
  }

  /**
   * Captures bounded, redacted final state/messages for completion summaries.
   * Never throws when Pi is already gone.
   */
  async collectFinalSnapshot(): Promise<FinalSnapshot> {
    let state = this.copyState();
    let messages: Array<{
      role: string;
      text: string;
      stopReason: string | null;
      errorMessage: string | null;
    }> = [];
    try {
      if (this.session.getLifecycle() === "ready") {
        const piState = await this.session.getState();
        if (typeof piState.sessionId === "string") state = { ...state, sessionId: piState.sessionId };
        const response = await this.session.getMessages();
        const rawMessages = Array.isArray(response.messages) ? response.messages : [];
        messages = rawMessages
          .filter((message) => typeof message === "object" && message !== null)
          .slice(-250)
          .map((message) => {
            const record = message as Record<string, unknown>;
            const role = typeof record.role === "string" ? record.role : "unknown";
            const { text } = extractMessageText(record.content);
            return {
              role,
              text: redactText(text, EVENT_LIMITS.maxMessageTextChars, this.redactEnv).text,
              stopReason:
                typeof record.stopReason === "string" ? record.stopReason.slice(0, 128) : null,
              errorMessage:
                typeof record.errorMessage === "string"
                  ? redactText(
                      record.errorMessage,
                      EVENT_LIMITS.maxDiagnosticChars,
                      this.redactEnv,
                    ).text
                  : null,
            };
          });
      }
    } catch {
      // Pi may already be gone; return what we know.
    }
    const assistantMessages = messages.filter((message) => message.role === "assistant");
    const lastAssistantRaw = assistantMessages.at(-1);
    const lastAssistant = lastAssistantRaw ?? null;
    return {
      state,
      sessionId: state.sessionId,
      messageCount: messages.length,
      lastAssistant,
      messages,
    };
  }

  /**
   * Appends the terminal run_finalized event. Callers should invoke this only
   * once, after final state has been collected.
   */
  emitRunFinalized(payload: RunFinalizedPayload): BridgeEventFor<"run_finalized"> {
    // Capture the final artifact/diff revision before the terminal event so
    // history stays append-only and run_finalized remains the last event.
    this.refreshWorkflowArtifacts();
    return this.appendEvent("run_finalized", payload);
  }

  createConnectionStateEvent(): BridgeEventFor<"connection_state"> {
    return this.makeControlEvent("connection_state", {
      connected: true,
      activeClients: this.subscribers.size,
      latestSequence: this.eventLog.latestSequence,
      oldestSequence: this.eventLog.oldestSequence,
    });
  }

  async handleClientMessage(
    raw: string | Uint8Array,
    client?: CommandClientContext,
  ): Promise<void> {
    const parsed = parseCommandBytes(raw);
    if (!parsed.ok) {
      this.appendCommandError(
        parsed.error.commandId,
        parsed.error.commandType,
        parsed.error.code,
        parsed.error.message,
      );
      // A malformed first message (for example a bad resume) must still reach
      // the client; activation flushes the buffered error event.
      client?.completeResume?.();
      return;
    }
    await this.enqueueCommand(parsed.command, client);
  }

  /**
   * CLI / signal-driven shutdown. Not serialized behind browser commands by
   * design: it is used when the host process itself is going away.
   */
  async shutdownDirect(): Promise<unknown> {
    return this.shutdown();
  }

  // -------------------------------------------------------------------------
  // CommandHost implementation
  // -------------------------------------------------------------------------

  getFailureReason(): string | null {
    return this.failureReason;
  }

  async start(): Promise<unknown> {
    const status = this.state.status;
    if (status === "starting" || status === "ready" || status === "streaming") {
      return {
        alreadyStarted: true,
        status,
        sessionId: this.state.sessionId,
        model: this.state.model,
      };
    }
    if (status !== "not_started") {
      throw new RunCommandError("RUN_NOT_STARTABLE", `Cannot start run in status ${status}`);
    }

    const resume = this.pendingResume !== null && !this.resumeCompleted ? this.pendingResume : null;
    this.updateState({ status: "starting", lastError: null });
    let restoreResult: Awaited<ReturnType<typeof restoreCheckpoint>> | null = null;
    try {
      // Run after registration so a failed check reaches the console, before
      // restoring a checkpoint, launching Pi or accepting the objective.
      if (this.config.sandbox) {
        const signal = AbortSignal.timeout(Math.min(this.config.startupTimeoutMs, 10_000));
        await this.config.sandbox.preflight(signal).catch((error: unknown) => {
          this.failureReason = "provider_error";
          throw error;
        });
      }
      if (resume !== null) {
        const context = this.checkpointContext;
        if (
          context === undefined ||
          context.repository === null ||
          this.checkpointDownloader === undefined
        ) {
          throw new CheckpointError(
            "Checkpoint restore requires repository identity and encrypted storage access",
            "CHECKPOINT_FAILED",
          );
        }
        const artifacts = await this.checkpointDownloader(resume.checkpoint);
        restoreResult = await restoreCheckpoint({
          cwd: this.config.cwd,
          sessionDir: this.config.sessionDir,
          repository: context.repository,
          baseSha: context.baseSha,
          model: context.model ?? this.state.model ?? this.config.model ?? null,
          thinkingLevel:
            context.thinkingLevel ?? this.state.thinkingLevel ?? this.config.thinkingLevel ?? null,
          executionMode: this.workflowCapabilities.executionMode,
          versions: {
            bridge: context.versions.bridge ?? BRIDGE_VERSION,
            pi: context.versions.pi ?? null,
            superpowers: context.versions.superpowers ?? null,
            companion: context.versions.companion ?? null,
          },
          expected: resume.checkpoint,
          artifacts,
        });
        this.session.setResumeSessionFile(restoreResult.sessionFile);
      }
      const piState = await this.session.start();
      const model = extractModel(piState.model);
      const thinkingLevel = isThinkingLevel(piState.thinkingLevel)
        ? piState.thinkingLevel
        : (this.config.thinkingLevel ?? null);
      const sessionId = typeof piState.sessionId === "string" ? piState.sessionId : null;
      const sessionFile = typeof piState.sessionFile === "string" ? piState.sessionFile : null;
      this.updateState({
        status: "ready",
        agentActive: false,
        sessionId,
        sessionFile,
        model,
        ...(thinkingLevel !== null ? { thinkingLevel } : {}),
        queue: this.session.getQueue(),
        lastError: null,
      });
      if (resume !== null && restoreResult !== null) {
        const expected = resume.checkpoint;
        if (expected.sessionId === null || sessionId !== expected.sessionId) {
          throw new CheckpointError(
            "Restored Pi session id does not match the checkpoint",
            "CHECKPOINT_CORRUPT",
          );
        }
        if (sessionFile === null) {
          throw new CheckpointError(
            "Restored Pi did not report a session file",
            "CHECKPOINT_CORRUPT",
          );
        }
        try {
          const actualFile = resolve(sessionFile);
          const expectedFile = resolve(restoreResult.sessionFile);
          if (actualFile !== expectedFile) {
            throw new CheckpointError(
              "Restored Pi session file does not match the checkpoint session",
              "CHECKPOINT_CORRUPT",
            );
          }
        } catch (error) {
          if (error instanceof CheckpointError) throw error;
          throw new CheckpointError("Restored Pi session file verification failed", "CHECKPOINT_CORRUPT");
        }
        const entries = await this.session.getEntries(restoreResult.lastEntryId ?? expected.sessionLeafId ?? undefined);
        const leafId = typeof entries.leafId === "string" ? entries.leafId : null;
        if (expected.sessionLeafId !== null && leafId !== expected.sessionLeafId) {
          throw new CheckpointError(
            "Restored Pi session leaf does not match the checkpoint",
            "CHECKPOINT_CORRUPT",
          );
        }
        const restoredCount = this.sessionMessageCount(piState.messageCount);
        if (restoredCount < expected.messageCount) {
          throw new CheckpointError(
            "Restored Pi session messages do not match the checkpoint",
            "CHECKPOINT_CORRUPT",
          );
        }
        let pendingAnswerDelivered = false;
        if (
          resume.pendingAnswer !== null &&
          resume.pendingAnswer.trim().length > 0 &&
          !this.pendingAnswerDelivered
        ) {
          // Mark before sending so a retry/duplicate registration can never send
          // the pending answer twice; at-most-once delivery.
          this.pendingAnswerDelivered = true;
          pendingAnswerDelivered = true;
          await this.prompt(resume.pendingAnswer);
        }
        this.appendEvent("checkpoint_restored", {
          checkpointId: expected.checkpointId,
          sourceRunId: expected.sourceRunId,
          restoredSessionId: sessionId,
          sessionLeafId: leafId,
          messageCount: restoredCount,
          artifactCount: expected.artifacts.length,
          pendingAnswerDelivered,
        });
        this.resumeCompleted = true;
        this.refreshWorkflowArtifacts();
        return {
          alreadyStarted: false,
          status: "ready",
          sessionId: this.state.sessionId,
          sessionFile: this.state.sessionFile,
          model,
          restored: true,
          checkpointId: expected.checkpointId,
          pendingAnswerDelivered,
        };
      }
      this.refreshWorkflowArtifacts();
      return {
        alreadyStarted: false,
        status: "ready",
        sessionId: this.state.sessionId,
        sessionFile: this.state.sessionFile,
        model,
      };
    } catch (error) {
      const resumePhase = resume !== null && !this.resumeCompleted;
      if (resumePhase) {
        this.failureReason = "resume_failed";
        try {
          if (this.session.getLifecycle() === "ready" || this.session.getLifecycle() === "starting") {
            await this.session.shutdown().catch(() => undefined);
          }
        } catch {
          // Best effort cleanup; run is marked failed below.
        }
      }
      this.updateState({
        status: "failed",
        agentActive: false,
        lastError: redactError(error, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv),
      });
      if (resumePhase) {
        const message =
          error instanceof CheckpointError || error instanceof RunCommandError
            ? error.message
            : error instanceof Error
              ? error.message
              : String(error);
        throw new RunCommandError(
          "RESUME_FAILED",
          redactError(message, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv),
        );
      }
      throw error;
    }
  }

  async prompt(message: string, streamingMode?: StreamingMode): Promise<unknown> {
    this.requireReadyOrStreaming();
    const streaming =
      this.state.status === "streaming" || this.state.agentActive || this.session.isStreaming();
    if (streaming && streamingMode === undefined) {
      throw new RunCommandError(
        "STREAMING_MODE_REQUIRED",
        "Agent is streaming; choose steer or follow_up explicitly",
      );
    }
    const effectiveMode = streaming ? streamingMode : undefined;
    const settledBefore = this.settledCount;
    const response = await this.session.prompt(message, effectiveMode);
    const disposition =
      typeof response.data?.disposition === "string" ? response.data.disposition : "unknown";

    if (
      disposition === "started" &&
      this.settledCount === settledBefore &&
      this.state.status === "ready"
    ) {
      this.updateState({ status: "streaming", agentActive: true });
    }

    return { disposition, streamingMode: effectiveMode ?? null };
  }

  async steer(message: string): Promise<unknown> {
    this.requireReadyOrStreaming();
    const response = await this.session.steer(message);
    return {
      disposition:
        typeof response.data?.disposition === "string" ? response.data.disposition : "unknown",
    };
  }

  async followUp(message: string): Promise<unknown> {
    this.requireReadyOrStreaming();
    const response = await this.session.followUp(message);
    return {
      disposition:
        typeof response.data?.disposition === "string" ? response.data.disposition : "unknown",
    };
  }

  async abort(clearQueue: boolean): Promise<unknown> {
    this.requireReadyOrStreaming();
    let cleared: { steering: string[]; followUp: string[] } | null = null;
    if (clearQueue) {
      const data = await this.session.clearQueue();
      this.applyQueue({ steering: [], followUp: [] });
      cleared = {
        steering: boundedStringArray(
          data?.steering,
          EVENT_LIMITS.maxQueueItemChars,
          this.redactEnv,
        ),
        followUp: boundedStringArray(
          data?.followUp,
          EVENT_LIMITS.maxQueueItemChars,
          this.redactEnv,
        ),
      };
    }
    await this.session.abort();
    return { cleared };
  }

  async dialogResponse(requestId: string, response: DialogResponse): Promise<unknown> {
    const dialog = this.dialogs.get(requestId);
    if (!dialog) {
      throw new RunCommandError("DIALOG_NOT_FOUND", `Unknown dialog request: ${requestId}`, {
        requestId,
      });
    }
    if (dialog.status !== "pending") {
      throw new RunCommandError(
        "DIALOG_ALREADY_RESOLVED",
        `Dialog ${requestId} is already ${dialog.status}`,
        { requestId, status: dialog.status },
      );
    }
    const invalid = validateDialogResponse(dialog.method, response);
    if (invalid !== null) {
      throw new RunCommandError("INVALID_DIALOG_RESPONSE", invalid, {
        requestId,
        method: dialog.method,
      });
    }

    await this.session.sendDialogResponse(dialogResponseToPi(requestId, response));
    const resolution = "cancelled" in response ? "cancelled" : "answered";
    dialog.status = resolution;
    if (dialog.timer) {
      clearTimeout(dialog.timer);
      delete dialog.timer;
    }
    this.appendEvent("dialog_resolved", { requestId, resolution });
    this.syncWorkflowProjection();
    this.syncPendingDialogs();
    return { requestId, resolution };
  }

  async resume(
    afterSequence: number,
    runId: string | undefined,
    client: CommandClientContext | undefined,
  ): Promise<unknown> {
    const latest = this.eventLog.latestSequence;
    const oldest = this.eventLog.oldestSequence;
    let effectiveAfter = afterSequence;
    let gapSent = false;

    if (runId !== undefined && runId !== this.runId && afterSequence > 0) {
      client?.sendDirect(
        this.makeControlEvent("replay_gap", {
          reason: "run_changed",
          requestedAfterSequence: afterSequence,
          oldestSequence: oldest,
          latestSequence: latest,
          previousRunId: runId,
        }),
      );
      effectiveAfter = 0;
      gapSent = true;
    } else if (afterSequence > latest) {
      client?.sendDirect(
        this.makeControlEvent("replay_gap", {
          reason: "cursor_ahead",
          requestedAfterSequence: afterSequence,
          oldestSequence: oldest,
          latestSequence: latest,
        }),
      );
      effectiveAfter = 0;
      gapSent = true;
    }

    const replay = this.eventLog.eventsAfter(effectiveAfter);
    if (replay.gap && !gapSent) {
      client?.sendDirect(
        this.makeControlEvent("replay_gap", {
          reason: "cursor_before_oldest",
          requestedAfterSequence: afterSequence,
          oldestSequence: replay.oldestSequence,
          latestSequence: replay.latestSequence,
        }),
      );
    }

    if (client) {
      for (const event of replay.events) {
        client.sendDirect(event);
      }
      // Replay is complete: allow live events and the resume ack to flow.
      client.completeResume?.();
    }

    return {
      replayed: replay.events.length,
      oldestSequence: replay.oldestSequence,
      latestSequence: replay.latestSequence,
      gap: replay.gap,
    };
  }

  async ping(nonce: string | undefined): Promise<unknown> {
    return { nonce: nonce ?? null, latestSequence: this.eventLog.latestSequence };
  }

  async shutdown(): Promise<unknown> {
    if (this.shutdownCompleted || this.state.status === "stopped") {
      this.shutdownCompleted = true;
      return { alreadyStopped: true, status: "stopped" };
    }

    if (this.beforeShutdown) {
      try {
        await this.beforeShutdown(this);
      } catch (error) {
        this.appendDiagnostic(
          "process",
          "warn",
          `Pre-shutdown hook failed: ${redactError(error, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv)}`,
        );
      }
    }

    if (this.state.status === "not_started") {
      this.updateState({ status: "stopped", agentActive: false });
      this.shutdownCompleted = true;
      return { alreadyStopped: false, status: "stopped" };
    }

    this.updateState({ status: "stopping", agentActive: false });
    let exit: unknown = null;
    try {
      exit = await this.session.shutdown();
    } catch (error) {
      this.appendDiagnostic(
        "process",
        "warn",
        `Shutdown completed with error: ${redactError(error, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv)}`,
      );
    }
    this.updateState({ status: "stopped", agentActive: false, pendingDialogIds: [] });
    this.shutdownCompleted = true;
    return { alreadyStopped: false, status: "stopped", exit };
  }

  /**
   * Stops active agent work during checkpoint/deadline handling without going
   * through the public command guard (which intentionally rejects new work
   * once a checkpoint is requested).
   */
  private async abortForCheckpoint(): Promise<void> {
    if (this.session.getLifecycle() !== "ready") return;
    try {
      await this.session.clearQueue();
      this.applyQueue({ steering: [], followUp: [] });
    } catch {
      // Best effort; abort still follows.
    }
    await this.session.abort();
  }

  async checkpoint(reason?: string): Promise<unknown> {
    const summary = await this.performCheckpoint(
      reason ?? "checkpoint_requested",
      this.currentCommandId ?? undefined,
    );
    return {
      checkpointId: summary.checkpointId,
      sourceRunId: summary.sourceRunId,
      artifactCount: summary.artifacts.length,
    };
  }

  get checkpointInProgress(): boolean {
    return this.checkpointRequested;
  }

  canCheckpointOnInactivity(): boolean {
    return !!this.checkpointContext && !!this.checkpointUploader && !this.checkpointRequested &&
      (this.settledCount > 0 || this.resumeCompleted) && this.getCheckpointUnsafeReasons().length === 0;
  }

  private sessionMessageCount(count: number | undefined): number {
    // Pinned Pi reports the active context count in get_state. Asking for the
    // entire transcript can exceed the bounded RPC line size on a long run.
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > 10_000_000) {
      throw new CheckpointError("Invalid Pi session message count", "CHECKPOINT_CORRUPT");
    }
    return count;
  }

  private getCheckpointUnsafeReasons(excludeCommandId?: string): string[] {
    const reasons: string[] = [];
    if (this.state.status !== "ready") reasons.push(`status_${this.state.status}`);
    if (this.state.agentActive) reasons.push("agent_active");
    if (this.session.isStreaming()) reasons.push("agent_streaming");
    if (this.session.getLifecycle() !== "ready") reasons.push("session_not_ready");
    if (this.pendingDialogIds().length > 0) reasons.push("pending_dialogs");
    if (this.activeToolCalls.size > 0) reasons.push("active_tools");
    if (this.state.queue.steering.length > 0 || this.state.queue.followUp.length > 0) {
      reasons.push("queued_messages");
    }
    if (this.session.getPendingRequestCount() > 0) reasons.push("pending_rpc_requests");
    const otherCommands = [...this.activeCommands.keys()].filter(
      (commandId) => commandId !== excludeCommandId,
    );
    if (otherCommands.length > 0) reasons.push("in_flight_commands");
    return reasons;
  }

  /**
   * Captures a checkpoint only at an idle agent_settled safe boundary. On
   * request/deadline an active agent is stopped and given the configured settle
   * timeout; blocking dialogs or unsettled work fail closed and are never
   * captured or restored.
   */
  async performCheckpoint(
    reason: string,
    currentCommandId?: string,
  ): Promise<CheckpointSummary> {
    if (
      this.checkpointRequested ||
      this.checkpointCreated ||
      this.state.status === "stopping" ||
      this.state.status === "stopped"
    ) {
      throw new RunCommandError(
        "CHECKPOINT_FAILED",
        "Checkpoint is already in progress or the run is stopping",
      );
    }
    if (this.state.status === "not_started") {
      throw new RunCommandError("CHECKPOINT_FAILED", "Run has not been started");
    }
    if (this.state.status === "failed") {
      throw new RunCommandError("CHECKPOINT_FAILED", "Run is failed and cannot be checkpointed");
    }
    if (this.checkpointContext === undefined || this.checkpointUploader === undefined) {
      throw new RunCommandError(
        "CHECKPOINT_FAILED",
        "Checkpoint storage is not configured for this run",
      );
    }
    this.checkpointRequested = true;
    try {
      if (
        this.state.agentActive ||
        this.state.status === "streaming" ||
        this.session.isStreaming()
      ) {
        try {
          await this.abortForCheckpoint();
        } catch {
          // The safe-boundary wait below classifies an unresponsive agent.
        }
        const settled = await this.waitForSettled(this.config.checkpointSettleTimeoutMs);
        if (!settled) {
          throw new RunCommandError(
            "CHECKPOINT_UNSAFE_BOUNDARY",
            "Agent did not reach agent_settled before the checkpoint timeout",
            { reasons: ["settle_timeout"] },
          );
        }
      }
      const unsafe = this.getCheckpointUnsafeReasons(currentCommandId);
      if (unsafe.length > 0) {
        throw new RunCommandError(
          "CHECKPOINT_UNSAFE_BOUNDARY",
          "Checkpoint requires an idle agent_settled boundary with no pending dialogs, tools, or RPC commands",
          { reasons: unsafe },
        );
      }
      const piState = await this.session.getState();
      if (piState.isStreaming || piState.isCompacting || piState.pendingMessageCount) {
        throw new RunCommandError("CHECKPOINT_UNSAFE_BOUNDARY", "Pi is still processing work");
      }
      const messageCount = this.sessionMessageCount(piState.messageCount);
      let pendingQuestion: string | null = null;
      for (const event of [...this.eventsSnapshot()].reverse()) {
        if (
          event.type === "message_completed" &&
          event.payload.role === "assistant" &&
          event.payload.text.trim().length > 0
        ) {
          pendingQuestion = event.payload.text;
          break;
        }
      }
      pendingQuestion ??= this.lastAssistantMessageText;
      if (this.resumeCompleted && !this.pendingAnswerDelivered && this.settledCount === 0) {
        pendingQuestion ??= this.pendingResume?.checkpoint.pendingQuestion ?? null;
      }
      const context = this.checkpointContext;
      let captured: Awaited<ReturnType<typeof captureCheckpoint>>;
      try {
        captured = await captureCheckpoint({
          cwd: this.config.cwd,
          sourceRunId: this.runId,
          repository: context.repository,
          baseSha: context.baseSha,
          model: context.model ?? this.state.model ?? this.config.model ?? null,
          thinkingLevel:
            context.thinkingLevel ??
            this.state.thinkingLevel ??
            this.config.thinkingLevel ??
            null,
          executionMode: this.workflowCapabilities.executionMode,
          sessionId: piState.sessionId ?? this.state.sessionId,
          sessionFile: piState.sessionFile ?? this.state.sessionFile,
          sessionDir: this.config.sessionDir,
          messageCount,
          sessionLeafId: async (since) => {
            if (messageCount && !since) {
              throw new CheckpointError("Pi session entry cursor is unavailable", "CHECKPOINT_CORRUPT");
            }
            const entries = await this.session.getEntries(since);
            // Pi reconstructs its leaf from the last persisted entry on startup.
            if (entries.entries.length !== 0 || (entries.leafId ?? undefined) !== since) {
              throw new CheckpointError("Pi session does not match the saved leaf", "CHECKPOINT_UNSAFE_BOUNDARY");
            }
            return entries.leafId ?? null;
          },
          pendingQuestion,
          reason: reason.slice(0, 128),
          lineage: context.lineage,
          versions: context.versions,
          ...(context.now !== undefined ? { now: context.now } : {}),
        });
      } catch (error) {
        if (error instanceof CheckpointError) {
          throw new RunCommandError(
            error.code === "CHECKPOINT_UNSAFE_BOUNDARY"
              ? "CHECKPOINT_UNSAFE_BOUNDARY"
              : "CHECKPOINT_FAILED",
            redactError(error.message, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv),
            { reason: error.code },
          );
        }
        throw error;
      }
      if (this.getCheckpointUnsafeReasons(currentCommandId).length > 0) {
        throw new RunCommandError("CHECKPOINT_UNSAFE_BOUNDARY", "Run left the safe boundary during capture");
      }
      try {
        await this.checkpointUploader(
          captured.summary,
          captured.artifacts.map((artifact) => ({ name: artifact.name, data: artifact.data })),
        );
      } catch (error) {
        throw new RunCommandError(
          "CHECKPOINT_FAILED",
          redactError(
            error instanceof Error ? error.message : String(error),
            EVENT_LIMITS.maxDiagnosticChars,
            this.redactEnv,
          ),
        );
      }
      this.lastCheckpointSummary = captured.summary;
      this.checkpointCreated = true;
      this.appendEvent("checkpoint_created", captured.summary);
      this.updateState({ status: "stopping", agentActive: false, pendingDialogIds: [] });
      return captured.summary;
    } catch (error) {
      if (!this.checkpointCreated) this.checkpointRequested = false;
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Command queue, validation errors and acknowledgements
  // -------------------------------------------------------------------------

  private enqueueCommand(
    command: BrowserCommand,
    client: CommandClientContext | undefined,
  ): Promise<void> {
    // Session mutations are serialized. Dialog responses use their own lane so
    // an extension command whose Pi response waits on a dialog cannot deadlock
    // the response that resolves it. Read-only control commands must not queue
    // behind a long-running session command.
    const lane: "session" | "dialog" | "control" =
      command.type === "dialog_response"
        ? "dialog"
        : command.type === "resume" || command.type === "ping"
          ? "control"
          : "session";

    const previous = this.inFlightCommands.get(command.commandId);
    const lanePromise = this.laneQueues[lane];
    const task = lanePromise.then(async () => {
      if (previous) await previous.catch(() => undefined);
      await this.processCommand(command, client);
    });
    const settle = task.then(
      () => undefined,
      () => undefined,
    );
    this.laneQueues[lane] = settle;
    this.inFlightCommands.set(command.commandId, settle);
    void settle.finally(() => {
      if (this.inFlightCommands.get(command.commandId) === settle) {
        this.inFlightCommands.delete(command.commandId);
      }
    });
    return task;
  }

  private async processCommand(
    command: BrowserCommand,
    client: CommandClientContext | undefined,
  ): Promise<void> {
    const previous = this.commandOutcomes.get(command.commandId);
    if (previous) {
      if (previous.commandType !== command.type) {
        this.appendCommandError(
          command.commandId,
          command.type,
          "DUPLICATE_COMMAND_ID",
          "commandId was already used for a different command",
        );
        if (command.type === "resume") client?.completeResume?.();
        return;
      }
      if (previous.ok) {
        this.appendEvent("command_ack", {
          commandId: command.commandId,
          commandType: command.type,
          duplicate: true,
          ...(previous.data !== undefined ? { data: previous.data } : {}),
        });
      } else {
        this.appendEvent("command_error", {
          commandId: command.commandId,
          commandType: command.type,
          code: previous.error.code,
          message: previous.error.message,
          ...(previous.error.details !== undefined
            ? { details: previous.error.details }
            : {}),
        });
      }
      if (command.type === "resume") client?.completeResume?.();
      return;
    }

    const mutatingLane =
      command.type !== "resume" &&
      command.type !== "ping";
    this.currentCommandId = command.commandId;
    if (mutatingLane) this.activeCommands.set(command.commandId, command.type);
    try {
      if (mutatingLane && this.checkpointRequested) {
        throw new RunCommandError("RUN_STOPPING", "Checkpoint is in progress");
      }
      const data = await executeCommand(this, command, client);
      this.rememberOutcome(command.commandId, {
        commandType: command.type,
        ok: true,
        ...(data !== undefined ? { data } : {}),
      });
      this.appendEvent("command_ack", {
        commandId: command.commandId,
        commandType: command.type,
        ...(data !== undefined ? { data } : {}),
      });
      if (command.type === "resume") client?.completeResume?.();
      if (command.type === "shutdown") {
        this.onShutdownRequested?.();
      }
      if (command.type === "checkpoint" && this.lastCheckpointSummary !== null) {
        this.onCheckpointRequested?.(this.lastCheckpointSummary);
      }
    } catch (error) {
      const mapped = this.mapCommandError(error);
      this.rememberOutcome(command.commandId, {
        commandType: command.type,
        ok: false,
        error: mapped,
      });
      this.appendEvent("command_error", {
        commandId: command.commandId,
        commandType: command.type,
        code: mapped.code,
        message: mapped.message,
        ...(mapped.details !== undefined ? { details: mapped.details } : {}),
      });
      if (command.type === "resume") client?.completeResume?.();
    } finally {
      if (mutatingLane) this.activeCommands.delete(command.commandId);
      if (this.currentCommandId === command.commandId) this.currentCommandId = null;
    }
  }

  private rememberOutcome(commandId: string, outcome: StoredOutcome): void {
    this.commandOutcomes.delete(commandId);
    this.commandOutcomes.set(commandId, outcome);
    while (this.commandOutcomes.size > LIMITS.maxCommandDedupeEntries) {
      const oldest = this.commandOutcomes.keys().next();
      if (oldest.done) break;
      this.commandOutcomes.delete(oldest.value);
    }
  }

  private mapCommandError(error: unknown): {
    code: ErrorCode;
    message: string;
    details?: unknown;
  } {
    if (error instanceof RunCommandError) {
      return {
        code: error.code,
        message: redactError(error.message, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv),
        ...(error.details !== undefined ? { details: error.details } : {}),
      };
    }
    if (error instanceof CheckpointError) {
      return {
        code:
          error.code === "CHECKPOINT_UNSAFE_BOUNDARY"
            ? "CHECKPOINT_UNSAFE_BOUNDARY"
            : "CHECKPOINT_FAILED",
        message: redactError(error.message, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv),
        details: { reason: error.code },
      };
    }
    if (error instanceof PiCommandError) {
      return {
        code: "PI_COMMAND_FAILED",
        message: redactError(error.message, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv),
      };
    }
    if (error instanceof PiRequestTimeoutError) {
      return {
        code: "PI_TIMEOUT",
        message: redactError(error.message, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv),
      };
    }
    if (error instanceof PiProcessExitError) {
      return {
        code: "PI_UNAVAILABLE",
        message: redactError(error.message, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv),
      };
    }
    if (error instanceof PiClientUnavailableError || error instanceof PiSessionStateError) {
      return {
        code: "PI_UNAVAILABLE",
        message: redactError(error.message, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv),
      };
    }
    return {
      code: "INTERNAL_ERROR",
      message: redactError(error, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv),
    };
  }

  private appendCommandError(
    commandId: string | undefined,
    commandType: string | undefined,
    code: ErrorCode,
    message: string,
    details?: unknown,
  ): void {
    this.appendEvent("command_error", {
      ...(commandId !== undefined ? { commandId } : {}),
      ...(commandType !== undefined ? { commandType } : {}),
      code,
      message: redactError(message, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv),
      ...(details !== undefined ? { details } : {}),
    });
  }

  private requireReadyOrStreaming(): void {
    if (this.checkpointRequested) {
      throw new RunCommandError("RUN_STOPPING", "Checkpoint is in progress");
    }
    const status = this.state.status;
    if (status === "not_started") {
      throw new RunCommandError("RUN_NOT_STARTED", "Run has not been started");
    }
    if (status === "failed") {
      throw new RunCommandError(
        "PI_UNAVAILABLE",
        this.state.lastError ?? "Pi process is not available",
      );
    }
    if (status === "stopping" || status === "stopped") {
      throw new RunCommandError("RUN_STOPPING", `Run is ${status}`);
    }
    if (status !== "ready" && status !== "streaming") {
      throw new RunCommandError("PI_UNAVAILABLE", `Run is ${status}`);
    }
  }

  // -------------------------------------------------------------------------
  // Event log, subscriptions and state snapshots
  // -------------------------------------------------------------------------

  private appendEvent<T extends EventType>(
    type: T,
    payload: EventPayloads[T],
  ): BridgeEventFor<T> {
    const sequence = this.eventLog.latestSequence + 1;
    const event = {
      protocolVersion: PROTOCOL_VERSION,
      runId: this.runId,
      sequence,
      timestamp: new Date().toISOString(),
      type,
      payload,
    } as BridgeEventFor<T>;
    this.eventLog.append(event);
    this.workflowEvidence.record(event);
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber(event);
      } catch {
        // A failed subscriber must not interrupt event persistence or Pi draining.
      }
    }
    return event;
  }

  private makeControlEvent<T extends "connection_state" | "replay_gap">(
    type: T,
    payload: EventPayloads[T],
  ): BridgeEventFor<T> {
    if (!CONNECTION_SCOPED_EVENTS.has(type)) {
      throw new Error(`${type} is not a connection-scoped event`);
    }
    return {
      protocolVersion: PROTOCOL_VERSION,
      runId: this.runId,
      sequence: 0,
      timestamp: new Date().toISOString(),
      type,
      payload,
    } as BridgeEventFor<T>;
  }

  private copyState(): RunStatePayload {
    return {
      ...this.state,
      queue: {
        steering: [...this.state.queue.steering],
        followUp: [...this.state.queue.followUp],
      },
      pendingDialogIds: [...this.state.pendingDialogIds],
    };
  }

  private updateState(patch: Partial<RunStatePayload>): void {
    const next: RunStatePayload = {
      ...this.state,
      ...patch,
      queue:
        patch.queue !== undefined
          ? {
              steering: [...patch.queue.steering],
              followUp: [...patch.queue.followUp],
            }
          : this.state.queue,
      pendingDialogIds:
        patch.pendingDialogIds !== undefined
          ? [...patch.pendingDialogIds]
          : this.state.pendingDialogIds,
    };
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    this.appendEvent("run_state", this.copyState());
  }

  private appendDiagnostic(
    source: "stderr" | "protocol" | "process" | "extension",
    level: "debug" | "info" | "warn" | "error",
    message: string,
  ): void {
    const bounded = redactText(message, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv).text;
    this.appendEvent("diagnostic", { level, source, message: bounded });
  }

  // -------------------------------------------------------------------------
  // Phase 3 workflow projections, companion reports, and bounded artifacts
  // -------------------------------------------------------------------------

  private syncWorkflowProjection(): void {
    const snapshot = buildWorkflowProjection(
      this.workflowEvidenceSnapshot(),
      this.workflowCapabilities,
    );
    const signature = workflowProjectionSignature(snapshot);
    if (signature === this.lastWorkflowSignature) return;
    this.lastWorkflowSignature = signature;
    this.lastWorkflowProjection = snapshot;
    this.appendEvent("workflow_projection", snapshot);
  }

  private emitWorkflowReport(report: WorkflowReportPayload): void {
    if (report.reportType === "verification") {
      const command = normalizeVerificationCommand(report.command);
      if (!command) return;
      report = {
        ...report,
        command: redactText(command, WORKFLOW_LIMITS.maxCommandChars, this.redactEnv).text,
        suite: report.suite === null
          ? null
          : redactText(report.suite, WORKFLOW_LIMITS.maxSuiteChars, this.redactEnv).text,
        evidence: redactText(report.evidence, WORKFLOW_LIMITS.maxEvidenceChars, this.redactEnv).text,
      };
    }
    this.appendEvent("workflow_report", report);
    this.syncWorkflowProjection();
  }

  private emitWorkflowArtifact(snapshot: WorkflowArtifactSnapshot): void {
    this.appendEvent("workflow_artifact", snapshot);
    this.syncWorkflowProjection();
  }

  private refreshWorkflowArtifacts(): void {
    const timestamp = new Date().toISOString();
    try {
      const discovered = collectKnownArtifactSnapshots(this.config.cwd, {
        env: this.redactEnv,
        observedAt: timestamp,
      });
      for (const snapshot of discovered.snapshots) {
        const previous = this.workflowSnapshots.get(snapshot.path);
        if (snapshotsEquivalent(previous, snapshot)) continue;
        this.workflowSnapshots.set(snapshot.path, snapshot);
        this.emitWorkflowArtifact(snapshot);
      }
      const diff = collectGitDiffSnapshot(this.config.cwd, {
        env: this.redactEnv,
        observedAt: timestamp,
      });
      if (diff !== null) {
        const previous = this.workflowSnapshots.get(diff.path);
        if (!snapshotsEquivalent(previous, diff)) {
          this.workflowSnapshots.set(diff.path, diff);
          this.emitWorkflowArtifact(diff);
        }
      }
    } catch {
      // Artifact discovery is bounded and best-effort; it never breaks Pi.
    }
  }

  private handleWorkflowToolStart(
    toolCallId: string,
    toolName: string,
    args: unknown,
  ): void {
    if (detectCapabilityTool(toolName) !== null) {
      // tool_start has already been appended by the caller; refresh projection
      // so observed subagent/task capabilities surface immediately.
      this.syncWorkflowProjection();
    }
    this.pendingToolCalls.set(toolCallId, { toolName, args });
    if (this.pendingToolCalls.size > 512) {
      const oldest = this.pendingToolCalls.keys().next();
      if (!oldest.done) this.pendingToolCalls.delete(oldest.value);
    }
    const companion = parseCompanionToolStart(toolName, toolCallId, args);
    if (companion !== null) {
      this.pendingCompanionCalls.set(toolCallId, companion);
      if (companion.tool === "request_superpowers_approval") {
        if (companion.args.kind === "finish" && this.factoryPolicy) {
          const options = this.factoryPolicy();
          const policy = options.supervisionPolicy;
          const evidence = deriveFactoryPolicyEvidence(this.workflowEvidenceSnapshot(), options);
          const missing = missingFactoryPrerequisites(factoryGatesFromEvidence(evidence, policy), policy);
          if (missing.length) {
            companion.missingPrerequisites = missing;
            this.appendDiagnostic("extension", "warn", `Finish approval blocked. Missing: ${missing.join(", ")}.`);
            return;
          }
        }
        this.emitWorkflowReport(companion.pendingReport);
        if (
          companion.args.kind === "finish" &&
          this.onFinishApprovalRequested !== undefined &&
          !this.requestedFinishCandidates.has(toolCallId)
        ) {
          this.requestedFinishCandidates.add(toolCallId);
          if (this.requestedFinishCandidates.size > 128) {
            const oldest = this.requestedFinishCandidates.values().next();
            if (!oldest.done) this.requestedFinishCandidates.delete(oldest.value);
          }
          try {
            this.onFinishApprovalRequested({ toolCallId });
          } catch {
            // Candidate capture hooks are bounded and must never break Pi.
          }
        }
      }
    }
  }

  private handleWorkflowToolEnd(
    toolCallId: string,
    toolName: string,
    result: unknown,
    isError: boolean,
  ): void {
    const generic = this.pendingToolCalls.get(toolCallId) ?? null;
    this.pendingToolCalls.delete(toolCallId);
    const companion = this.pendingCompanionCalls.get(toolCallId) ?? null;
    this.pendingCompanionCalls.delete(toolCallId);
    if (companion !== null) {
      const report = parseCompanionToolEnd(companion, result, isError);
      if (report !== null) this.emitWorkflowReport(report);
    } else if (generic !== null) {
      const observed = detectObservedVerification(toolName, generic.args);
      if (observed !== null) {
        this.emitWorkflowReport(
          makeObservedVerificationReport(toolName, toolCallId, observed.command, isError),
        );
      }
    }
    if (ARTIFACT_REFRESH_TOOLS.has(toolName.toLowerCase())) {
      this.refreshWorkflowArtifacts();
    }
  }

  private captureUsageCost(event: PiSessionEvent): void {
    const eventRecord = event as Record<string, unknown>;
    const candidates: unknown[] = [eventRecord.usage];
    const message = eventRecord.message;
    if (typeof message === "object" && message !== null) {
      candidates.push((message as Record<string, unknown>).usage);
    }
    for (const candidate of candidates) {
      if (typeof candidate !== "object" || candidate === null) continue;
      const cost = (candidate as Record<string, unknown>).cost;
      if (typeof cost === "object" && cost !== null) {
        const total = (cost as Record<string, unknown>).total;
        if (typeof total === "number" && Number.isFinite(total) && total >= 0) {
          this.pendingCostUsd = Math.min(total, 10_000_000);
          return;
        }
      }
      const totalCost = (candidate as Record<string, unknown>).totalCost;
      if (typeof totalCost === "number" && Number.isFinite(totalCost) && totalCost >= 0) {
        this.pendingCostUsd = Math.min(totalCost, 10_000_000);
        return;
      }
    }
  }

  private flushCostState(): void {
    if (this.pendingCostUsd === undefined) return;
    if (this.state.costUsd === this.pendingCostUsd) return;
    this.updateState({ costUsd: this.pendingCostUsd });
  }

  private applyQueue(queue: QueueSnapshot): void {
    const normalized: QueueSnapshot = {
      steering: boundedStringArray(queue.steering, EVENT_LIMITS.maxQueueItemChars, this.redactEnv),
      followUp: boundedStringArray(queue.followUp, EVENT_LIMITS.maxQueueItemChars, this.redactEnv),
    };
    this.appendEvent("queue_update", normalized);
    this.updateState({ queue: normalized });
  }

  private pendingDialogIds(): string[] {
    const ids: string[] = [];
    for (const dialog of this.dialogs.values()) {
      if (dialog.status === "pending") ids.push(dialog.requestId);
    }
    return ids;
  }

  private syncPendingDialogs(): void {
    this.updateState({ pendingDialogIds: this.pendingDialogIds() });
  }

  // -------------------------------------------------------------------------
  // Pi event translation
  // -------------------------------------------------------------------------

  private onPiDiagnostic(diagnostic: PiDiagnostic): void {
    const source: "stderr" | "protocol" | "process" =
      diagnostic.source === "stderr" || diagnostic.source === "process"
        ? diagnostic.source
        : "protocol";
    this.appendDiagnostic(source, diagnostic.level, diagnostic.message);
  }

  private onPiExit(exit: PiSessionExit): void {
    this.expirePendingDialogs();
    this.lastToolPreviewAt.clear();
    this.activeMessage = null;

    const payload: EventPayloads["process_exit"] = {
      code: exit.info.code,
      signal: exit.info.signal,
      expected: exit.expected,
      ...(exit.info.error !== undefined
        ? {
            error: redactError(
              exit.info.error,
              EVENT_LIMITS.maxDiagnosticChars,
              this.redactEnv,
            ),
          }
        : {}),
    };
    this.appendEvent("process_exit", payload);

    if (exit.expected) {
      if (this.state.status === "stopping" || this.state.status === "stopped") {
        this.updateState({ status: "stopped", agentActive: false, pendingDialogIds: [] });
      }
      return;
    }

    const detail =
      exit.info.error ??
      `code ${exit.info.code ?? "null"}, signal ${exit.info.signal ?? "null"}`;
    this.updateState({
      status: "failed",
      agentActive: false,
      pendingDialogIds: [],
      lastError: redactError(
        `Pi process exited unexpectedly (${detail})`,
        EVENT_LIMITS.maxDiagnosticChars,
        this.redactEnv,
      ),
    });
  }

  private onPiEvent(event: PiSessionEvent): void {
    this.captureUsageCost(event);
    switch (event.type) {
      case "message_start":
        this.handleMessageStart(event);
        break;
      case "message_update":
        this.handleMessageUpdate(event);
        break;
      case "message_end":
        this.handleMessageEnd(event);
        break;
      case "tool_execution_start":
        this.handleToolStart(event);
        break;
      case "tool_execution_update":
        this.handleToolUpdate(event);
        break;
      case "tool_execution_end":
        this.handleToolEnd(event);
        break;
      case "queue_update":
        this.handleQueueUpdate(event);
        break;
      case "agent_start":
        this.appendEvent("agent_start", {});
        this.updateState({ status: "streaming", agentActive: true });
        break;
      case "agent_end":
        this.appendEvent("agent_end", { willRetry: event.willRetry === true });
        break;
      case "agent_settled": {
        const aborted = event.aborted === true;
        this.settledCount += 1;
        this.activeMessage = null;
        this.appendEvent("agent_settled", { aborted });
        this.updateState({
          status: this.state.status === "stopping" ? "stopping" : "ready",
          agentActive: false,
        });
        if (this.state.queue.steering.length > 0 || this.state.queue.followUp.length > 0) {
          this.applyQueue({ steering: [], followUp: [] });
        }
        this.flushCostState();
        this.refreshWorkflowArtifacts();
        break;
      }
      case "auto_retry_start":
        this.appendEvent("retry", {
          phase: "start",
          ...(numberOrUndefined(event.attempt) !== undefined
            ? { attempt: numberOrUndefined(event.attempt) }
            : {}),
          ...(numberOrUndefined(event.maxAttempts) !== undefined
            ? { maxAttempts: numberOrUndefined(event.maxAttempts) }
            : {}),
          ...(numberOrUndefined(event.delayMs) !== undefined
            ? { delayMs: numberOrUndefined(event.delayMs) }
            : {}),
          ...(typeof event.errorMessage === "string"
            ? {
                errorMessage: redactText(
                  event.errorMessage,
                  EVENT_LIMITS.maxDiagnosticChars,
                  this.redactEnv,
                ).text,
              }
            : {}),
        });
        break;
      case "auto_retry_end":
        this.appendEvent("retry", {
          phase: "end",
          ...(numberOrUndefined(event.attempt) !== undefined
            ? { attempt: numberOrUndefined(event.attempt) }
            : {}),
          ...(typeof event.success === "boolean" ? { success: event.success } : {}),
          ...(typeof event.finalError === "string"
            ? {
                finalError: redactText(
                  event.finalError,
                  EVENT_LIMITS.maxDiagnosticChars,
                  this.redactEnv,
                ).text,
              }
            : {}),
        });
        break;
      case "compaction_start":
        this.appendEvent("compaction", {
          phase: "start",
          ...(typeof event.reason === "string" ? { reason: event.reason.slice(0, 64) } : {}),
        });
        break;
      case "compaction_end":
        this.appendEvent("compaction", {
          phase: "end",
          ...(typeof event.reason === "string" ? { reason: event.reason.slice(0, 64) } : {}),
          ...(typeof event.aborted === "boolean" ? { aborted: event.aborted } : {}),
          ...(typeof event.willRetry === "boolean" ? { willRetry: event.willRetry } : {}),
          ...(typeof event.errorMessage === "string"
            ? {
                errorMessage: redactText(
                  event.errorMessage,
                  EVENT_LIMITS.maxDiagnosticChars,
                  this.redactEnv,
                ).text,
              }
            : {}),
        });
        break;
      case "extension_error": {
        const pathText = typeof event.extensionPath === "string" ? event.extensionPath : "extension";
        const eventName = typeof event.event === "string" ? event.event : "unknown";
        const errorText = typeof event.error === "string" ? event.error : String(event.error);
        this.appendDiagnostic(
          "extension",
          "error",
          `${pathText} (${eventName}): ${errorText}`,
        );
        break;
      }
      case "turn_start":
      case "turn_end":
      case "entry_appended":
      case "session_info_changed":
      case "thinking_level_changed":
      case "bash_execution_update":
      case "summarization_retry_scheduled":
      case "summarization_retry_attempt_start":
      case "summarization_retry_finished":
        break;
      default:
        if (typeof event.type === "string") {
          this.appendDiagnostic("protocol", "debug", `Ignoring Pi event type: ${event.type}`);
        }
        break;
    }
  }

  private handleMessageStart(event: PiSessionEvent): void {
    const message = event.message;
    if (typeof message !== "object" || message === null) return;
    const msg = message as PiMessage;
    const role = typeof msg.role === "string" ? msg.role : "unknown";
    const timestamp = typeof msg.timestamp === "number" ? msg.timestamp : undefined;
    this.activeMessage = {
      id: this.newMessageId(role),
      role,
      ...(timestamp !== undefined ? { timestamp } : {}),
    };
  }

  private handleMessageUpdate(event: PiSessionEvent): void {
    const update = event.assistantMessageEvent;
    if (typeof update !== "object" || update === null) return;
    const ev = update as PiAssistantMessageEvent;

    switch (ev.type) {
      case "text_delta":
      case "thinking_delta": {
        const kind = ev.type === "text_delta" ? "text" : "thinking";
        const delta = typeof ev.delta === "string" ? ev.delta : "";
        if (delta.length === 0) return;
        const messageId = this.ensureAssistantMessageId();
        const maxChars =
          kind === "text" ? EVENT_LIMITS.maxMessageTextChars : EVENT_LIMITS.maxThinkingChars;
        const bounded = redactText(delta, maxChars, this.redactEnv).text;
        this.appendEvent("assistant_delta", {
          messageId,
          contentIndex: normalizeContentIndex(ev.contentIndex),
          delta: bounded,
          kind,
        });
        break;
      }
      case "text_end":
      case "thinking_end": {
        const kind = ev.type === "text_end" ? "text" : "thinking";
        const content = typeof ev.content === "string" ? ev.content : "";
        if (content.length === 0) return;
        const messageId = this.ensureAssistantMessageId();
        const maxChars =
          kind === "text" ? EVENT_LIMITS.maxMessageTextChars : EVENT_LIMITS.maxThinkingChars;
        const bounded = redactText(content, maxChars, this.redactEnv).text;
        this.appendEvent("message_block_completed", {
          messageId,
          contentIndex: normalizeContentIndex(ev.contentIndex),
          kind,
          content: bounded,
        });
        break;
      }
      case "error": {
        const detail =
          typeof ev.reason === "string"
            ? ev.reason
            : typeof ev.error === "string"
              ? ev.error
              : "provider stream error";
        this.appendDiagnostic("protocol", "warn", `Pi stream error: ${detail}`);
        break;
      }
      default:
        break;
    }
  }

  private handleMessageEnd(event: PiSessionEvent): void {
    const message = event.message;
    if (typeof message !== "object" || message === null) return;
    const msg = message as PiMessage;
    const role = typeof msg.role === "string" ? msg.role : "unknown";

    let messageId: string;
    if (this.activeMessage && this.activeMessage.role === role) {
      messageId = this.activeMessage.id;
    } else {
      messageId = this.newMessageId(role);
    }
    if (this.activeMessage && this.activeMessage.id === messageId) {
      this.activeMessage = null;
    }

    if (role !== "user" && role !== "assistant") return;

    const { text, thinking } = extractMessageText(msg.content);
    const boundedText = redactText(text, EVENT_LIMITS.maxMessageTextChars, this.redactEnv);
    const boundedThinking = redactText(
      thinking,
      EVENT_LIMITS.maxThinkingChars,
      this.redactEnv,
    );
    const errorMessage =
      typeof msg.errorMessage === "string"
        ? redactText(msg.errorMessage, EVENT_LIMITS.maxDiagnosticChars, this.redactEnv).text
        : undefined;
    const stopReason = typeof msg.stopReason === "string" ? msg.stopReason.slice(0, 128) : undefined;

    const hasThinking = boundedThinking.text.length > 0;
    if (
      role === "assistant" &&
      boundedText.text.length === 0 &&
      !hasThinking &&
      errorMessage === undefined &&
      (stopReason === "toolUse" || stopReason === undefined)
    ) {
      return;
    }

    if (role === "assistant" && boundedText.text.trim().length > 0) {
      this.lastAssistantMessageText = boundedText.text.slice(
        0,
        CHECKPOINT_LIMITS.maxPendingQuestionChars,
      );
    }

    this.appendEvent("message_completed", {
      messageId,
      role,
      text: boundedText.text,
      ...(hasThinking ? { thinking: boundedThinking.text } : {}),
      ...(stopReason !== undefined ? { stopReason } : {}),
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(boundedText.truncated || boundedThinking.truncated ? { truncated: true } : {}),
    });
    this.flushCostState();
  }

  private handleToolStart(event: PiSessionEvent): void {
    const toolCallId = this.toolCallId(event.toolCallId);
    const toolName = this.toolName(event.toolName);
    const args = redactValue(event.args ?? null, EVENT_LIMITS.maxToolValueChars, this.redactEnv);
    this.activeToolCalls.add(toolCallId);
    this.appendEvent("tool_start", { toolCallId, toolName, args });
    this.handleWorkflowToolStart(toolCallId, toolName, event.args ?? null);
  }

  private handleToolUpdate(event: PiSessionEvent): void {
    const toolCallId = this.toolCallId(event.toolCallId);
    // Drop cumulative chunks before serialization and sequence allocation.
    const now = performance.now();
    const previous = this.lastToolPreviewAt.get(toolCallId);
    if (previous !== undefined && now - previous < TOOL_UPDATE_INTERVAL_MS) return;
    if (this.lastToolPreviewAt.size >= MAX_TOOL_PREVIEWS) {
      for (const [id, time] of this.lastToolPreviewAt) {
        if (now - time >= TOOL_UPDATE_INTERVAL_MS) this.lastToolPreviewAt.delete(id);
      }
      if (this.lastToolPreviewAt.size >= MAX_TOOL_PREVIEWS) return;
    }
    this.lastToolPreviewAt.set(toolCallId, now);
    this.appendEvent("tool_update", {
      toolCallId,
      toolName: this.toolName(event.toolName),
      partialResult: redactToolPreview(event.partialResult ?? null, this.redactEnv),
    });
  }

  private handleToolEnd(event: PiSessionEvent): void {
    const toolCallId = this.toolCallId(event.toolCallId);
    const toolName = this.toolName(event.toolName);
    this.activeToolCalls.delete(toolCallId);
    this.lastToolPreviewAt.delete(toolCallId);
    const result = redactValue(event.result ?? null, EVENT_LIMITS.maxToolValueChars, this.redactEnv);
    const durationMs = numberOrUndefined(event.durationMs);
    this.appendEvent("tool_end", {
      toolCallId,
      toolName,
      result,
      isError: event.isError === true,
      ...(durationMs !== undefined && durationMs >= 0 ? { durationMs } : {}),
    });
    this.handleWorkflowToolEnd(toolCallId, toolName, event.result ?? null, event.isError === true);
  }

  private handleQueueUpdate(event: PiSessionEvent): void {
    const steering = boundedStringArray(
      event.steering,
      EVENT_LIMITS.maxQueueItemChars,
      this.redactEnv,
    );
    const followUp = boundedStringArray(
      event.followUp,
      EVENT_LIMITS.maxQueueItemChars,
      this.redactEnv,
    );
    this.applyQueue({ steering, followUp });
  }

  private newMessageId(role: string): string {
    this.messageCounter += 1;
    return `${this.runId}:msg:${this.messageCounter}:${role}`;
  }

  private ensureAssistantMessageId(): string {
    if (!this.activeMessage || this.activeMessage.role !== "assistant") {
      this.activeMessage = {
        id: this.newMessageId("assistant"),
        role: "assistant",
      };
    }
    return this.activeMessage.id;
  }

  private toolCallId(value: unknown): string {
    if (typeof value === "string" && value.length > 0) {
      return value.slice(0, EVENT_LIMITS.maxIdChars);
    }
    this.toolCounter += 1;
    return `${this.runId}:tool:${this.toolCounter}`;
  }

  private toolName(value: unknown): string {
    const raw = typeof value === "string" && value.length > 0 ? value : "unknown";
    return redactText(raw, EVENT_LIMITS.maxToolNameChars, this.redactEnv).text;
  }

  // -------------------------------------------------------------------------
  // Extension UI requests and dialogs
  // -------------------------------------------------------------------------

  private onPiUiRequest(request: PiExtensionUiRequest): void {
    if (typeof request.id !== "string" || request.id.length === 0) {
      this.appendDiagnostic("extension", "warn", "Ignoring extension UI request without id");
      return;
    }
    if (typeof request.method !== "string" || !SUPPORTED_UI_METHODS.has(request.method)) {
      this.appendDiagnostic(
        "extension",
        "warn",
        `Ignoring unsupported extension UI method: ${String(request.method).slice(0, 64)}`,
      );
      return;
    }

    const requestId = request.id.slice(0, LIMITS.maxRequestIdLength);
    if (DIALOG_METHODS.has(request.method)) {
      const existing = this.dialogs.get(requestId);
      if (existing) {
        this.appendDiagnostic(
          "extension",
          "warn",
          `Duplicate extension UI request id: ${requestId}`,
        );
        if (existing.status !== "pending") {
          void this.session
            .sendDialogResponse({
              type: "extension_ui_response",
              id: requestId,
              cancelled: true,
            })
            .catch(() => undefined);
        }
        return;
      }

      // The companion uses a reserved, tool-correlated RPC input to read gate
      // names. It is never broadcast, logged as a dialog, or used as approval.
      if (request.method === "input" && request.title === FACTORY_FINISH_CHECK_TITLE) {
        const call = typeof request.placeholder === "string"
          ? this.pendingCompanionCalls.get(request.placeholder)
          : undefined;
        const paired = this.factoryPolicy && call?.tool === "request_superpowers_approval" &&
          call.args.kind === "finish";
        const missing = paired ? call.missingPrerequisites : undefined;
        void this.session.sendDialogResponse({
          type: "extension_ui_response",
          id: requestId,
          ...(paired ? { value: missing ? `missing:${missing.join(",")}` : "ready" } : { cancelled: true }),
        }).catch(() => undefined);
        return;
      }

      // Older companions may attempt the dialog directly. A premature finish
      // cannot be paired with an operator response or a publication candidate.
      if (this.factoryPolicy && typeof request.title === "string" && request.title.startsWith("Finish approval")) {
        for (const call of this.pendingCompanionCalls.values()) {
          if (call.tool !== "request_superpowers_approval" || !call.missingPrerequisites) continue;
          if (request.title === `Finish approval: ${call.args.summary}` || request.title === "Finish approval") {
            void this.session.sendDialogResponse({ type: "extension_ui_response", id: requestId, cancelled: true })
              .catch(() => undefined);
            return;
          }
        }
      }

      if (this.pendingDialogIds().length >= LIMITS.maxPendingDialogs) {
        this.appendDiagnostic(
          "extension",
          "warn",
          "Too many pending dialogs; cancelling new dialog request",
        );
        void this.session
          .sendDialogResponse({
            type: "extension_ui_response",
            id: requestId,
            cancelled: true,
          })
          .catch(() => undefined);
        return;
      }

      const method = request.method as DialogMethod;
      const payload = this.buildUiPayload(requestId, request);
      const record: DialogRecord = { requestId, method, status: "pending" };
      if (
        typeof payload.timeout === "number" &&
        payload.timeout > 0 &&
        payload.timeout <= 86_400_000
      ) {
        record.timer = setTimeout(() => this.expireDialog(requestId), payload.timeout);
        record.timer.unref?.();
      }
      this.dialogs.set(requestId, record);
      this.pruneResolvedDialogs();

      this.appendEvent("extension_ui_request", payload);
      this.syncWorkflowProjection();
      this.syncPendingDialogs();
      return;
    }

    this.appendEvent("extension_ui_request", this.buildUiPayload(requestId, request));
  }

  private buildUiPayload(
    requestId: string,
    request: PiExtensionUiRequest,
  ): ExtensionUiRequestPayload {
    const method = request.method as ExtensionUiRequestPayload["method"];
    const base: ExtensionUiRequestPayload = { requestId, method };
    const withOptional = <K extends keyof ExtensionUiRequestPayload>(
      key: K,
      value: ExtensionUiRequestPayload[K] | undefined,
    ): void => {
      if (value !== undefined) base[key] = value;
    };
    const boundedString = (value: unknown, max: number = EVENT_LIMITS.maxDialogFieldChars) =>
      typeof value === "string"
        ? redactText(value, max, this.redactEnv).text
        : undefined;

    switch (method) {
      case "select":
        withOptional("title", boundedString(request.title));
        withOptional("options", boundedOptionalArray(request.options, this.redactEnv));
        withOptional("timeout", boundedTimeout(request.timeout));
        break;
      case "confirm":
        withOptional("title", boundedString(request.title));
        withOptional("message", boundedString(request.message));
        withOptional("timeout", boundedTimeout(request.timeout));
        break;
      case "input":
        withOptional("title", boundedString(request.title));
        withOptional("placeholder", boundedString(request.placeholder));
        withOptional("timeout", boundedTimeout(request.timeout));
        break;
      case "editor":
        withOptional("title", boundedString(request.title));
        withOptional("prefill", boundedString(request.prefill));
        withOptional("timeout", boundedTimeout(request.timeout));
        break;
      case "notify": {
        withOptional("message", boundedString(request.message) ?? "");
        const notifyType =
          request.notifyType === "warning" || request.notifyType === "error"
            ? request.notifyType
            : "info";
        withOptional("notifyType", notifyType);
        break;
      }
      case "setStatus":
        withOptional("statusKey", boundedString(request.statusKey, 256) ?? "extension");
        withOptional("statusText", boundedString(request.statusText));
        break;
      case "setWidget":
        withOptional("widgetKey", boundedString(request.widgetKey, 256) ?? "extension");
        withOptional("widgetLines", boundedOptionalArray(request.widgetLines, this.redactEnv));
        withOptional(
          "widgetPlacement",
          request.widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor",
        );
        break;
      case "setTitle":
        withOptional("title", boundedString(request.title));
        break;
      case "set_editor_text":
        withOptional("text", boundedString(request.text));
        break;
      default:
        break;
    }
    return base;
  }

  private expireDialog(requestId: string): void {
    const dialog = this.dialogs.get(requestId);
    if (!dialog || dialog.status !== "pending") return;
    dialog.status = "expired";
    if (dialog.timer) {
      clearTimeout(dialog.timer);
      delete dialog.timer;
    }
    this.appendEvent("dialog_resolved", { requestId, resolution: "expired" });
    this.syncPendingDialogs();
  }

  private expirePendingDialogs(): void {
    let changed = false;
    for (const dialog of this.dialogs.values()) {
      if (dialog.status !== "pending") continue;
      dialog.status = "expired";
      if (dialog.timer) {
        clearTimeout(dialog.timer);
        delete dialog.timer;
      }
      this.appendEvent("dialog_resolved", {
        requestId: dialog.requestId,
        resolution: "expired",
      });
      changed = true;
    }
    if (changed) this.syncPendingDialogs();
  }

  private pruneResolvedDialogs(): void {
    if (this.dialogs.size <= 500) return;
    for (const [requestId, dialog] of this.dialogs) {
      if (this.dialogs.size <= 500) break;
      if (dialog.status !== "pending") this.dialogs.delete(requestId);
    }
  }
}

function extractModel(model: unknown): string | null {
  if (typeof model !== "object" || model === null) return null;
  const record = model as Record<string, unknown>;
  if (typeof record.id === "string" && record.id.length > 0) return record.id;
  if (typeof record.name === "string" && record.name.length > 0) return record.name;
  return null;
}

function normalizeContentIndex(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function extractMessageText(content: unknown): { text: string; thinking: string } {
  if (typeof content === "string") return { text: content, thinking: "" };
  if (!Array.isArray(content)) return { text: "", thinking: "" };
  let text = "";
  let thinking = "";
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const record = block as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string") {
      text += record.text;
    } else if (record.type === "thinking" && typeof record.thinking === "string") {
      thinking += record.thinking;
    }
  }
  return { text, thinking };
}

function boundedStringArray(
  value: unknown,
  maxChars: number,
  env: NodeJS.ProcessEnv,
): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .slice(0, EVENT_LIMITS.maxQueueItems)
    .map((item) => redactText(item, maxChars, env).text);
}

function boundedOptionalArray(
  value: unknown,
  env: NodeJS.ProcessEnv,
): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((item): item is string => typeof item === "string")
    .slice(0, EVENT_LIMITS.maxDialogOptions)
    .map((item) => redactText(item, EVENT_LIMITS.maxDialogFieldChars, env).text);
}

function boundedTimeout(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Math.floor(value), 86_400_000);
}

export function isCommandType(value: string): value is CommandType {
  return (COMMAND_TYPES as readonly string[]).includes(value);
}
