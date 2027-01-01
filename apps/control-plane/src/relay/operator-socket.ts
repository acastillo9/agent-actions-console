import { createHash, randomUUID } from "node:crypto";
import type { RawData } from "ws";
import type { WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  isTerminalRunStatus,
  parseCommandBytes,
  type BridgeEvent,
  type BrowserCommand,
  type ErrorCode,
  type EventPayloads,
} from "@agent-actions-console/protocol";
import type { ControlPlaneConfig } from "../config.js";
import type { AuditRepository } from "../audit.js";
import type { CommandsRepository } from "../commands/repository.js";
import { stableJson, type EventsRepository } from "../events/repository.js";
import type { MetricsRegistry } from "../metrics.js";
import {
  OperatorSessionExpiredError,
  type OperatorActor,
  type PermissionService,
} from "../auth/operator-session.js";
import {
  commandAction,
  isAuthorizedForAction,
  requiredRoleForAction,
  type Role,
} from "../auth/policy.js";
import type { RunRecord, RunsRepository } from "../runs/repository.js";
import type { OrchestrationService } from "../orchestration/service.js";
import type { PublicationService } from "../publication/service.js";
import type { OperatorConnection, RunRegistry } from "./run-registry.js";

export interface OperatorSocketDeps {
  config: ControlPlaneConfig;
  registry: RunRegistry;
  runs: RunsRepository;
  events: EventsRepository;
  commands: CommandsRepository;
  audit: AuditRepository;
  metrics: MetricsRegistry;
  permissions: PermissionService;
  orchestration?: OrchestrationService;
  publications?: PublicationService;
  now?: () => number;
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

function stableCommandHash(command: BrowserCommand): string {
  return createHash("sha256").update(stableJson(command)).digest("hex");
}

interface OperatorRecord extends OperatorConnection {
  readonly connectionId: string;
  readonly runId: string;
  readonly socket: WebSocket;
  readonly actor: OperatorActor;
  readonly role: Role | null;
  active: boolean;
  closed: boolean;
  lastSentSequence: number;
  lastSeenAt: number;
  bufferedEvents: BridgeEvent[];
  messageChain: Promise<void>;
  pendingMessages: number;
  rateWindowStart: number;
  rateCount: number;
  rateViolations: number;
}

export class OperatorSocketManager {
  private readonly records = new Set<OperatorRecord>();
  private readonly now: () => number;

  constructor(private readonly deps: OperatorSocketDeps) {
    this.now = deps.now ?? Date.now;
  }

  async handleConnection(
    socket: WebSocket,
    runId: string,
    actor: OperatorActor = {
      type: "dev-token",
      sessionId: "dev-token",
      userId: "dev",
      login: "dev-operator",
    },
    role: Role | null = this.deps.config.production ? null : "admin",
  ): Promise<void> {
    this.deps.metrics.inc("operator_connections_total");
    const record: OperatorRecord = {
      connectionId: randomUUID(),
      runId,
      socket,
      actor,
      role,
      active: false,
      closed: false,
      lastSentSequence: 0,
      lastSeenAt: this.now(),
      bufferedEvents: [],
      messageChain: Promise.resolve(),
      pendingMessages: 0,
      rateWindowStart: this.now(),
      rateCount: 0,
      rateViolations: 0,
      deliverLive: (event: BridgeEvent) => this.deliverLive(record, event),
    };
    this.records.add(record);
    this.deps.metrics.set("operator_connections_active", this.records.size);
    this.deps.registry.addOperator(record);

    const listenersAttached = Promise.resolve();
    const setup = (async () => {
      try {
        const bounds = await this.deps.events.bounds(runId);
        this.sendEvent(
          record,
          this.makeControlEvent(record, "connection_state", {
            connected: true,
            activeClients: this.deps.registry.operatorCount(runId),
            latestSequence: bounds.latestSequence,
            oldestSequence: bounds.oldestSequence,
          }),
        );
        if (record.closed) {
          this.cleanup(record);
        } else {
          await this.deps.orchestration?.reconcileRun(runId).catch(() => undefined);
        }
      } catch {
        this.closeWithError(record, 1011, "Failed to load run state");
      }
    })();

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
      if (record.rateCount > this.deps.config.maxOperatorMessagesPerWindow) {
        record.rateViolations += 1;
        this.deps.metrics.inc("operator_messages_rate_limited_total");
        if (record.rateViolations > this.deps.config.maxOperatorMessagesPerWindow) {
          this.closeWithError(record, 1008, "operator rate limit exceeded");
          return;
        }
        this.sendTransientCommandError(
          record,
          undefined,
          undefined,
          "RATE_LIMITED",
          "Operator message rate limit exceeded",
        );
        return;
      }
      if (record.pendingMessages >= 256) {
        this.deps.metrics.inc("operator_queue_overflows_total");
        this.closeWithError(record, 1013, "operator message queue is full");
        return;
      }
      const raw = rawDataToString(data);
      record.pendingMessages += 1;
      record.messageChain = record.messageChain
        .then(() => listenersAttached)
        .then(() => setup)
        .then(() => this.handleMessage(record, raw))
        .catch(() => undefined)
        .finally(() => {
          record.pendingMessages = Math.max(0, record.pendingMessages - 1);
        });
    });

    const cleanup = (): void => this.cleanup(record);
    socket.on("close", cleanup);
    socket.on("error", cleanup);
    await setup;
  }

  sweepHeartbeats(now: number = this.now()): void {
    const threshold = this.deps.config.heartbeatIntervalMs * 2.5;
    for (const record of [...this.records]) {
      if (record.closed) continue;
      if (now - record.lastSeenAt > threshold) {
        if (record.socket.bufferedAmount > 0) {
          this.closeWithError(record, 1013, "slow consumer; reconnect with resume");
          continue;
        }
        try {
          record.socket.terminate();
        } catch {
          // Ignore.
        }
        this.cleanup(record);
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
        this.cleanup(record);
      }
    }
    this.deps.metrics.set("operator_connections_active", this.records.size);
  }

  closeAll(): void {
    for (const record of [...this.records]) {
      try {
        record.socket.close(1001, "control plane shutting down");
      } catch {
        // Ignore.
      }
      this.cleanup(record);
      try {
        record.socket.terminate();
      } catch {
        // Ignore.
      }
    }
  }

  private cleanup(record: OperatorRecord): void {
    if (record.closed) return;
    record.closed = true;
    this.records.delete(record);
    this.deps.metrics.set("operator_connections_active", this.records.size);
    this.deps.registry.removeOperator(record);
    record.bufferedEvents = [];
    this.updateBufferedGauge();
  }

  private closeWithError(record: OperatorRecord, code: number, reason: string): void {
    if (!record.closed) {
      try {
        record.socket.close(code, reason.slice(0, 120));
      } catch {
        // Ignore.
      }
    }
    this.cleanup(record);
  }

  private deliverLive(record: OperatorRecord, event: BridgeEvent): void {
    if (record.closed) return;
    if (record.active) {
      this.sendEvent(record, event);
      return;
    }
    if (record.bufferedEvents.length >= this.deps.config.maxBufferedOperatorEvents) {
      this.closeWithError(record, 1013, "slow consumer; reconnect with resume");
      return;
    }
    record.bufferedEvents.push(event);
    this.updateBufferedGauge();
  }

  private updateBufferedGauge(): void {
    let total = 0;
    for (const candidate of this.records) total += candidate.bufferedEvents.length;
    this.deps.metrics.set("operator_buffered_events", total);
  }

  private sendEvent(record: OperatorRecord, event: BridgeEvent): void {
    if (record.closed) return;
    if (event.sequence > 0) {
      if (event.sequence <= record.lastSentSequence) return;
      record.lastSentSequence = event.sequence;
    }
    this.writeFrame(record, event);
  }

  private writeFrame(record: OperatorRecord, payload: unknown): void {
    const socket = record.socket;
    if (record.closed || socket.readyState !== socket.OPEN) return;
    if (socket.bufferedAmount > this.deps.config.maxOperatorBufferBytes) {
      this.closeWithError(record, 1013, "slow consumer; reconnect with resume");
      return;
    }
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      // Close/error handlers clean up the connection.
    }
  }

  private makeControlEvent<T extends "connection_state" | "replay_gap">(
    record: OperatorRecord,
    type: T,
    payload: EventPayloads[T],
  ): BridgeEvent {
    return {
      protocolVersion: PROTOCOL_VERSION,
      runId: record.runId,
      sequence: 0,
      timestamp: new Date().toISOString(),
      type,
      payload,
    } as BridgeEvent;
  }

  private sendTransientCommandAck(
    record: OperatorRecord,
    commandId: string,
    commandType: BrowserCommand["type"],
    options: { data?: unknown; duplicate?: boolean } = {},
  ): void {
    const event: BridgeEvent = {
      protocolVersion: PROTOCOL_VERSION,
      runId: record.runId,
      sequence: 0,
      timestamp: new Date().toISOString(),
      type: "command_ack",
      payload: {
        commandId,
        commandType,
        ...(options.duplicate === true ? { duplicate: true } : {}),
        ...(options.data !== undefined ? { data: options.data } : {}),
      },
    };
    this.writeFrame(record, event);
  }

  private sendTransientCommandError(
    record: OperatorRecord,
    commandId: string | undefined,
    commandType: string | undefined,
    code: ErrorCode,
    message: string,
    details?: unknown,
  ): void {
    const event: BridgeEvent = {
      protocolVersion: PROTOCOL_VERSION,
      runId: record.runId,
      sequence: 0,
      timestamp: new Date().toISOString(),
      type: "command_error",
      payload: {
        ...(commandId !== undefined ? { commandId } : {}),
        ...(commandType !== undefined ? { commandType } : {}),
        code,
        message,
        ...(details !== undefined ? { details } : {}),
      },
    };
    this.writeFrame(record, event);
  }

  private async handleMessage(record: OperatorRecord, raw: string): Promise<void> {
    if (record.closed) return;
    const parsed = parseCommandBytes(raw);
    if (!parsed.ok) {
      this.deps.metrics.inc("operator_invalid_commands_total");
      this.sendTransientCommandError(
        record,
        parsed.error.commandId,
        parsed.error.commandType,
        parsed.error.code,
        parsed.error.message,
      );
      return;
    }
    const command = parsed.command;
    const run = await this.deps.runs.findById(record.runId);
    if (!run) {
      this.sendTransientCommandError(
        record,
        command.commandId,
        command.type,
        "RUN_NOT_FOUND",
        "Run does not exist",
      );
      return;
    }
    // Re-check the current repository role with the bounded permission cache on
    // every message so access removal is denied within the cache bound even for
    // an already-open WebSocket.
    let role: Role | null;
    try {
      role = await this.deps.permissions.getRole(record.actor, {
        owner: run.repositoryOwner,
        name: run.repositoryName,
        id: run.repositoryId,
      });
    } catch (error) {
      if (error instanceof OperatorSessionExpiredError) {
        await this.deps.audit.recordBestEffort({
          actor: { type: record.actor.type, id: record.actor.userId, login: record.actor.login },
          runId: record.runId,
          action: "auth_session_expired",
          target: command.type,
          result: "success",
          correlationId: command.commandId,
          details: { reason: "github_oauth_token_invalid_or_expired", outcome: "revoked" },
        });
        this.closeWithError(record, 4401, "session expired");
        return;
      }
      throw error;
    }
    if (!isAuthorizedForAction(role, "view")) {
      this.deps.metrics.inc("operator_commands_denied_total");
      await this.deps.audit.recordBestEffort({
        actor: { type: record.actor.type, id: record.actor.userId, login: record.actor.login },
        runId: record.runId,
        action: "command",
        target: command.type,
        result: "denied",
        correlationId: command.commandId,
        details: {
          commandType: command.type,
          requiredRole: "viewer",
          role: null,
          reason: "session_or_repository_access_removed",
        },
      });
      this.sendTransientCommandError(
        record,
        command.commandId,
        command.type,
        "FORBIDDEN",
        "Repository access is no longer authorized",
      );
      this.closeWithError(record, 1008, "repository access denied");
      return;
    }
    if (command.type === "ping") {
      const bounds = await this.deps.events.bounds(record.runId);
      this.sendTransientCommandAck(record, command.commandId, "ping", {
        data: { nonce: command.nonce ?? null, latestSequence: bounds.latestSequence },
      });
      return;
    }
    if (command.type === "resume") {
      await this.handleResume(record, command);
      return;
    }
    await this.handleRunnerCommand(record, command, run, role);
  }

  private async handleResume(
    record: OperatorRecord,
    command: Extract<BrowserCommand, { type: "resume" }>,
  ): Promise<void> {
    let effectiveAfter = command.afterSequence;
    let gap = false;
    const bounds = await this.deps.events.bounds(record.runId);
    const latest = bounds.latestSequence;
    const oldest = bounds.oldestSequence;

    if (command.runId !== undefined && command.runId !== record.runId && command.afterSequence > 0) {
      this.writeFrame(
        record,
        this.makeControlEvent(record, "replay_gap", {
          reason: "run_changed",
          requestedAfterSequence: command.afterSequence,
          oldestSequence: oldest,
          latestSequence: latest,
          previousRunId: command.runId,
        }),
      );
      effectiveAfter = 0;
      gap = true;
    } else if (command.afterSequence > latest) {
      this.writeFrame(
        record,
        this.makeControlEvent(record, "replay_gap", {
          reason: "cursor_ahead",
          requestedAfterSequence: command.afterSequence,
          oldestSequence: oldest,
          latestSequence: latest,
        }),
      );
      effectiveAfter = 0;
      gap = true;
    }

    if (
      !gap &&
      oldest !== null &&
      effectiveAfter > 0 &&
      effectiveAfter + 1 < oldest
    ) {
      this.writeFrame(
        record,
        this.makeControlEvent(record, "replay_gap", {
          reason: "cursor_before_oldest",
          requestedAfterSequence: command.afterSequence,
          oldestSequence: oldest,
          latestSequence: latest,
        }),
      );
      gap = true;
    }

    // Buffer live broadcasts while replaying so overlap is deduplicated below.
    record.active = false;
    // The HTTP snapshot can already include an event buffered on this socket.
    // Even an empty replay must suppress everything through the accepted cursor.
    record.lastSentSequence = Math.max(record.lastSentSequence, effectiveAfter);
    let replayed = 0;
    const targetLatest = latest;
    let cursor = effectiveAfter;
    while (cursor < targetLatest && !record.closed) {
      const pageSize = Math.min(500, targetLatest - cursor);
      const page = await this.deps.events.eventsAfter(record.runId, cursor, pageSize);
      if (page.events.length === 0) break;
      for (const event of page.events) {
        if (event.sequence > targetLatest) break;
        if (record.closed) break;
        this.sendEvent(record, event);
        replayed += 1;
        cursor = Math.max(cursor, event.sequence);
      }
      if (!page.hasMore && page.events.length < pageSize) break;
    }

    if (record.closed) return;
    record.active = true;
    const buffered = record.bufferedEvents;
    record.bufferedEvents = [];
    buffered.sort((a, b) => a.sequence - b.sequence);
    for (const event of buffered) {
      if (record.closed) break;
      this.sendEvent(record, event);
    }
    this.updateBufferedGauge();
    this.sendTransientCommandAck(record, command.commandId, "resume", {
      data: {
        replayed,
        oldestSequence: oldest,
        latestSequence: latest,
        gap,
      },
    });
  }

  private async approvalKindFor(
    runId: string,
    requestId: string,
  ): Promise<string | null> {
    const projection = await this.deps.events.latestWorkflowProjection(runId).catch(() => null);
    if (!projection) return null;
    const approval = projection.approvals.find((candidate) => candidate.dialogRequestId === requestId);
    return approval?.kind ?? null;
  }

  private async handleRunnerCommand(
    record: OperatorRecord,
    command: BrowserCommand,
    run: RunRecord,
    currentRole: Role | null,
  ): Promise<void> {
    let approvalKind: string | null = null;
    if (command.type === "dialog_response") {
      approvalKind = await this.approvalKindFor(record.runId, command.requestId);
    }
    const action = commandAction(command, { approvalKind });
    const requiredRole = requiredRoleForAction(action);
    if (!isAuthorizedForAction(currentRole, action)) {
      this.deps.metrics.inc("operator_commands_denied_total");
      await this.deps.audit.recordBestEffort({
        actor: { type: record.actor.type, id: record.actor.userId, login: record.actor.login },
        runId: record.runId,
        action: "command",
        target: command.type,
        result: "denied",
        correlationId: command.commandId,
        details: {
          commandType: command.type,
          requiredRole,
          role: currentRole,
          ...(approvalKind !== null ? { approvalKind } : {}),
        },
      });
      this.sendTransientCommandError(
        record,
        command.commandId,
        command.type,
        "FORBIDDEN",
        `Action requires ${requiredRole} role`,
      );
      return;
    }

    if (isTerminalRunStatus(run.status) || run.endedAt !== null) {
      this.sendTransientCommandError(
        record,
        command.commandId,
        command.type,
        "RUN_ALREADY_FINISHED",
        `Run is already ${run.status}`,
      );
      return;
    }

    if (
      command.type === "dialog_response" &&
      approvalKind === "finish" &&
      this.deps.publications !== undefined
    ) {
      const projection = await this.deps.events
        .latestWorkflowProjection(record.runId)
        .catch(() => null);
      const check = await this.deps.publications.validateOperatorDialogBinding(
        record.runId,
        projection,
        command,
        { type: record.actor.type, id: record.actor.userId, role: currentRole },
      );
      if (!check.ok) {
        await this.deps.audit.recordBestEffort({
          actor: { type: record.actor.type, id: record.actor.userId, login: record.actor.login },
          runId: record.runId,
          action: "command",
          target: command.type,
          result: "denied",
          correlationId: command.commandId,
          details: {
            commandType: command.type,
            approvalKind,
            reason: check.code,
          },
        });
        this.sendTransientCommandError(
          record,
          command.commandId,
          command.type,
          check.code,
          check.message,
        );
        return;
      }
    }

    const requestHash = stableCommandHash(command);
    const inserted = await this.deps.commands.insertPending(
      record.runId,
      command,
      requestHash,
      undefined,
      record.actor.login,
      {
        type: record.actor.type,
        id: record.actor.userId,
        role: currentRole,
      },
    );
    const recordCommand = inserted.record;
    if (!inserted.inserted) {
      if (recordCommand.requestHash !== requestHash) {
        this.sendTransientCommandError(
          record,
          command.commandId,
          command.type,
          "DUPLICATE_COMMAND_ID",
          "commandId was already used for a different command",
        );
        return;
      }
      if (recordCommand.state === "completed") {
        this.sendTransientCommandAck(record, command.commandId, command.type, {
          duplicate: true,
          ...(recordCommand.result !== null && recordCommand.result !== undefined
            ? { data: recordCommand.result }
            : {}),
        });
        return;
      }
      if (recordCommand.state === "failed" && recordCommand.error) {
        this.sendTransientCommandError(
          record,
          command.commandId,
          command.type,
          recordCommand.error.code,
          recordCommand.error.message,
          recordCommand.error.details,
        );
        return;
      }
    }

    const auditDetails: Record<string, unknown> = {
      commandType: command.type,
      role: currentRole,
      ...(approvalKind !== null ? { approvalKind } : {}),
    };

    const runner = this.deps.registry.getRunner(record.runId);
    if (!runner) {
      const error = {
        code: "RUNNER_DISCONNECTED" as const,
        message: "Runner is not connected for this run",
      };
      await this.deps.commands.markFailedDelivery(record.runId, command.commandId, error);
      await this.deps.audit.recordBestEffort({
        actor: { type: record.actor.type, id: record.actor.userId, login: record.actor.login },
        runId: record.runId,
        action: "command",
        target: command.type,
        result: "failure",
        correlationId: command.commandId,
        details: { ...auditDetails, reason: "runner_disconnected" },
      });
      this.sendTransientCommandError(
        record,
        command.commandId,
        command.type,
        error.code,
        error.message,
      );
      return;
    }

    const sent = runner.send({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_command",
      command,
    });
    if (!sent) {
      const error = {
        code: "RUNNER_DISCONNECTED" as const,
        message: "Failed to send command to runner",
      };
      await this.deps.commands.markFailedDelivery(record.runId, command.commandId, error);
      await this.deps.audit.recordBestEffort({
        actor: { type: record.actor.type, id: record.actor.userId, login: record.actor.login },
        runId: record.runId,
        action: "command",
        target: command.type,
        result: "failure",
        correlationId: command.commandId,
        details: { ...auditDetails, reason: "send_failed" },
      });
      this.sendTransientCommandError(
        record,
        command.commandId,
        command.type,
        error.code,
        error.message,
      );
      return;
    }
    await this.deps.commands.markDelivered(record.runId, command.commandId);
    this.deps.metrics.inc("operator_commands_allowed_total");
    await this.deps.audit.recordBestEffort({
      actor: { type: record.actor.type, id: record.actor.userId, login: record.actor.login },
      runId: record.runId,
      action: "command",
      target: command.type,
      result: "allowed",
      correlationId: command.commandId,
      details: auditDetails,
    });
  }
}
