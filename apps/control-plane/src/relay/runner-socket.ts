import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { RawData, WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  RELAY_LIMITS,
  finalizedOutcomeFromPayload,
  parseRunnerToControlFrame,
  type BridgeEvent,
  type CheckpointResumeDescriptor,
  type ControlToRunnerFrame,
  type PublicationPolicy,
  type RelayErrorCode,
  type RunnerRegistration,
  type RunnerToControlFrame,
  type RunTimerSupport,
} from "@agent-actions-console/protocol";
import type { ControlPlaneConfig } from "../config.js";
import type { AuditRepository } from "../audit.js";
import type { CheckpointsRepository } from "../checkpoints/repository.js";
import type { CommandsRepository } from "../commands/repository.js";
import { withTransaction } from "../db/migrations.js";
import {
  EventTooLargeError,
  InvalidEventError,
  SequenceConflictError,
  SequenceGapError,
  type EventsRepository,
} from "../events/repository.js";
import type { MetricsRegistry } from "../metrics.js";
import type { Redactor } from "../redaction.js";
import {
  applyRunEventInTransaction,
  finalizeOfflineRun,
} from "../runs/finalize.js";
import type { RunRecord, RunsRepository } from "../runs/repository.js";
import {
  GitHubOidcError,
  validateOidcRegistration,
  type GitHubOidcVerifier,
  type OidcReplayRepository,
} from "../auth/github-oidc.js";
import type { RunnerAuthContext, RunnerSessionStore } from "../auth/run-session.js";
import { sha256Hex } from "../auth/crypto.js";
import { findAllowedRepository } from "../auth/policy.js";
import type { OrchestrationService } from "../orchestration/service.js";
import type { PublicationService } from "../publication/service.js";
import type { RunnerConnection, RunRegistry } from "./run-registry.js";

export const DEFAULT_CANCELLED_OFFLINE_GRACE_MS = 5_000;

export interface RunnerSocketDeps {
  config: ControlPlaneConfig;
  pool: Pool;
  registry: RunRegistry;
  runs: RunsRepository;
  events: EventsRepository;
  commands: CommandsRepository;
  runnerSessions: RunnerSessionStore;
  oidcReplays: OidcReplayRepository;
  oidcVerifier?: GitHubOidcVerifier;
  checkpoints: CheckpointsRepository;
  redactor: Redactor;
  audit: AuditRepository;
  metrics: MetricsRegistry;
  orchestration: OrchestrationService;
  publications?: PublicationService;
  cancelledOfflineGraceMs?: number;
  now?: () => number;
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

class RegistrationRejection extends Error {
  readonly code: RelayErrorCode;
  constructor(code: RelayErrorCode, message: string) {
    super(message);
    this.name = "RegistrationRejection";
    this.code = code;
  }
}

class RunEventLimitError extends Error {
  constructor(runId: string, limit: number) {
    super(`Run ${runId} exceeded the maximum persisted event limit (${limit})`);
    this.name = "RunEventLimitError";
  }
}

function claimRepository(auth: Extract<RunnerAuthContext, { kind: "oidc" }>): string {
  return `${auth.claims.repositoryOwner}/${auth.claims.repository.split("/")[1] ?? ""}`.toLowerCase();
}

function registrationRepository(registration: RunnerRegistration): string {
  return `${registration.repository.owner}/${registration.repository.name}`.toLowerCase();
}

function identityMatches(run: RunRecord, registration: RunnerRegistration): boolean {
  return (
    run.repositoryOwner === registration.repository.owner &&
    run.repositoryName === registration.repository.name &&
    run.repositoryId === registration.repository.id &&
    run.githubRunId === registration.githubRunId &&
    run.githubRunAttempt === registration.githubRunAttempt &&
    run.ref === registration.ref &&
    run.sha === registration.sha
  );
}

class RunnerRecord implements RunnerConnection {
  readonly connectionId: string;
  readonly socket: WebSocket;
  readonly auth: RunnerAuthContext;
  private _runId = "";
  registered = false;
  registering = false;
  readyForCommands = false;
  closed = false;
  cleaned = false;
  invalidFrames = 0;
  lastSeenAt = Date.now();
  timer?: RunnerConnection["timer"];
  isAlive = true;
  eventChain: Promise<void> = Promise.resolve();
  pendingEvents = 0;
  rateWindowStart = Date.now();
  rateCount = 0;
  rateViolations = 0;
  finalReplayOnly = false;
  replayFinalSequence: number | null = null;

  constructor(connectionId: string, socket: WebSocket, auth: RunnerAuthContext, readonly runTimer?: RunTimerSupport) {
    this.connectionId = connectionId;
    this.socket = socket;
    this.auth = auth;
  }

  get runId(): string {
    return this._runId;
  }

  setRunId(runId: string): void {
    this._runId = runId;
  }

  send(frame: ControlToRunnerFrame): boolean {
    return sendFrame(this.socket, frame);
  }

  close(code: number, reason: string): void {
    try {
      this.socket.close(code, reason.slice(0, 120));
    } catch {
      // Ignore.
    }
  }
}

function sendFrame(socket: WebSocket, frame: unknown, maxBufferedBytes?: number): boolean {
  if (socket.readyState !== socket.OPEN) return false;
  if (maxBufferedBytes !== undefined && socket.bufferedAmount > maxBufferedBytes) {
    try {
      socket.close(1013, "slow runner connection");
    } catch {
      // Ignore.
    }
    return false;
  }
  try {
    socket.send(JSON.stringify(frame));
    return true;
  } catch {
    return false;
  }
}

export class RunnerSocketManager {
  private readonly records = new Set<RunnerRecord>();
  private readonly offlineTimers = new Map<string, NodeJS.Timeout>();
  private closed = false;
  private readonly now: () => number;

  constructor(private readonly deps: RunnerSocketDeps) {
    this.now = deps.now ?? Date.now;
  }

  handleConnection(socket: WebSocket, auth: RunnerAuthContext = { kind: "dev-token" }, runTimer?: RunTimerSupport): void {
    const record = new RunnerRecord(randomUUID(), socket, auth, runTimer);
    this.records.add(record);
    this.deps.metrics.inc("runner_connections_total");
    this.deps.metrics.set("runner_connections_active", this.records.size);

    socket.on("pong", () => {
      record.lastSeenAt = this.now();
    });

    socket.on("message", (data: RawData) => {
      const nowMs = this.now();
      record.lastSeenAt = nowMs;
      if (record.closed) return;
      if (nowMs - record.rateWindowStart >= this.deps.config.rateLimitWindowMs) {
        record.rateWindowStart = nowMs;
        record.rateCount = 0;
      }
      record.rateCount += 1;
      if (record.rateCount > this.deps.config.maxRunnerFramesPerWindow) {
        record.rateViolations += 1;
        this.deps.metrics.inc("runner_frames_rate_limited_total");
        this.sendRunnerError(record, "OVERLOADED", "Runner frame rate limit exceeded", true);
        this.closeRecord(record);
        return;
      }
      const raw = rawDataToString(data);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        this.rejectFrame(record, "INVALID_FRAME", "Frame is not valid JSON");
        return;
      }
      const validated = parseRunnerToControlFrame(parsed);
      if (!validated.ok) {
        this.rejectFrame(record, "INVALID_FRAME", validated.message);
        return;
      }
      this.handleFrame(record, validated.frame as RunnerToControlFrame);
    });

    const cleanup = (): void => {
      void this.handleClose(record);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  sweepHeartbeats(now: number = this.now()): void {
    const threshold = this.deps.config.heartbeatIntervalMs * 2.5;
    for (const record of [...this.records]) {
      if (record.closed) continue;
      if (now - record.lastSeenAt > threshold) {
        try {
          record.socket.terminate();
        } catch {
          // Ignore.
        }
        void this.handleClose(record);
        continue;
      }
      try {
        record.socket.ping();
      } catch {
        try {
          record.socket.terminate();
        } catch {
          // Ignore.
        }
        void this.handleClose(record);
      }
    }
    this.deps.metrics.set("runner_connections_active", this.records.size);
  }

  closeAll(): void {
    this.closed = true;
    for (const timer of this.offlineTimers.values()) clearTimeout(timer);
    this.offlineTimers.clear();
    for (const record of [...this.records]) {
      try {
        record.socket.close(1001, "control plane shutting down");
      } catch {
        // Ignore.
      }
      try {
        record.socket.terminate();
      } catch {
        // Ignore.
      }
    }
  }

  private rejectFrame(record: RunnerRecord, code: RelayErrorCode, message: string): void {
    record.invalidFrames += 1;
    this.deps.metrics.inc("runner_invalid_frames_total");
    const fatal = record.invalidFrames > 5;
    this.sendRunnerError(record, code, message, fatal);
    if (fatal) this.closeRecord(record);
  }

  private sendRunnerError(
    record: RunnerRecord,
    code: RelayErrorCode,
    message: string,
    fatal: boolean,
  ): void {
    sendFrame(
      record.socket,
      {
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_error",
        code,
        message: this.deps.redactor.redactText(message).slice(0, RELAY_LIMITS.maxErrorChars),
        fatal,
      } satisfies ControlToRunnerFrame,
      this.deps.config.maxOperatorBufferBytes,
    );
  }

  private closeRecord(record: RunnerRecord): void {
    if (!record.closed) {
      try {
        record.socket.close(1008, "relay protocol error");
      } catch {
        // Ignore.
      }
    }
    void this.handleClose(record);
  }

  private handleFrame(record: RunnerRecord, frame: RunnerToControlFrame): void {
    switch (frame.type) {
      case "runner_register": {
        if (record.registering || record.registered) {
          this.sendRunnerError(record, "INVALID_REGISTRATION", "Connection is already registered", true);
          this.closeRecord(record);
          return;
        }
        record.registering = true;
        void this.handleRegister(record, frame.registration).catch((error: unknown) => {
          if (error instanceof RegistrationRejection) {
            this.deps.metrics.inc("runner_registration_rejected_total");
            void this.deps.audit.recordBestEffort({
              actor: { type: "runner", login: "runner" },
              runId: record.runId || null,
              action: "runner_register",
              target: record.runId || null,
              result: "denied",
              details: { code: error.code, reason: error.message.slice(0, 200) },
            });
            this.sendRunnerError(record, error.code, error.message, true);
          } else {
            this.deps.metrics.inc("runner_registration_error_total");
            this.sendRunnerError(record, "INTERNAL_ERROR", "Registration failed", true);
          }
          this.closeRecord(record);
        });
        return;
      }
      case "runner_heartbeat": {
        record.isAlive = true;
        if (record.registered && record.runId) {
          record.timer = record.runTimer && frame.timer
            ? { reason: frame.timer.reason, expiresAt: this.now() + frame.timer.remainingMs }
            : undefined;
          sendFrame(
            record.socket,
            {
              protocolVersion: PROTOCOL_VERSION,
              type: "runner_heartbeat_ack",
            } satisfies ControlToRunnerFrame,
            this.deps.config.maxOperatorBufferBytes,
          );
          void this.deps.runs.touchRunner(record.runId, record.connectionId).catch(() => undefined);
        }
        return;
      }
      case "runner_event": {
        if (!record.registered || !record.runId) {
          this.sendRunnerError(record, "INVALID_REGISTRATION", "Register before sending events", true);
          this.closeRecord(record);
          return;
        }
        if (record.pendingEvents >= 1_000) {
          this.sendRunnerError(record, "OVERLOADED", "Runner event queue is full", true);
          this.closeRecord(record);
          return;
        }
        const runId = record.runId;
        if (
          record.finalReplayOnly &&
          (frame.event.type !== "run_finalized" ||
            frame.event.sequence !== record.replayFinalSequence)
        ) {
          this.sendRunnerError(
            record,
            "INVALID_FRAME",
            "Final replay connection only accepts the persisted final event",
            true,
          );
          this.closeRecord(record);
          return;
        }
        const event = this.deps.redactor.redactEvent(frame.event);
        if (event.type === "run_state" || event.type === "agent_start" || event.type === "run_finalized") {
          record.timer = undefined;
        }
        record.pendingEvents += 1;
        this.updatePendingEventsGauge();
        record.eventChain = record.eventChain
          .then(() => this.handleEvent(record, runId, event))
          .catch(() => undefined)
          .finally(() => {
            record.pendingEvents = Math.max(0, record.pendingEvents - 1);
            this.updatePendingEventsGauge();
          });
        return;
      }
    }
  }

  private updatePendingEventsGauge(): void {
    let total = 0;
    for (const candidate of this.records) total += candidate.pendingEvents;
    this.deps.metrics.set("runner_pending_events", total);
  }

  private async consumeOidcReplay(record: RunnerRecord): Promise<void> {
    if (record.auth.kind !== "oidc") return;
    const consumed = await withTransaction(this.deps.pool, (client) =>
      this.deps.oidcReplays.consume(client, record.auth.kind === "oidc" ? record.auth.claims : ({} as never), record.auth.kind === "oidc" ? record.auth.token : "", this.now()),
    );
    if (!consumed) {
      throw new RegistrationRejection("INVALID_REGISTRATION", "OIDC token replay detected");
    }
  }

  private async followupRegistrationPolicy(
    run: RunRecord,
    registration: RunnerRegistration,
    auth: RunnerAuthContext,
  ): Promise<PublicationPolicy> {
    const policy = await this.deps.publications?.policyForRun(run.id).catch(() => null);
    const pin = policy?.followup?.priorHeadSha;
    if (
      !policy || !pin ||
      (registration.controlPlaneRunId !== run.id && auth.kind !== "session") ||
      run.dispatchRequestId === null || (run.dispatchState !== "pending" && run.dispatchState !== "dispatched") ||
      registration.startMode !== "automatic" || registration.supervisionPolicy !== "factory_v1" ||
      registration.sha !== pin || registration.ref !== pin ||
      !run.model || !this.deps.config.allowedModels.includes(run.model) || registration.model !== run.model ||
      (registration.thinkingLevel ?? null) !== run.thinkingLevel || registration.executionMode !== run.executionMode
    ) {
      throw new RegistrationRejection("INVALID_REGISTRATION", "Registration does not match the pinned follow-up");
    }
    return policy;
  }

  private async handleRegister(record: RunnerRecord, registration: RunnerRegistration): Promise<void> {
    const config = this.deps.config;
    if (record.auth.kind === "dev-token") {
      if (config.production) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "Static runner tokens are disabled in production; use GitHub OIDC",
        );
      }
    } else if (record.auth.kind === "oidc") {
      try {
        validateOidcRegistration(config, record.auth.claims, registration);
      } catch (error) {
        if (error instanceof GitHubOidcError) {
          throw new RegistrationRejection("INVALID_REGISTRATION", error.message);
        }
        throw error;
      }
    } else {
      const session = record.auth.session;
      if (registration.runId === undefined || registration.runId !== session.runId) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "Runner session is bound to a different run",
        );
      }
      if (
        registration.controlPlaneRunId !== undefined &&
        registration.controlPlaneRunId !== session.runId
      ) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "Registration controlPlaneRunId does not match runner session",
        );
      }
      if (registration.repository.id !== session.repositoryId) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "Registration repository does not match runner session",
        );
      }
      if (
        session.githubRunId !== null &&
        registration.githubRunId !== session.githubRunId
      ) {
        throw new RegistrationRejection("INVALID_REGISTRATION", "Registration run id does not match session");
      }
      if (
        session.githubRunAttempt !== null &&
        registration.githubRunAttempt !== session.githubRunAttempt
      ) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "Registration run attempt does not match session",
        );
      }
    }

    if (config.production) {
      const allowed = findAllowedRepository(
        config,
        registration.repository.owner,
        registration.repository.name,
      );
      if (!allowed || (allowed.id !== undefined && allowed.id !== registration.repository.id)) {
        throw new RegistrationRejection("INVALID_REGISTRATION", "Repository is not allowlisted");
      }
    }

    let run: RunRecord | null = null;
    let wasExisting = false;
    let publicationPolicy: PublicationPolicy | undefined;
    const controlPlaneRunId = registration.controlPlaneRunId;
    const oidcWorkflowRepository =
      record.auth.kind === "oidc"
        ? {
            owner: record.auth.claims.repositoryOwner,
            name: record.auth.claims.repository.split("/")[1] ?? "",
            id: record.auth.claims.repositoryId,
          }
        : null;
    if (controlPlaneRunId !== undefined) {
      if (registration.runId !== undefined && registration.runId !== controlPlaneRunId) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "runId does not match controlPlaneRunId",
        );
      }
      run = await this.deps.runs.findById(controlPlaneRunId);
      if (!run) {
        throw new RegistrationRejection("INVALID_REGISTRATION", "Unknown controlPlaneRunId");
      }
      wasExisting = true;
      if (run.resumeFromCheckpointId !== null &&
          (registration.ref !== run.ref || registration.sha !== run.sha || run.ref !== run.sha)) {
        throw new RegistrationRejection("INVALID_REGISTRATION", "Resume registration must match the pinned checkout");
      }
      if (
        run.repositoryOwner !== registration.repository.owner ||
        run.repositoryName !== registration.repository.name ||
        run.repositoryId !== registration.repository.id
      ) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "Registration repository does not match pending run",
        );
      }
      if (
        run.dispatchState === "failed" ||
        run.dispatchState === "cancelled" ||
        run.dispatchState === "pending"
      ) {
        // A pending dispatch record may still be correlating; only failed/cancelled
        // records are rejected here.
        if (run.dispatchState !== "pending") {
          throw new RegistrationRejection("RUN_ALREADY_FINISHED", "Run dispatch did not succeed");
        }
      }
      if (
        record.auth.kind === "oidc" &&
        run.workflowRef !== null &&
        record.auth.claims.ref !== run.workflowRef
      ) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "OIDC workflow ref does not match pending dispatch ref",
        );
      }
      if (
        record.auth.kind === "oidc" &&
        (run.workflowRepository === undefined ||
          run.workflowRepository.owner.toLowerCase() !==
            record.auth.claims.repositoryOwner.toLowerCase() ||
          run.workflowRepository.name.toLowerCase() !==
            (record.auth.claims.repository.split("/")[1] ?? "").toLowerCase() ||
          run.workflowRepository.id !== record.auth.claims.repositoryId)
      ) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "OIDC workflow repository does not match pending run",
        );
      }
      if (
        record.auth.kind === "oidc" &&
        run.workflowSha !== null &&
        run.workflowSha !== record.auth.claims.sha
      ) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "OIDC workflow SHA does not match pending run",
        );
      }
      if (
        run.workflowRef !== null &&
        registration.workflowRef !== undefined &&
        registration.workflowRef !== run.workflowRef
      ) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "Registration workflowRef does not match pending run",
        );
      }
      // Validate before a first registration can bind or rewrite the target identity.
      const followup = run.orchestration?.supervisionPolicy === "factory_pr_followup_v1";
      if (followup) {
        publicationPolicy = await this.followupRegistrationPolicy(run, registration, record.auth);
      }
      const workflowRepository =
        oidcWorkflowRepository ??
        run.workflowRepository ??
        config.githubWorkflowRepository ??
        registration.repository;
      if (
        record.auth.kind === "oidc" &&
        (followup || claimRepository(record.auth) !== registrationRepository(registration) ||
          record.auth.claims.repositoryId !== registration.repository.id)
      ) {
        // OIDC was freshly verified against registration above. The original
        // checkout credential may expire before the runner session is renewed;
        // never waive its TTL for the first connection or grant another checkout.
        const renewal = followup && run.runnerConnectedAt !== null && run.checkoutBindingHash !== null &&
          run.resumeFromCheckpointId === null && run.resumeFromRunId === null &&
          run.githubRunId === record.auth.claims.runId && run.githubRunAttempt === record.auth.claims.runAttempt &&
          run.workflowRef === record.auth.claims.ref && run.workflowSha === record.auth.claims.sha &&
          run.ref === registration.ref && run.sha === registration.sha;
        const grant = await this.deps.pool.query<{ ok: number }>(
          `SELECT 1 AS ok
             FROM runner_checkout_grants
            WHERE run_id = $1
              AND workflow_repository_id = $2
              AND github_run_id = $3
              AND github_run_attempt = $4
              AND repository_id = $5
              AND ref = $6
              AND (expires_at > $7 OR ($8 AND repository_owner=$9 AND repository_name=$10))
            LIMIT 1`,
          [
            run.id,
            record.auth.claims.repositoryId,
            registration.githubRunId,
            registration.githubRunAttempt,
            registration.repository.id,
            registration.ref,
            new Date(this.now()).toISOString(),
            renewal,
            registration.repository.owner,
            registration.repository.name,
          ],
        );
        if ((grant.rowCount ?? 0) !== 1) {
          throw new RegistrationRejection(
            "INVALID_REGISTRATION",
            "Runner registration requires an issued checkout grant",
          );
        }
      }
      const targetShaPending =
        run.resumeFromCheckpointId === null &&
        /^0{40}$/.test(run.sha) &&
        run.ref === registration.ref;
      if (run.githubRunId !== null) {
        if (
          run.githubRunId !== registration.githubRunId ||
          run.githubRunAttempt !== registration.githubRunAttempt ||
          run.ref !== registration.ref ||
          (!targetShaPending && run.sha !== registration.sha)
        ) {
          throw new RegistrationRejection(
            "INVALID_REGISTRATION",
            "Registration does not match the existing run identity",
          );
        }
        if (targetShaPending) {
          try {
            const bound = await this.deps.runs.bindDispatchedIdentity(run.id, {
              githubRunId: registration.githubRunId,
              githubRunAttempt: registration.githubRunAttempt,
              ref: registration.ref,
              sha: registration.sha,
              ...(registration.workflowRef !== undefined
                ? { workflowRef: registration.workflowRef }
                : {}),
              ...(registration.workflowSha !== undefined
                ? { workflowSha: registration.workflowSha }
                : {}),
              workflowRepository,
            });
            if (!bound) {
              throw new RegistrationRejection("RUN_NOT_FOUND", "Run disappeared");
            }
            run = bound;
          } catch (error) {
            if (isUniqueViolation(error)) {
              throw new RegistrationRejection(
                "INVALID_REGISTRATION",
                "Registration conflicts with another run for this GitHub run attempt",
              );
            }
            throw error;
          }
        }
      } else {
        try {
          const bound = await this.deps.runs.bindDispatchedIdentity(run.id, {
            githubRunId: registration.githubRunId,
            githubRunAttempt: registration.githubRunAttempt,
            ref: registration.ref,
            sha: registration.sha,
            ...(registration.workflowRef !== undefined
              ? { workflowRef: registration.workflowRef }
              : {}),
            ...(registration.workflowSha !== undefined
              ? { workflowSha: registration.workflowSha }
              : {}),
            workflowRepository,
          });
          if (!bound) throw new RegistrationRejection("RUN_NOT_FOUND", "Run disappeared");
          run = bound;
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw new RegistrationRejection(
              "INVALID_REGISTRATION",
              "Registration conflicts with another run for this GitHub run attempt",
            );
          }
          throw error;
        }
      }
    } else if (registration.runId !== undefined) {
      if (record.auth.kind === "session") {
        // Already checked runId matches session; bind to that run only.
      }
      run = await this.deps.runs.findById(registration.runId);
      if (!run) {
        throw new RegistrationRejection("INVALID_REGISTRATION", "Unknown runId");
      }
      wasExisting = true;
      if (!identityMatches(run, registration)) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "Registration does not match the existing run identity",
        );
      }
    } else {
      if (record.auth.kind === "session") {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "Session-authenticated runner must supply its bound runId",
        );
      }
      if (
        record.auth.kind === "oidc" &&
        (claimRepository(record.auth) !== registrationRepository(registration) ||
          record.auth.claims.repositoryId !== registration.repository.id)
      ) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "Cross-repository runs require controlPlaneRunId correlation",
        );
      }
      const uncorrelatedWorkflowRepositoryId =
        record.auth.kind === "oidc"
          ? record.auth.claims.repositoryId
          : registration.repository.id;
      run = await this.deps.runs.findByRunKey(
        uncorrelatedWorkflowRepositoryId,
        registration.githubRunId,
        registration.githubRunAttempt,
      );
      if (run) {
        wasExisting = true;
        if (!identityMatches(run, registration)) {
          throw new RegistrationRejection(
            "INVALID_REGISTRATION",
            "Registration does not match the existing run identity",
          );
        }
      } else {
        try {
          run = await this.deps.runs.create({
            id: randomUUID(),
            repository: registration.repository,
            ...(oidcWorkflowRepository !== null
              ? { workflowRepository: oidcWorkflowRepository }
              : {}),
            githubRunId: registration.githubRunId,
            githubRunAttempt: registration.githubRunAttempt,
            ref: registration.ref,
            sha: registration.sha,
            ...(registration.target !== undefined ? { target: registration.target } : {}),
            ...(registration.objective !== undefined ? { objective: registration.objective } : {}),
            ...(registration.model !== undefined ? { model: registration.model } : {}),
            ...(registration.thinkingLevel !== undefined
              ? { thinkingLevel: registration.thinkingLevel }
              : {}),
            ...(registration.executionMode !== undefined
              ? { executionMode: registration.executionMode }
              : {}),
            ...(registration.workflowRef !== undefined
              ? { workflowRef: registration.workflowRef }
              : {}),
            ...(registration.workflowSha !== undefined
              ? { workflowSha: registration.workflowSha }
              : {}),
            status: "runner_connecting",
          });
        } catch (error) {
          if (isUniqueViolation(error)) {
            run = await this.deps.runs.findByRunKey(
              uncorrelatedWorkflowRepositoryId,
              registration.githubRunId,
              registration.githubRunAttempt,
            );
            if (!run || !identityMatches(run, registration)) {
              throw new RegistrationRejection(
                "INVALID_REGISTRATION",
                "Registration conflicts with an existing run",
              );
            }
          } else {
            throw error;
          }
        }
      }
    }

    if (!run) throw new RegistrationRejection("RUN_NOT_FOUND", "Run disappeared during registration");
    if (record.auth.kind === "session" && run.id !== record.auth.session.runId) {
      throw new RegistrationRejection("INVALID_REGISTRATION", "Runner session run mismatch");
    }
    const orchestrationRecord = await this.deps.orchestration.ensureForRun(run.id, {
      ...(registration.startMode !== undefined ? { startMode: registration.startMode } : {}),
      ...(registration.supervisionPolicy !== undefined
        ? { supervisionPolicy: registration.supervisionPolicy }
        : {}),
      ...(run.resumeFromCheckpointId !== null ? { bootstrapState: "skipped_resume" } : {}),
    });
    if (
      registration.startMode !== undefined &&
      registration.startMode !== orchestrationRecord.startMode
    ) {
      throw new RegistrationRejection(
        "INVALID_REGISTRATION",
        "Registration startMode does not match the stored run policy",
      );
    }
    if (orchestrationRecord.supervisionPolicy === "factory_pr_followup_v1") {
      publicationPolicy ??= await this.followupRegistrationPolicy(run, registration, record.auth);
    } else if (
      registration.supervisionPolicy !== undefined &&
      registration.supervisionPolicy !== orchestrationRecord.supervisionPolicy
    ) {
      throw new RegistrationRejection(
        "INVALID_REGISTRATION",
        "Registration supervisionPolicy does not match the stored run policy",
      );
    }
    let finalReplayOnly = false;
    if (run.endedAt !== null || run.result !== null) {
      const latestPage = await this.deps.events.eventsAfter(
        run.id,
        Math.max(0, run.latestSequence - 1),
        2,
      );
      const latestEvent = latestPage.events.at(-1) ?? null;
      const canReplayAcceptedOutcome =
        run.latestSequence >= 1 &&
        registration.lastAckedSequence === run.latestSequence - 1 &&
        latestEvent?.type === "run_finalized" &&
        latestEvent.sequence === run.latestSequence;
      if (!canReplayAcceptedOutcome) {
        throw new RegistrationRejection("RUN_ALREADY_FINISHED", "Run is already finished");
      }
      finalReplayOnly = true;
    }
    if (record.auth.kind === "oidc" && run.resumeFromCheckpointId === null) {
      // Normal dispatched/manual runs still accept OIDC with no resume source.
    }
    if (record.auth.kind === "oidc") {
      await this.consumeOidcReplay(record);
    }
    if (this.deps.registry.getRunner(run.id)) {
      throw new RegistrationRejection(
        "RUN_ALREADY_CONNECTED",
        "Another runner connection is active for this run attempt",
      );
    }
    if (record.closed) return;

    let resume: CheckpointResumeDescriptor | undefined;
    if (!finalReplayOnly && run.resumeFromCheckpointId !== null) {
      const checkpoint = await this.deps.checkpoints.findById(run.resumeFromCheckpointId);
      if (!checkpoint) {
        throw new RegistrationRejection("INVALID_REGISTRATION", "Resume checkpoint is unavailable");
      }
      if (checkpoint.status === "expired" || checkpoint.status === "revoked") {
        throw new RegistrationRejection("INVALID_REGISTRATION", "Resume checkpoint is unavailable");
      }
      if (
        checkpoint.status === "restored" &&
        checkpoint.restoredByRunId !== null &&
        checkpoint.restoredByRunId !== run.id
      ) {
        throw new RegistrationRejection("INVALID_REGISTRATION", "Checkpoint was already restored");
      }
      if (
        checkpoint.summary.repository === null ||
        checkpoint.summary.repository.owner !== run.repositoryOwner ||
        checkpoint.summary.repository.name !== run.repositoryName ||
        checkpoint.summary.repository.id !== run.repositoryId
      ) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "Checkpoint repository does not match run repository",
        );
      }
      if (checkpoint.summary.sourceRunId !== run.resumeFromRunId ||
          checkpoint.summary.checkpointId !== run.resumeFromCheckpointId ||
          checkpoint.summary.baseSha !== registration.sha || registration.ref !== registration.sha) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "Resume workspace or source does not match the checkpoint",
        );
      }
      if (Date.parse(checkpoint.expiresAt) <= this.now()) {
        throw new RegistrationRejection("INVALID_REGISTRATION", "Resume checkpoint has expired");
      }
      resume = {
        checkpoint: checkpoint.summary,
        pendingAnswer: run.resumeAnswer,
      };
    }

    if (!finalReplayOnly) {
      publicationPolicy ??= await this.deps.publications?.policyForRun(run.id);
    }
    record.setRunId(run.id);
    record.registered = true;
    const registered = this.deps.registry.registerRunner(record);
    if (!registered.ok) {
      record.registered = false;
      throw new RegistrationRejection(
        "RUN_ALREADY_CONNECTED",
        "Another runner connection is active for this run attempt",
      );
    }
    this.cancelOfflineTimer(run.id);

    if (finalReplayOnly) {
      record.finalReplayOnly = true;
      record.replayFinalSequence = run.latestSequence;
      if (record.closed) {
        this.deps.registry.unregisterRunner(record);
        record.registered = false;
        return;
      }
      const sent = sendFrame(
        record.socket,
        {
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_registered",
          runId: run.id,
          lastPersistedSequence: run.latestSequence,
          heartbeatIntervalMs: config.heartbeatIntervalMs,
        } satisfies ControlToRunnerFrame,
        config.maxOperatorBufferBytes,
      );
      if (!sent) {
        this.deps.registry.unregisterRunner(record);
        record.registered = false;
        return;
      }
      this.deps.metrics.inc("runner_registered_total");
      this.deps.metrics.inc("runner_final_replay_total");
      await this.deps.audit.recordBestEffort({
        actor: {
          type: "runner",
          id: String(run.repositoryId),
          login: `${run.repositoryOwner}/${run.repositoryName}`,
        },
        runId: run.id,
        action: "runner_final_replay",
        target: run.id,
        result: "success",
        details: {
          auth: record.auth.kind,
          repositoryId: run.repositoryId,
          githubRunId: run.githubRunId,
          githubRunAttempt: run.githubRunAttempt,
          finalSequence: run.latestSequence,
        },
      });
      return;
    }

    let connected: RunRecord | null;
    try {
      connected = await this.deps.runs.markRunnerConnected(run.id, record.connectionId);
    } catch (error) {
      this.deps.registry.unregisterRunner(record);
      record.registered = false;
      throw error;
    }
    if (!connected) {
      this.deps.registry.unregisterRunner(record);
      record.registered = false;
      throw new RegistrationRejection("RUN_NOT_FOUND", "Run disappeared during registration");
    }
    if (record.closed) {
      if (this.deps.registry.unregisterRunner(record)) {
        await this.deps.runs
          .markRunnerDisconnected(run.id, record.connectionId)
          .then((updated) => {
            if (updated && updated.endedAt === null && updated.status === "disconnected") {
              this.scheduleOfflineTimeout(run.id, updated.cancelRequestedAt !== null);
            }
          })
          .catch(() => undefined);
      }
      return;
    }

    const session = await this.deps.runnerSessions.create({
      runId: run.id,
      repositoryId: run.repositoryId,
      githubRunId: connected.githubRunId,
      githubRunAttempt: connected.githubRunAttempt,
      ttlMs: config.runnerSessionTtlMs,
      oidcJtiHash:
        record.auth.kind === "oidc" ? sha256Hex(`jti:${record.auth.claims.jti}`) : null,
    }, undefined, this.now());
    // Rotate away the previous session before acknowledging the reconnect so
    // the old token cannot race a fresh handshake.
    if (record.auth.kind === "session" && record.auth.session.id !== session.id) {
      await this.deps.runnerSessions
        .revokeSession(record.auth.session.id, 0)
        .catch(() => undefined);
    }

    const sent = sendFrame(
      record.socket,
      {
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_registered",
        runId: run.id,
        lastPersistedSequence: connected.latestSequence,
        heartbeatIntervalMs: config.heartbeatIntervalMs,
        ...(record.runTimer ? { runTimer: record.runTimer } : {}),
        sessionToken: session.token,
        ...(resume !== undefined ? { resume } : {}),
        ...(publicationPolicy !== undefined ? { publicationPolicy } : {}),
      } satisfies ControlToRunnerFrame,
      config.maxOperatorBufferBytes,
    );
    if (!sent) {
      await this.deps.runnerSessions.revokeSession(session.id, 0).catch(() => undefined);
    } else {
      const policy = await this.deps.orchestration.runnerPolicyFor(run.id);
      sendFrame(
        record.socket,
        {
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_policy",
          policy: {
            ...policy,
            ...(publicationPolicy !== undefined ? { publicationPolicy } : {}),
          },
        } satisfies ControlToRunnerFrame,
        config.maxOperatorBufferBytes,
      );
    }
    this.deps.metrics.inc("runner_registered_total");
    if (wasExisting) this.deps.metrics.inc("runner_reconnects_total");
    await this.deps.audit.recordBestEffort({
      actor: {
        type: "runner",
        id: String(connected.repositoryId),
        login: `${connected.repositoryOwner}/${connected.repositoryName}`,
      },
      runId: run.id,
      action: "runner_register",
      target: run.id,
      result: "success",
      details: {
        auth: record.auth.kind,
        repositoryId: connected.repositoryId,
        githubRunId: connected.githubRunId,
        githubRunAttempt: connected.githubRunAttempt,
        resume: resume !== undefined,
      },
    });

    // Prepare durable automatic bootstrap commands before redelivery, then
    // redeliver every unfinished command once under existing idempotency while
    // holding the per-run orchestration lock so maintenance/reconnect cannot
    // interleave a second send. Mark readyForCommands only after initial
    // registration/bootstrap delivery completes.
    await this.deps.orchestration.onRunnerRegistered(run.id, record).catch(() => undefined);
    record.readyForCommands = true;
    await this.deps.publications?.onRunnerRegistered(run.id).catch(() => undefined);
  }

  private async handleEvent(record: RunnerRecord, runId: string, event: BridgeEvent): Promise<void> {
    if (record.closed) return;
    if (event.runId !== runId) {
      this.sendRunnerError(
        record,
        "INVALID_REGISTRATION",
        "Event runId does not match the registered run",
        true,
      );
      this.closeRecord(record);
      return;
    }
    if (!Number.isInteger(event.sequence) || event.sequence < 1) {
      this.sendRunnerError(record, "INVALID_FRAME", "Runner events must have sequence >= 1", true);
      this.closeRecord(record);
      return;
    }

    const startedAt = this.now();
    try {
      let eventToPersist = event;
      if (event.type === "run_finalized") {
        const normalized = await this.deps.orchestration.normalizeFinalizedPayload(
          runId,
          event.payload,
        );
        if (normalized !== event.payload) {
          eventToPersist = { ...event, payload: normalized } as BridgeEvent;
        }
      }
      const result = await withTransaction(this.deps.pool, async (client) => {
        const runResult = await client.query<{ id: string; latest_sequence: number }>(
          "SELECT id, latest_sequence FROM runs WHERE id = $1 FOR UPDATE",
          [runId],
        );
        if (!runResult.rows[0]) {
          throw new InvalidEventError("Run does not exist");
        }
        if (
          event.sequence > runResult.rows[0].latest_sequence &&
          runResult.rows[0].latest_sequence >= this.deps.config.maxEventsPerRun
        ) {
          throw new RunEventLimitError(runId, this.deps.config.maxEventsPerRun);
        }
        const append = await this.deps.events.appendInTransaction(
          client,
          runId,
          eventToPersist,
          this.deps.config.maxEventBytes,
        );
        if (!append.duplicate) {
          await applyRunEventInTransaction(client, runId, eventToPersist);
          if (eventToPersist.type === "command_ack") {
            await this.deps.commands.markCompletedFromEvent(
              client,
              runId,
              eventToPersist.payload.commandId,
              true,
              eventToPersist.payload.data !== undefined
                ? { data: eventToPersist.payload.data }
                : {},
            );
          } else if (
            eventToPersist.type === "command_error" &&
            eventToPersist.payload.commandId !== undefined
          ) {
            await this.deps.commands.markCompletedFromEvent(
              client,
              runId,
              eventToPersist.payload.commandId,
              false,
              {
                code: eventToPersist.payload.code,
                message: eventToPersist.payload.message,
                ...(eventToPersist.payload.details !== undefined
                  ? { details: eventToPersist.payload.details }
                  : {}),
              },
            );
          }
          if (eventToPersist.type === "run_finalized") {
            await this.deps.runnerSessions.revokeForRun(
              runId,
              this.deps.config.runnerSessionReconnectGraceMs,
              client,
            );
          }
        }
        return append;
      });

      this.deps.metrics.inc("runner_events_persisted_total", result.duplicate ? 0 : 1);
      this.deps.metrics.inc("runner_event_bytes_total", result.duplicate ? 0 : result.sizeBytes);
      this.deps.metrics.observeDuration("runner_event_persist_ms", this.now() - startedAt);
      const canonicalEvent = result.event;
      const orchestrationRelevant =
        canonicalEvent.type === "run_state" ||
        canonicalEvent.type === "command_ack" ||
        canonicalEvent.type === "command_error" ||
        canonicalEvent.type === "dialog_resolved" ||
        canonicalEvent.type === "workflow_report" ||
        canonicalEvent.type === "workflow_projection" ||
        canonicalEvent.type === "checkpoint_restored" ||
        canonicalEvent.type === "run_finalized";
      if (!result.duplicate && canonicalEvent.type === "run_finalized") {
        await this.deps.orchestration
          .onRunnerEvent(runId, canonicalEvent, record)
          .catch(() => undefined);
      }
      const acceptedOutcome =
        canonicalEvent.type === "run_finalized"
          ? finalizedOutcomeFromPayload(runId, canonicalEvent.payload)
          : undefined;
      sendFrame(
        record.socket,
        {
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_event_ack",
          sequence: canonicalEvent.sequence,
          ...(acceptedOutcome !== undefined ? { acceptedOutcome } : {}),
        } satisfies ControlToRunnerFrame,
        this.deps.config.maxOperatorBufferBytes,
      );
      if (!result.duplicate) {
        if (canonicalEvent.type === "run_finalized") {
          this.cancelOfflineTimer(runId);
          await this.deps.audit.recordBestEffort({
            actor: { type: "runner" },
            runId,
            action: "run_finalized",
            target: runId,
            result: "success",
            details: {
              status: canonicalEvent.payload.status,
              reason: canonicalEvent.payload.reason,
            },
          });
        }
        this.deps.registry.broadcast(runId, canonicalEvent);
      }
      if (
        !result.duplicate &&
        orchestrationRelevant &&
        canonicalEvent.type !== "run_finalized"
      ) {
        await this.deps.orchestration
          .onRunnerEvent(runId, canonicalEvent, record)
          .catch(() => undefined);
      }
    } catch (error) {
      this.deps.metrics.inc("runner_events_rejected_total");
      if (error instanceof RunEventLimitError) {
        this.sendRunnerError(record, "OVERLOADED", error.message, true);
      } else if (error instanceof EventTooLargeError) {
        this.sendRunnerError(record, "FRAME_TOO_LARGE", error.message, true);
      } else if (error instanceof SequenceConflictError) {
        this.sendRunnerError(record, "SEQUENCE_CONFLICT", error.message, true);
      } else if (error instanceof SequenceGapError) {
        this.sendRunnerError(record, "SEQUENCE_GAP", error.message, true);
      } else if (error instanceof InvalidEventError) {
        this.sendRunnerError(record, "INVALID_FRAME", error.message, true);
      } else {
        this.sendRunnerError(record, "INTERNAL_ERROR", "Failed to persist runner event", true);
      }
      this.closeRecord(record);
    }
  }

  private async handleClose(record: RunnerRecord): Promise<void> {
    if (record.cleaned) return;
    record.cleaned = true;
    record.closed = true;
    this.records.delete(record);
    this.deps.metrics.set("runner_connections_active", this.records.size);
    this.updatePendingEventsGauge();
    if (!record.registered || !record.runId) return;
    const wasActive = this.deps.registry.unregisterRunner(record);
    if (!wasActive) return;
    this.deps.metrics.inc("runner_disconnects_total");
    if (record.finalReplayOnly) return;
    const runId = record.runId;
    try {
      const updated = await this.deps.runs.markRunnerDisconnected(runId, record.connectionId);
      if (
        updated &&
        updated.endedAt === null &&
        updated.status === "disconnected" &&
        !this.closed
      ) {
        this.scheduleOfflineTimeout(runId, updated.cancelRequestedAt !== null);
      }
    } catch {
      // Disconnect bookkeeping failures must not crash the control plane.
    }
  }

  private offlineDelayMs(cancelRequested: boolean): number {
    const fullTimeout = this.deps.config.runnerOfflineTimeoutMs;
    if (!cancelRequested) return fullTimeout;
    const grace = this.deps.cancelledOfflineGraceMs ?? DEFAULT_CANCELLED_OFFLINE_GRACE_MS;
    return Math.max(0, Math.min(grace, fullTimeout));
  }

  onCancelRequested(runId: string): void {
    if (this.closed) return;
    if (this.deps.registry.getRunner(runId)) return;
    // Runner is already disconnected; shorten offline finalization to the
    // post-cancel grace window instead of waiting the full offline timeout.
    this.scheduleOfflineTimeout(runId, true);
  }

  async sweepStaleDisconnectedRuns(limit = 100): Promise<number> {
    if (this.closed) return 0;
    const disconnected = await this.deps.runs.listDisconnectedRuns(limit);
    const nowMs = this.now();
    let finalizedCount = 0;
    for (const run of disconnected) {
      if (this.closed) break;
      if (this.deps.registry.getRunner(run.id)) continue;
      const cancelRequested = run.cancelRequestedAt !== null;
      const disconnectedMs = Date.parse(run.runnerDisconnectedAt ?? run.updatedAt);
      const cancelMs = run.cancelRequestedAt !== null ? Date.parse(run.cancelRequestedAt) : 0;
      const referenceMs = cancelRequested
        ? Math.max(Number.isFinite(disconnectedMs) ? disconnectedMs : 0, Number.isFinite(cancelMs) ? cancelMs : 0)
        : Number.isFinite(disconnectedMs)
          ? disconnectedMs
          : 0;
      const delayMs = this.offlineDelayMs(cancelRequested);
      if (nowMs - referenceMs >= delayMs) {
        this.cancelOfflineTimer(run.id);
        const didFinalize = await this.handleOfflineTimeout(run.id);
        if (didFinalize) finalizedCount += 1;
      } else if (!this.offlineTimers.has(run.id)) {
        const remainingMs = Math.max(10, delayMs - Math.max(0, nowMs - referenceMs));
        this.scheduleOfflineTimeoutWithDelay(run.id, remainingMs);
      }
    }
    return finalizedCount;
  }

  private scheduleOfflineTimeout(runId: string, cancelRequested = false): void {
    this.scheduleOfflineTimeoutWithDelay(runId, this.offlineDelayMs(cancelRequested));
  }

  private scheduleOfflineTimeoutWithDelay(runId: string, delayMs: number): void {
    if (this.closed) return;
    this.cancelOfflineTimer(runId);
    const timer = setTimeout(() => {
      this.offlineTimers.delete(runId);
      void this.handleOfflineTimeout(runId);
    }, delayMs);
    timer.unref?.();
    this.offlineTimers.set(runId, timer);
  }

  private cancelOfflineTimer(runId: string): void {
    const existing = this.offlineTimers.get(runId);
    if (existing) {
      clearTimeout(existing);
      this.offlineTimers.delete(runId);
    }
  }

  private async handleOfflineTimeout(runId: string): Promise<boolean> {
    if (this.closed) return false;
    if (this.deps.registry.getRunner(runId)) return false;
    try {
      const message = `Runner was disconnected for more than ${this.deps.config.runnerOfflineTimeoutMs}ms`;
      const finalized = await finalizeOfflineRun(
        this.deps.pool,
        this.deps.events,
        runId,
        this.deps.config.maxEventBytes,
        message,
      );
      if (finalized.event) {
        await this.deps.runnerSessions
          .revokeForRun(runId, this.deps.config.runnerSessionReconnectGraceMs)
          .catch(() => undefined);
        this.deps.metrics.inc("run_offline_timeouts_total");
        if (finalized.event.type === "run_finalized") {
          await this.deps.audit.recordBestEffort({
            actor: { type: "system", login: "offline_timeout" },
            runId,
            action: "run_finalized",
            target: runId,
            result: "success",
            details: { status: finalized.event.payload.status, reason: finalized.event.payload.reason },
          });
        }
        await this.deps.publications?.onRunnerOffline(runId).catch(() => undefined);
        this.deps.registry.broadcast(runId, finalized.event);
        await this.deps.orchestration.refreshRun(runId).catch(() => undefined);
        return true;
      }
      return false;
    } catch {
      // Offline finalization is best-effort; next restart/query still sees disconnected state.
      return false;
    }
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}
