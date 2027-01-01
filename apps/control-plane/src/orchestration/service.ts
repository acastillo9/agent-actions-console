import { createHash } from "node:crypto";
import {
  FACTORY_POLICY_VERSION,
  PROTOCOL_VERSION,
  RELAY_LIMITS,
  deriveFactoryPolicyEvidenceFromProjection,
  evaluateFactoryPolicy,
  factoryGatesFromEvidence,
  missingFactoryPrerequisites,
  type BridgeEvent,
  type BrowserCommand,
  type FactoryApprovalRecord,
  type FactoryGateState,
  type FactoryState,
  type FactoryVerificationException,
  type RunFinalizedPayload,
  type RunOrchestrationSnapshot,
  type StartMode,
  type SupervisionPolicy,
  type WorkflowApprovalProjection,
  type WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";
import { sha256Hex } from "../auth/crypto.js";
import type { AuditRepository } from "../audit.js";
import type { CommandsRepository, CommandRecord } from "../commands/repository.js";
import { stableJson, type EventsRepository } from "../events/repository.js";
import type { Redactor } from "../redaction.js";
import type { RunRecord, RunsRepository } from "../runs/repository.js";
import type { RunnerConnection, RunRegistry } from "../relay/run-registry.js";
import type { PublicationService } from "../publication/service.js";
import type { PublicationReceiptRecord } from "../publication/repository.js";
import type {
  EnsureOrchestrationInput,
  OrchestrationPatch,
  OrchestrationRecord,
  OrchestrationRepository,
} from "./repository.js";

export interface OrchestrationServiceDeps {
  runs: RunsRepository;
  events: EventsRepository;
  commands: CommandsRepository;
  orchestration: OrchestrationRepository;
  registry: RunRegistry;
  audit: AuditRepository;
  redactor: Redactor;
  publications?: PublicationService;
  now?: () => number;
}

function commandHash(command: BrowserCommand): string {
  return createHash("sha256").update(stableJson(command)).digest("hex");
}

function boundedError(text: string, max = 2_000): string {
  return text.length > max ? text.slice(0, max) : text;
}

function isTerminalStatus(status: string): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "checkpointed"
  );
}

export class OrchestrationService {
  private readonly now: () => number;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly sentCommandsByConnection = new WeakMap<RunnerConnection, Set<string>>();

  constructor(private readonly deps: OrchestrationServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  private async withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    this.locks.set(runId, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(runId) === chained) this.locks.delete(runId);
    }
  }

  static startCommandId(runId: string): string {
    return `bootstrap:start:${runId}`.slice(0, 128);
  }

  static promptCommandId(runId: string): string {
    return `bootstrap:prompt:${runId}`.slice(0, 128);
  }

  async ensureForRun(
    runId: string,
    input: EnsureOrchestrationInput = {},
  ): Promise<OrchestrationRecord> {
    return this.withRunLock(runId, async () => {
      const existing = await this.deps.orchestration.findByRunId(runId);
      if (existing) return existing;
      return this.deps.orchestration.ensure(runId, input);
    });
  }

  async snapshot(runId: string): Promise<RunOrchestrationSnapshot | null> {
    return this.deps.orchestration.snapshot(runId);
  }

  async runnerPolicyFor(runId: string): Promise<{
    supervisionPolicy: SupervisionPolicy;
    policyVersion: number;
    verificationException: FactoryVerificationException | null;
  }> {
    const record = await this.deps.orchestration.findByRunId(runId);
    const exception = await this.deps.orchestration.findLatestVerificationException(runId);
    return {
      supervisionPolicy: record?.supervisionPolicy ?? "legacy",
      policyVersion: record?.policyVersion ?? FACTORY_POLICY_VERSION,
      verificationException: record?.supervisionPolicy === "factory_pr_followup_v1" ? null : exception,
    };
  }

  async sendPolicyToRunner(runId: string): Promise<boolean> {
    const connection = this.deps.registry.getRunner(runId);
    if (!connection) return false;
    const policy = await this.runnerPolicyFor(runId);
    return connection.send({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_policy",
      policy,
    });
  }

  async prepareForRegistration(runId: string): Promise<void> {
    await this.withRunLock(runId, async () => {
      const bootstrapPatch = await this.reconcileBootstrapLocked(runId, {
        createCommands: true,
        allowSend: false,
        connection: null,
      });
      await this.refreshFactoryStateLocked(runId, bootstrapPatch);
    });
  }

  async onRunnerRegistered(runId: string, connection: RunnerConnection): Promise<void> {
    await this.withRunLock(runId, async () => {
      await this.reconcileBootstrapLocked(runId, {
        createCommands: true,
        allowSend: false,
        connection: null,
      });
      const unfinished = await this.deps.commands.listUnfinished(
        runId,
        RELAY_LIMITS.maxCommandsPerReconnect,
      );
      for (const command of unfinished) {
        if (this.hasSentCommand(connection, command.commandId)) continue;
        const sent = this.sendCommand(connection, command.request);
        if (!sent) break;
        await this.deps.commands.markDelivered(runId, command.commandId).catch(() => undefined);
      }
      const bootstrapPatch = await this.reconcileBootstrapLocked(runId, {
        createCommands: false,
        allowSend: false,
        connection: null,
      });
      await this.refreshFactoryStateLocked(runId, bootstrapPatch);
    });
  }

  async onCommandsDelivered(runId: string): Promise<void> {
    await this.withRunLock(runId, async () => {
      const bootstrapPatch = await this.reconcileBootstrapLocked(runId, {
        createCommands: false,
        allowSend: false,
        connection: null,
      });
      await this.refreshFactoryStateLocked(runId, bootstrapPatch);
    });
  }

  async reconcileRun(runId: string): Promise<void> {
    await this.withRunLock(runId, async () => {
      const candidate = this.deps.registry.getRunner(runId) ?? null;
      if (candidate !== null && candidate.readyForCommands === false) {
        // Runner registration is still in progress; onRunnerRegistered owns
        // initial bootstrap command creation and single delivery after
        // runner_registered + runner_policy are sent.
        return;
      }
      const bootstrapPatch = await this.reconcileBootstrapLocked(runId, {
        createCommands: true,
        allowSend: candidate !== null,
        connection: candidate,
      });
      await this.refreshFactoryStateLocked(runId, bootstrapPatch);
    });
  }

  async refreshRun(runId: string): Promise<void> {
    await this.withRunLock(runId, async () => {
      await this.refreshFactoryStateLocked(runId);
    });
  }

  async onRunnerEvent(
    runId: string,
    event: BridgeEvent,
    connection?: RunnerConnection,
  ): Promise<void> {
    await this.withRunLock(runId, async () => {
      await this.deps.orchestration.ensure(runId);
      await this.handleApprovalEventLocked(runId, event);
      const bootstrapPatch = await this.reconcileBootstrapLocked(runId, {
        createCommands: true,
        allowSend: true,
        connection: connection ?? this.deps.registry.getRunner(runId) ?? null,
      });
      await this.refreshFactoryStateLocked(runId, bootstrapPatch);
    });
    if (event.type === "run_finalized") {
      const receipt = event.payload.publicationReceipt ?? null;
      await this.deps.publications
        ?.onRunFinalized(
          runId,
          event.payload.status,
          event.payload.finishOption ?? null,
          receipt === null
            ? null
            : {
                requestId: receipt.requestId,
                candidateHash: receipt.candidateHash,
                prNumber: receipt.prNumber,
              },
        )
        .catch(() => undefined);
    }
  }

  async recordVerificationException(
    runId: string,
    input: {
      reason: string;
      actorType: "operator" | "dev-token";
      actorId: string;
      actorLogin: string;
      actorRole: string | null;
    },
  ): Promise<{ exception: FactoryVerificationException; snapshot: RunOrchestrationSnapshot } | null> {
    const exception = await this.withRunLock(runId, async () => {
      const record = await this.deps.orchestration.ensure(runId);
      if (record.supervisionPolicy === "factory_pr_followup_v1") return null;
      const projection = await this.deps.events.latestWorkflowProjection(runId);
      const created = await this.deps.orchestration.createVerificationException({
        runId,
        reason: input.reason,
        actorType: input.actorType,
        actorId: input.actorId,
        actorLogin: input.actorLogin,
        actorRole: input.actorRole as FactoryVerificationException["actorRole"],
        candidateRevision: candidateRevisionFor(projection, null),
      });
      await this.refreshFactoryStateLocked(runId);
      return created;
    });
    if (exception === null) return null;
    await this.sendPolicyToRunner(runId).catch(() => false);
    const snapshot = await this.deps.orchestration.snapshot(runId);
    if (!snapshot) throw new Error("Orchestration snapshot missing");
    return { exception, snapshot };
  }

  async normalizeFinalizedPayload(
    runId: string,
    payload: RunFinalizedPayload,
  ): Promise<RunFinalizedPayload> {
    await this.deps.orchestration.ensure(runId);
    const record = await this.deps.orchestration.findByRunId(runId);
    if (!record || record.supervisionPolicy === "legacy") return payload;
    const isRecoverableFailure =
      payload.status === "failed" &&
      (payload.reason === "workflow_incomplete" || payload.reason === "publication_failed");
    if (payload.status !== "completed" && !isRecoverableFailure) return payload;
    const projection = await this.deps.events.latestWorkflowProjection(runId);
    const approvals = await this.deps.orchestration.listApprovals(runId);
    const exception = await this.deps.orchestration.findLatestVerificationException(runId);
    const publicationSnapshot = await this.deps.publications?.snapshotForRun(runId) ?? null;
    const baseEvidence = durableFactoryEvidence(record, projection, approvals, exception);
    let publicationGate: FactoryGateState["publication"] =
      baseEvidence.finishOption === "push_pr" ? "pending" : "not_required";
    if (baseEvidence.finishOption === "push_pr") {
      if (publicationSnapshot?.state === "verified" && publicationSnapshot.receipt !== null) {
        publicationGate = "verified";
      } else if (
        publicationSnapshot?.state === "failed" ||
        publicationSnapshot?.state === "cancelled"
      ) {
        publicationGate = "failed";
      }
    }
    const evidence = { ...baseEvidence, publication: publicationGate };
    // The runner already evaluated its own events; control-plane validates the
    // durable host-owned policy state (bootstrap, durable approvals, exception,
    // publication receipt).
    const evaluation = evaluateFactoryPolicy(evidence, {
      supervisionPolicy: record.supervisionPolicy,
      requirePublicationForPushPr: true,
    });
    const receipt = await this.deps.publications?.receiptForRun(runId) ?? null;
    const applyVerifiedReceipt = (
      base: RunFinalizedPayload,
      finishOption: RunFinalizedPayload["finishOption"],
    ): RunFinalizedPayload => {
      if (finishOption !== "push_pr" || receipt === null) {
        return {
          ...base,
          status: "completed",
          reason: "normal_completion",
          error: null,
          finishOption: finishOption ?? null,
          publicationReceipt: null,
        };
      }
      const verifiedPullRequest = {
        url: receipt.prUrl,
        number: receipt.prNumber,
        verified: true,
        source: "verified" as const,
        receiptId: receipt.receiptId,
      };
      return {
        ...base,
        status: "completed",
        reason: "normal_completion",
        error: null,
        branch: receipt.branch,
        commit: receipt.headSha,
        pullRequest: verifiedPullRequest,
        finishOption: "push_pr",
        publicationReceipt: verifiedReceiptFromRecord(receipt),
      };
    };
    if (payload.status === "completed") {
      if (!evaluation.allowed) {
        const publicationFailed =
          baseEvidence.finishOption === "push_pr" &&
          (publicationGate === "failed" || payload.publicationReceipt == null);
        const failure =
          publicationFailed && publicationSnapshot?.failure != null
            ? boundedError(
                `Publication failed (${publicationSnapshot.failure.code}): ${publicationSnapshot.failure.message}`,
              )
            : publicationFailed
              ? boundedError(payload.error ?? "Publication was not independently verified")
              : boundedError(evaluation.summary);
        return {
          ...payload,
          status: "failed",
          reason:
            baseEvidence.finishOption === "push_pr" && publicationGate === "failed"
              ? "publication_failed"
              : "workflow_incomplete",
          error: failure,
          branch: null,
          commit: null,
          pullRequest: null,
          publicationReceipt: null,
          finishOption: evaluation.finishOption ?? payload.finishOption ?? null,
        };
      }
      if (evaluation.finishOption === "push_pr" && receipt === null) {
        return {
          ...payload,
          status: "failed",
          reason: "workflow_incomplete",
          error: "Verified publication receipt is missing",
          branch: null,
          commit: null,
          pullRequest: null,
          publicationReceipt: null,
          finishOption: "push_pr",
        };
      }
      if (evaluation.finishOption === "push_pr") {
        return applyVerifiedReceipt(payload, "push_pr");
      }
      return {
        ...payload,
        finishOption: evaluation.finishOption ?? payload.finishOption ?? null,
        publicationReceipt: null,
      };
    }
    if (evaluation.allowed) {
      if (evaluation.finishOption === "push_pr" && receipt === null) {
        return {
          ...payload,
          reason: "workflow_incomplete",
          error: boundedError(payload.error ?? "Verified publication receipt is missing"),
          finishOption: "push_pr",
        };
      }
      return applyVerifiedReceipt(payload, evaluation.finishOption);
    }
    return {
      ...payload,
      reason:
        baseEvidence.finishOption === "push_pr" && publicationGate === "failed"
          ? "publication_failed"
          : "workflow_incomplete",
      error: boundedError(payload.error ?? evaluation.summary),
      branch: null,
      commit: null,
      pullRequest: null,
      publicationReceipt: null,
      finishOption: evaluation.finishOption ?? payload.finishOption ?? null,
    };
  }

  async reconcileActiveAutomaticRuns(limit = 50): Promise<number> {
    const result = await this.deps.orchestration.listAutomaticRunIds(limit);
    let count = 0;
    for (const runId of result) {
      await this.reconcileRun(runId).catch(() => undefined);
      count += 1;
    }
    return count;
  }

  // -------------------------------------------------------------------------
  // Bootstrap coordination
  // -------------------------------------------------------------------------

  private async reconcileBootstrapLocked(
    runId: string,
    options: {
      createCommands: boolean;
      allowSend: boolean;
      connection: RunnerConnection | null;
    },
  ): Promise<OrchestrationPatch | null> {
    const run = await this.deps.runs.findById(runId);
    if (!run) return null;
    const record = await this.deps.orchestration.ensure(runId);
    if (record.startMode !== "automatic") return null;
    if (run.resumeFromCheckpointId !== null || run.resumeFromRunId !== null) {
      if (
        record.bootstrapState !== "skipped_resume" ||
        record.gates.bootstrap !== "skipped_resume"
      ) {
        return {
          bootstrapState: "skipped_resume",
          bootstrapError: null,
          gates: { bootstrap: "skipped_resume" },
        };
      }
      return null;
    }
    if (
      record.bootstrapState === "failed" ||
      record.bootstrapState === "prompt_accepted"
    ) {
      return null;
    }
    // Bootstrap authority begins only after a runner has successfully
    // correlated with the pending run and registered.
    if (run.runnerConnectedAt === null) return null;

    const objective = run.objective ?? "";
    const objectiveValid =
      objective.trim().length > 0 &&
      objective.length <= RELAY_LIMITS.maxObjectiveChars &&
      !objective.includes("\0");
    if (!objectiveValid) {
      await this.markBootstrapFailedLocked(
        runId,
        "Automatic bootstrap requires a valid non-empty objective",
      );
      return null;
    }
    const objectiveHash = sha256Hex(objective);
    if (record.objectiveHash !== null && record.objectiveHash !== objectiveHash) {
      await this.markBootstrapFailedLocked(
        runId,
        "Automatic bootstrap objective does not match the persisted objective hash",
      );
      return null;
    }
    const startId = OrchestrationService.startCommandId(runId);
    const promptId = OrchestrationService.promptCommandId(runId);
    const startCommand = await this.deps.commands.find(runId, startId);
    if (startCommand?.state === "failed") {
      await this.markBootstrapFailedLocked(
        runId,
        startCommand.error?.message ?? "Bootstrap start command failed",
      );
      return null;
    }
    let currentStart = startCommand;
    if (currentStart === null && options.createCommands) {
      const command: BrowserCommand = {
        protocolVersion: PROTOCOL_VERSION,
        commandId: startId,
        type: "start",
      };
      const inserted = await this.deps.commands.insertPending(
        runId,
        command,
        commandHash(command),
        undefined,
        "bootstrap",
        { type: "system", id: "bootstrap", role: null },
      );
      currentStart = inserted.record;
    }

    let bootstrapState: OrchestrationRecord["bootstrapState"];
    let startAccepted = false;
    if (currentStart === null || currentStart.state === "pending") {
      bootstrapState = "pending";
    } else if (currentStart.state === "delivered") {
      bootstrapState = "start_sent";
    } else {
      bootstrapState = "start_accepted";
      startAccepted = true;
    }

    if (!startAccepted) {
      if (
        options.allowSend &&
        currentStart?.state === "pending" &&
        options.connection !== null &&
        !this.hasSentCommand(options.connection, startId)
      ) {
        const sent = this.sendCommand(options.connection, currentStart.request);
        if (sent) {
          await this.deps.commands.markDelivered(runId, startId);
          bootstrapState = "start_sent";
        }
      }
      return this.buildBootstrapStatePatch(record, {
        state: bootstrapState,
        startCommandId: startId,
        objectiveHash,
      });
    }

    const latestState = await this.deps.events.latestRunState(runId);
    const ready =
      latestState?.status === "ready" &&
      latestState.agentActive === false &&
      latestState.pendingDialogIds.length === 0;
    let promptCommand = await this.deps.commands.find(runId, promptId);
    if (promptCommand?.state === "failed") {
      await this.markBootstrapFailedLocked(
        runId,
        promptCommand.error?.message ?? "Bootstrap objective prompt failed",
      );
      return null;
    }
    if (promptCommand === null && options.createCommands && ready) {
      const command: BrowserCommand = {
        protocolVersion: PROTOCOL_VERSION,
        commandId: promptId,
        type: "prompt",
        message: objective,
      };
      const inserted = await this.deps.commands.insertPending(
        runId,
        command,
        commandHash(command),
        undefined,
        "bootstrap",
        { type: "system", id: "bootstrap", role: null },
      );
      promptCommand = inserted.record;
    }

    if (promptCommand === null) {
      return this.buildBootstrapStatePatch(record, {
        state: "start_accepted",
        startCommandId: startId,
        objectiveHash,
      });
    }

    let promptState: OrchestrationRecord["bootstrapState"];
    if (promptCommand.state === "pending") promptState = "prompt_pending";
    else if (promptCommand.state === "delivered") promptState = "prompt_sent";
    else promptState = "prompt_accepted";
    if (
      options.allowSend &&
      promptCommand.state === "pending" &&
      options.connection !== null &&
      !this.hasSentCommand(options.connection, promptId)
    ) {
      const sent = this.sendCommand(options.connection, promptCommand.request);
      if (sent) {
        await this.deps.commands.markDelivered(runId, promptId);
        promptState = "prompt_sent";
      }
    }
    return this.buildBootstrapStatePatch(record, {
      state: promptState,
      startCommandId: startId,
      promptCommandId: promptId,
      objectiveHash,
    });
  }

  private hasSentCommand(connection: RunnerConnection, commandId: string): boolean {
    return this.sentCommandsByConnection.get(connection)?.has(commandId) ?? false;
  }

  private sendCommand(connection: RunnerConnection, command: BrowserCommand): boolean {
    const sent = connection.send({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_command",
      command,
    });
    if (sent) {
      let delivered = this.sentCommandsByConnection.get(connection);
      if (!delivered) {
        delivered = new Set<string>();
        this.sentCommandsByConnection.set(connection, delivered);
      }
      delivered.add(command.commandId);
    }
    return sent;
  }

  private buildBootstrapStatePatch(
    record: OrchestrationRecord,
    input: {
      state: OrchestrationRecord["bootstrapState"];
      startCommandId?: string | null;
      promptCommandId?: string | null;
      objectiveHash?: string | null;
      error?: string | null;
    },
  ): OrchestrationPatch | null {
    const bootstrapGate: FactoryGateState["bootstrap"] =
      input.state === "prompt_accepted"
        ? "satisfied"
        : input.state === "failed"
          ? "failed"
          : input.state === "skipped_resume"
            ? "skipped_resume"
            : record.startMode === "automatic"
              ? "pending"
              : "not_required";
    const startCommandId =
      input.startCommandId !== undefined
        ? input.startCommandId
        : record.bootstrapStartCommandId;
    const promptCommandId =
      input.promptCommandId !== undefined
        ? input.promptCommandId
        : record.bootstrapPromptCommandId;
    const objectiveHash =
      input.objectiveHash !== undefined ? input.objectiveHash : record.objectiveHash;
    const error = input.error !== undefined ? input.error : record.bootstrapError;
    if (
      record.bootstrapState === input.state &&
      record.bootstrapStartCommandId === startCommandId &&
      record.bootstrapPromptCommandId === promptCommandId &&
      record.objectiveHash === objectiveHash &&
      record.bootstrapError === error &&
      record.gates.bootstrap === bootstrapGate
    ) {
      return null;
    }
    return {
      bootstrapState: input.state,
      bootstrapStartCommandId: startCommandId,
      bootstrapPromptCommandId: promptCommandId,
      objectiveHash,
      bootstrapError: error,
      gates: { bootstrap: bootstrapGate },
    };
  }

  private async markBootstrapFailedLocked(runId: string, message: string): Promise<void> {
    const record = await this.deps.orchestration.ensure(runId);
    const error = boundedError(this.deps.redactor.redactText(message));
    if (record.bootstrapState === "failed" && record.bootstrapError === error) return;
    await this.deps.orchestration.update(runId, {
      bootstrapState: "failed",
      bootstrapError: error,
      factoryState: "failed",
      factoryStateReason: "bootstrap_failed",
      gates: { bootstrap: "failed" },
    });
    await this.deps.audit.recordBestEffort({
      actor: { type: "system", login: "bootstrap" },
      runId,
      action: "bootstrap_failed",
      target: runId,
      result: "failure",
      details: { error },
    });
  }

  // -------------------------------------------------------------------------
  // Durable approval records
  // -------------------------------------------------------------------------

  private async handleApprovalEventLocked(
    runId: string,
    event: BridgeEvent,
  ): Promise<void> {
    if (event.type === "command_ack" || event.type === "command_error") {
      const commandId = event.payload.commandId;
      if (commandId === undefined) return;
      if (event.payload.commandType !== "dialog_response") return;
      const command = await this.deps.commands.find(runId, commandId);
      if (!command || command.request.type !== "dialog_response") return;
      if (event.type === "command_error") return;
      await this.recordDialogResponseDecisionLocked(runId, command);
      return;
    }
    if (event.type === "workflow_report" && event.payload.reportType === "approval") {
      const report = event.payload;
      if (report.outcome === null || report.outcome === "pending") return;
      const projection = await this.deps.events.latestWorkflowProjection(runId);
      const projected =
        projection?.approvals.find((approval) => approval.id === report.approvalId) ?? null;
      const dialogRequestId = projected?.dialogRequestId ?? null;
      const dialogMethod =
        dialogRequestId !== null
          ? await this.deps.events.dialogMethodForRequest(runId, dialogRequestId)
          : null;
      const structuredAnswer =
        report.outcome === "answered" &&
        (dialogMethod === "select" || dialogMethod === "confirm");
      const existing = await this.findApprovalRecordLocked(runId, {
        structuredApprovalId: report.approvalId,
        dialogRequestId,
      });
      if (report.outcome === "approved") {
        if (existing) return;
        // Agent-reported approval without an observed operator dialog decision is
        // never recorded as approval.
        await this.deps.orchestration.upsertApproval({
          runId,
          kind: report.approvalKind,
          outcome: "unknown",
          approved: false,
          selectedChoice: null,
          structuredApprovalId: report.approvalId,
          dialogRequestId,
          toolCallId: report.toolCallId,
          summary: report.summary,
          artifactPath: report.artifactPath ?? null,
          candidateRevision: candidateRevisionFor(projection, report.artifactPath ?? null),
          actorType: "system",
          actorId: null,
          actorLogin: "unverified_agent_report",
          actorRole: null,
          timedOut: false,
        });
        if (report.approvalKind === "finish") {
          await this.deps.publications?.onApprovalReport(
            runId,
            report.approvalKind,
            "approved",
            false,
            report.selectedChoice,
          );
        }
        return;
      }
      const normalizedOutcome =
        report.outcome === "answered" && !structuredAnswer ? "unknown" : report.outcome;
      await this.deps.orchestration.upsertApproval({
        runId,
        kind: report.approvalKind,
        outcome: normalizedOutcome,
        approved: false,
        selectedChoice:
          normalizedOutcome === "answered" ? report.selectedChoice : null,
        structuredApprovalId: report.approvalId,
        dialogRequestId,
        toolCallId: report.toolCallId,
        summary: report.summary,
        artifactPath: report.artifactPath ?? null,
        candidateRevision: candidateRevisionFor(projection, report.artifactPath ?? null),
        actorType: "system",
        actorId: null,
        actorLogin:
          report.outcome === "cancelled" || report.outcome === "expired"
            ? report.timedOut === true
              ? "approval_timeout"
              : "approval_cancelled"
            : "approval_non_approval",
        actorRole: null,
        timedOut: report.timedOut === true || report.outcome === "expired",
      });
      if (report.approvalKind === "finish") {
        await this.deps.publications?.onApprovalReport(
          runId,
          report.approvalKind,
          normalizedOutcome,
          false,
          normalizedOutcome === "answered" ? report.selectedChoice : null,
        );
      }
      return;
    }
    if (event.type === "dialog_resolved") {
      const resolution = event.payload.resolution;
      if (resolution !== "cancelled" && resolution !== "expired") return;
      const projection = await this.deps.events.latestWorkflowProjection(runId);
      const projected =
        projection?.approvals.find(
          (approval) => approval.dialogRequestId === event.payload.requestId,
        ) ?? null;
      if (!projected) return;
      await this.deps.orchestration.upsertApproval({
        runId,
        kind: projected.kind,
        outcome: resolution,
        approved: false,
        selectedChoice: null,
        structuredApprovalId: projected.id,
        dialogRequestId: event.payload.requestId,
        toolCallId: projected.toolCallId ?? null,
        summary: projected.summary,
        artifactPath: projected.artifactPath ?? null,
        candidateRevision: candidateRevisionFor(projection, projected.artifactPath ?? null),
        actorType: "system",
        actorId: null,
        actorLogin: resolution === "expired" ? "approval_timeout" : "approval_cancelled",
        actorRole: null,
        timedOut: resolution === "expired",
      });
      if (projected.kind === "finish") {
        await this.deps.publications?.onDialogCancelledOrExpired(runId, resolution);
      }
    }
  }

  private async findApprovalRecordLocked(
    runId: string,
    input: { structuredApprovalId?: string | null; dialogRequestId?: string | null },
  ): Promise<FactoryApprovalRecord | null> {
    const existing = await this.deps.orchestration.listApprovals(runId);
    return (
      existing.find(
        (record) =>
          (input.structuredApprovalId !== undefined &&
            input.structuredApprovalId !== null &&
            record.structuredApprovalId === input.structuredApprovalId) ||
          (input.dialogRequestId !== undefined &&
            input.dialogRequestId !== null &&
            record.dialogRequestId === input.dialogRequestId),
      ) ?? null
    );
  }

  private async recordDialogResponseDecisionLocked(
    runId: string,
    command: CommandRecord,
  ): Promise<void> {
    if (command.request.type !== "dialog_response") return;
    const requestId = command.request.requestId;
    const projection = await this.deps.events.latestWorkflowProjection(runId);
    const approval =
      projection?.approvals.find(
        (candidate) => candidate.dialogRequestId === requestId,
      ) ?? null;
    if (!approval) return;
    const method = await this.deps.events.dialogMethodForRequest(runId, requestId);
    const response = command.request.response;
    let outcome: FactoryApprovalRecord["outcome"];
    let approved = false;
    let selectedChoice: string | null = null;
    const timedOut = false;
    if ("cancelled" in response) {
      outcome = "cancelled";
    } else if (method !== "select" && method !== "confirm") {
      // Free text, unobserved, or unsupported dialog methods never record an
      // approval or a structured finish selection.
      outcome = "unknown";
    } else if (method === "confirm" && "confirmed" in response) {
      if (response.confirmed) {
        outcome = "approved";
        approved = true;
        selectedChoice = approval.choices.find((choice) => choice.approved)?.label ?? "Approve";
      } else {
        outcome = "declined";
      }
    } else if (method === "select" && "value" in response) {
      selectedChoice = response.value.slice(0, 120);
      const choice = approval.choices.find((candidate) => candidate.label === response.value);
      if (choice === undefined) {
        outcome = "unknown";
      } else if (choice.approved) {
        outcome = "approved";
        approved = true;
      } else {
        outcome = "answered";
      }
    } else {
      outcome = "unknown";
    }
    const record = await this.deps.orchestration.upsertApproval({
      runId,
      kind: approval.kind,
      outcome,
      approved,
      selectedChoice,
      structuredApprovalId: approval.id,
      dialogRequestId: requestId,
      toolCallId: approval.toolCallId ?? null,
      summary: approval.summary,
      artifactPath: approval.artifactPath ?? null,
      candidateRevision: candidateRevisionFor(projection, approval.artifactPath ?? null),
      actorType:
        command.senderType === "dev-token" || command.senderType === "operator"
          ? command.senderType
          : "operator",
      actorId: command.senderId,
      actorLogin: command.sender,
      actorRole:
        command.senderRole === "viewer" ||
        command.senderRole === "operator" ||
        command.senderRole === "approver" ||
        command.senderRole === "admin"
          ? command.senderRole
          : null,
      timedOut,
    });
    if (approval.kind === "finish") {
      await this.deps.publications?.handleApprovalDecision(
        runId,
        record,
        command.request.type === "dialog_response" ? command.request : null,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Host-owned factory state / gates
  // -------------------------------------------------------------------------

  private async refreshFactoryStateLocked(
    runId: string,
    bootstrapPatch: OrchestrationPatch | null = null,
  ): Promise<void> {
    const run = await this.deps.runs.findById(runId);
    if (!run) return;
    const persisted = await this.deps.orchestration.ensure(runId);
    const record: OrchestrationRecord =
      bootstrapPatch === null
        ? persisted
        : {
            ...persisted,
            bootstrapState: bootstrapPatch.bootstrapState ?? persisted.bootstrapState,
            bootstrapStartCommandId:
              bootstrapPatch.bootstrapStartCommandId !== undefined
                ? bootstrapPatch.bootstrapStartCommandId
                : persisted.bootstrapStartCommandId,
            bootstrapPromptCommandId:
              bootstrapPatch.bootstrapPromptCommandId !== undefined
                ? bootstrapPatch.bootstrapPromptCommandId
                : persisted.bootstrapPromptCommandId,
            objectiveHash:
              bootstrapPatch.objectiveHash !== undefined
                ? bootstrapPatch.objectiveHash
                : persisted.objectiveHash,
            bootstrapError:
              bootstrapPatch.bootstrapError !== undefined
                ? bootstrapPatch.bootstrapError
                : persisted.bootstrapError,
            gates: {
              ...persisted.gates,
              ...(bootstrapPatch.gates ?? {}),
            },
          };
    if (record.supervisionPolicy === "legacy") {
      if (
        bootstrapPatch !== null ||
        persisted.factoryState !== "not_applicable" ||
        persisted.factoryStateReason !== null
      ) {
        await this.deps.orchestration.update(runId, {
          ...(bootstrapPatch ?? {}),
          factoryState: "not_applicable",
          factoryStateReason: null,
        });
      }
      return;
    }
    const latestState = await this.deps.events.latestRunState(runId);
    const projection = await this.deps.events.latestWorkflowProjection(runId);
    const approvals = await this.deps.orchestration.listApprovals(runId);
    const exception = await this.deps.orchestration.findLatestVerificationException(runId);
    const publicationSnapshot = await this.deps.publications?.snapshotForRun(runId) ?? null;
    const baseEvidence = durableFactoryEvidence(record, projection, approvals, exception);
    let publicationGate: FactoryGateState["publication"] =
      baseEvidence.finishOption === "push_pr" ? "pending" : "not_required";
    if (baseEvidence.finishOption === "push_pr") {
      if (publicationSnapshot?.state === "verified" && publicationSnapshot.receipt !== null) {
        publicationGate = "verified";
      } else if (
        publicationSnapshot?.state === "failed" ||
        publicationSnapshot?.state === "cancelled"
      ) {
        publicationGate = "failed";
      }
    }
    const evidence = { ...baseEvidence, publication: publicationGate };
    const evaluation = evaluateFactoryPolicy(evidence, {
      supervisionPolicy: record.supervisionPolicy,
      requirePublicationForPushPr: true,
    });
    const bootstrapGate: FactoryGateState["bootstrap"] =
      record.startMode !== "automatic"
        ? "not_required"
        : record.bootstrapState === "prompt_accepted"
          ? "satisfied"
          : record.bootstrapState === "failed"
            ? "failed"
            : record.bootstrapState === "skipped_resume"
              ? "skipped_resume"
              : "pending";
    const gates: FactoryGateState = {
      ...factoryGatesFromEvidence(evidence, record.supervisionPolicy),
      bootstrap: bootstrapGate,
    };

    let factoryState: FactoryState = "active";
    let reason: string | null = null;
    if (
      isTerminalStatus(run.status) &&
      (run.endedAt !== null || run.result !== null)
    ) {
      factoryState =
        run.status === "completed"
          ? "completed"
          : run.status === "cancelled"
            ? "cancelled"
            : run.status === "checkpointed"
              ? "checkpointed"
              : "failed";
      reason =
        run.status === "failed"
          ? record.bootstrapState === "failed"
            ? "bootstrap_failed"
            : (run.result?.reason ?? run.errorSummary ?? "failed")
          : run.status === "completed"
            ? (run.result?.reason ?? "completed")
            : null;
    } else if (record.bootstrapState === "failed") {
      factoryState = "failed";
      reason = "bootstrap_failed";
    } else if (
      record.startMode === "automatic" &&
      record.bootstrapState !== "prompt_accepted" &&
      record.bootstrapState !== "skipped_resume"
    ) {
      factoryState = "bootstrapping";
      reason = `bootstrap_${record.bootstrapState}`;
    } else {
      const pendingApproval = (projection?.approvals ?? []).some(
        (approval) => approval.status === "pending",
      );
      const pendingDialog = (latestState?.pendingDialogIds.length ?? 0) > 0;
      const nonFinishReady = missingFactoryPrerequisites(gates, record.supervisionPolicy).length === 0;
      if (pendingApproval) {
        factoryState = "waiting_for_approval";
        reason = "approval_pending";
      } else if (pendingDialog) {
        factoryState = "waiting_for_human_input";
        reason = "dialog_pending";
      } else if (
        latestState?.status === "ready" &&
        !latestState.agentActive &&
        evaluation.allowed &&
        nextReadyForFinish(nonFinishReady, evaluation, gates)
      ) {
        factoryState = "ready_for_finish";
        reason = `finish_${gates.finishOption ?? "selected"}`;
      } else if (
        latestState?.status === "ready" &&
        !latestState.agentActive &&
        nonFinishReady &&
        gates.finishOption === "push_pr" &&
        gates.publication !== "verified"
      ) {
        factoryState = "active";
        reason = gates.publication === "failed" ? "publication_failed" : "publication_pending";
      } else if (
        latestState?.status === "ready" &&
        !latestState.agentActive &&
        nextReadyForFinish(nonFinishReady, evaluation, gates) &&
        gates.finishOption !== "push_pr"
      ) {
        factoryState = "ready_for_finish";
        reason = "awaiting_finish_decision";
      } else if (
        latestState?.status === "ready" &&
        !latestState.agentActive &&
        !nonFinishReady
      ) {
        factoryState = "waiting_for_human_input";
        reason = `workflow_incomplete: ${evaluation.unmetGates.join(", ")}`.slice(0, 500);
      } else if (latestState?.status === "not_started") {
        factoryState = "active";
        reason = "not_started";
      } else {
        factoryState = "active";
        reason = latestState?.status === "streaming" ? "agent_active" : "in_progress";
      }
    }

    const gateChanged =
      persisted.gates.bootstrap !== gates.bootstrap ||
      persisted.gates.designApproval !== gates.designApproval ||
      persisted.gates.planApproval !== gates.planApproval ||
      persisted.gates.execution !== gates.execution ||
      persisted.gates.review !== gates.review ||
      persisted.gates.verification !== gates.verification ||
      persisted.gates.finish !== gates.finish ||
      persisted.gates.finishOption !== gates.finishOption ||
      persisted.gates.publication !== gates.publication;
    const failuresChanged =
      JSON.stringify(persisted.verificationFailures) !==
      JSON.stringify(evidence.verification.unresolvedFailures);
    if (
      bootstrapPatch === null &&
      !gateChanged &&
      persisted.factoryState === factoryState &&
      persisted.factoryStateReason === reason &&
      !failuresChanged
    ) {
      return;
    }
    await this.deps.orchestration.update(runId, {
      ...(bootstrapPatch ?? {}),
      factoryState,
      factoryStateReason: reason,
      gates,
      verificationFailures: evidence.verification.unresolvedFailures,
    });
  }

  private candidateRevisionForProjection(
    projection: Awaited<ReturnType<EventsRepository["latestWorkflowProjection"]>>,
  ): string | null {
    return candidateRevisionFor(projection, null);
  }

  async candidateRevision(runId: string): Promise<string | null> {
    const projection = await this.deps.events.latestWorkflowProjection(runId);
    return this.candidateRevisionForProjection(projection);
  }
}

function durableFactoryEvidence(
  record: OrchestrationRecord,
  projection: WorkflowProjectionSnapshot | null,
  approvals: FactoryApprovalRecord[],
  exception: FactoryVerificationException | null,
) {
  // A child needs its own observed operator decision. Neither a projection nor
  // an agent-reported answer can stand in for the structured finish dialog.
  const followup = record.supervisionPolicy === "factory_pr_followup_v1";
  const evidence = deriveFactoryPolicyEvidenceFromProjection(projection, {
    startMode: record.startMode,
    bootstrapSucceeded: record.bootstrapState === "prompt_accepted",
    verificationException: exception !== null,
    durableApprovals: approvals,
  });
  if (followup) {
    const finish = approvals.filter((entry) => entry.kind === "finish").at(-1);
    if (
      !finish?.dialogRequestId || !finish.structuredApprovalId || !finish.actorId || finish.timedOut ||
      (finish.actorType !== "operator" && finish.actorType !== "dev-token") ||
      (finish.actorRole !== "approver" && finish.actorRole !== "admin")
    ) {
      evidence.finish = "none";
      evidence.finishOption = null;
    }
  }
  return evidence;
}

function verifiedReceiptFromRecord(receipt: PublicationReceiptRecord): NonNullable<
  RunFinalizedPayload["publicationReceipt"]
> {
  return {
    receiptId: receipt.receiptId,
    ...(receipt.previousReceiptId !== null
      ? { revision: receipt.revision, previousReceiptId: receipt.previousReceiptId }
      : {}),
    requestId: receipt.requestId,
    runId: receipt.runId,
    repository: receipt.repository,
    baseRef: receipt.baseRef,
    baseSha: receipt.baseSha,
    branch: receipt.branch,
    headSha: receipt.headSha,
    candidateHash: receipt.candidateHash,
    idempotencyKey: receipt.idempotencyKey,
    prNumber: receipt.prNumber,
    prUrl: receipt.prUrl,
    prState: receipt.prState,
    verificationSource: receipt.verificationSource,
    verifiedAt: receipt.verifiedAt,
  };
}

function nextReadyForFinish(
  nonFinishReady: boolean,
  evaluation: ReturnType<typeof evaluateFactoryPolicy>,
  gates: FactoryGateState,
): boolean {
  if (evaluation.allowed) return true;
  if (!nonFinishReady) return false;
  return (
    gates.finish === "none" ||
    gates.finish === "pending" ||
    gates.finish === "approved" ||
    gates.finish === "selected"
  );
}

function candidateRevisionFor(
  projection: {
    finish: { commit: string | null };
    artifacts: Array<{ path: string; revision: string; kind: string }>;
  } | null,
  artifactPath: string | null,
): string | null {
  if (!projection) return null;
  if (artifactPath !== null) {
    const artifact = projection.artifacts.find((candidate) => candidate.path === artifactPath);
    if (artifact) return `${artifact.kind}:${artifact.revision}`.slice(0, 128);
  }
  if (projection.finish.commit !== null) return projection.finish.commit.slice(0, 128);
  const last = projection.artifacts.at(-1);
  if (last) return `${last.path}@${last.revision}`.slice(0, 128);
  return null;
}

export type { StartMode, SupervisionPolicy, WorkflowApprovalProjection, RunRecord };
