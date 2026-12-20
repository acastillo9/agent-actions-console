import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { RawData, WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  RELAY_LIMITS,
  parseRunnerToControlFrame,
  type BridgeEvent,
  type ControlToRunnerFrame,
  type RelayErrorCode,
  type RunnerRegistration,
  type RunnerToControlFrame,
} from "@agent-actions-console/protocol";
import type { ControlPlaneConfig } from "../config.js";
import type { CommandsRepository } from "../commands/repository.js";
import { withTransaction } from "../db/migrations.js";
import {
  EventTooLargeError,
  InvalidEventError,
  SequenceConflictError,
  SequenceGapError,
  type EventsRepository,
} from "../events/repository.js";
import {
  applyRunEventInTransaction,
  finalizeOfflineRun,
} from "../runs/finalize.js";
import type { RunRecord, RunsRepository } from "../runs/repository.js";
import type { RunnerConnection, RunRegistry } from "./run-registry.js";

export interface RunnerSocketDeps {
  config: ControlPlaneConfig;
  pool: Pool;
  registry: RunRegistry;
  runs: RunsRepository;
  events: EventsRepository;
  commands: CommandsRepository;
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
  private _runId = "";
  registered = false;
  registering = false;
  closed = false;
  cleaned = false;
  invalidFrames = 0;
  lastSeenAt = Date.now();
  isAlive = true;
  eventChain: Promise<void> = Promise.resolve();

  constructor(connectionId: string, socket: WebSocket) {
    this.connectionId = connectionId;
    this.socket = socket;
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

  constructor(private readonly deps: RunnerSocketDeps) {}

  handleConnection(socket: WebSocket): void {
    const record = new RunnerRecord(randomUUID(), socket);
    this.records.add(record);

    socket.on("pong", () => {
      record.lastSeenAt = Date.now();
    });

    socket.on("message", (data: RawData) => {
      record.lastSeenAt = Date.now();
      if (record.closed) return;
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

  sweepHeartbeats(now: number = Date.now()): void {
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
        message: message.slice(0, RELAY_LIMITS.maxErrorChars),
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
            this.sendRunnerError(record, error.code, error.message, true);
          } else {
            this.sendRunnerError(record, "INTERNAL_ERROR", "Registration failed", true);
          }
          this.closeRecord(record);
        });
        return;
      }
      case "runner_heartbeat": {
        record.isAlive = true;
        if (record.registered && record.runId) {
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
        const runId = record.runId;
        const event = frame.event;
        record.eventChain = record.eventChain
          .then(() => this.handleEvent(record, runId, event))
          .catch(() => undefined);
        return;
      }
    }
  }

  private async handleRegister(record: RunnerRecord, registration: RunnerRegistration): Promise<void> {
    let run: RunRecord | null = null;

    if (registration.runId !== undefined) {
      run = await this.deps.runs.findById(registration.runId);
      if (!run) {
        throw new RegistrationRejection("INVALID_REGISTRATION", "Unknown runId");
      }
      if (!identityMatches(run, registration)) {
        throw new RegistrationRejection(
          "INVALID_REGISTRATION",
          "Registration does not match the existing run identity",
        );
      }
    } else {
      run = await this.deps.runs.findByRunKey(
        registration.repository.id,
        registration.githubRunId,
        registration.githubRunAttempt,
      );
      if (run) {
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
            githubRunId: registration.githubRunId,
            githubRunAttempt: registration.githubRunAttempt,
            ref: registration.ref,
            sha: registration.sha,
            ...(registration.target !== undefined ? { target: registration.target } : {}),
            ...(registration.objective !== undefined ? { objective: registration.objective } : {}),
            ...(registration.model !== undefined ? { model: registration.model } : {}),
            ...(registration.executionMode !== undefined
              ? { executionMode: registration.executionMode }
              : {}),
            status: "runner_connecting",
          });
        } catch (error) {
          if (isUniqueViolation(error)) {
            run = await this.deps.runs.findByRunKey(
              registration.repository.id,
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

    if (run.endedAt !== null || run.result !== null) {
      throw new RegistrationRejection("RUN_ALREADY_FINISHED", "Run is already finished");
    }
    if (this.deps.registry.getRunner(run.id)) {
      throw new RegistrationRejection(
        "RUN_ALREADY_CONNECTED",
        "Another runner connection is active for this run attempt",
      );
    }
    if (record.closed) return;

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
              this.scheduleOfflineTimeout(run.id);
            }
          })
          .catch(() => undefined);
      }
      return;
    }

    sendFrame(
      record.socket,
      {
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_registered",
        runId: run.id,
        lastPersistedSequence: connected.latestSequence,
        heartbeatIntervalMs: this.deps.config.heartbeatIntervalMs,
      } satisfies ControlToRunnerFrame,
      this.deps.config.maxOperatorBufferBytes,
    );

    // Redeliver commands that were accepted before the disconnect. Runner-side
    // commandId deduplication makes this idempotent.
    const unfinished = await this.deps.commands.listUnfinished(
      run.id,
      RELAY_LIMITS.maxCommandsPerReconnect,
    );
    for (const command of unfinished) {
      const sent = sendFrame(
        record.socket,
        {
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_command",
          command: command.request,
        } satisfies ControlToRunnerFrame,
        this.deps.config.maxOperatorBufferBytes,
      );
      if (!sent) break;
      await this.deps.commands.markDelivered(run.id, command.commandId).catch(() => undefined);
    }
  }

  private async handleEvent(record: RunnerRecord, runId: string, event: BridgeEvent): Promise<void> {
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

    try {
      const result = await withTransaction(this.deps.pool, async (client) => {
        const runResult = await client.query<{ id: string }>(
          "SELECT id FROM runs WHERE id = $1 FOR UPDATE",
          [runId],
        );
        if (!runResult.rows[0]) {
          throw new InvalidEventError("Run does not exist");
        }
        const append = await this.deps.events.appendInTransaction(
          client,
          runId,
          event,
          this.deps.config.maxEventBytes,
        );
        if (!append.duplicate) {
          await applyRunEventInTransaction(client, runId, event);
          if (event.type === "command_ack") {
            await this.deps.commands.markCompletedFromEvent(
              client,
              runId,
              event.payload.commandId,
              true,
              event.payload.data !== undefined ? { data: event.payload.data } : {},
            );
          } else if (event.type === "command_error" && event.payload.commandId !== undefined) {
            await this.deps.commands.markCompletedFromEvent(
              client,
              runId,
              event.payload.commandId,
              false,
              {
                code: event.payload.code,
                message: event.payload.message,
                ...(event.payload.details !== undefined
                  ? { details: event.payload.details }
                  : {}),
              },
            );
          }
        }
        return append;
      });

      sendFrame(
        record.socket,
        {
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_event_ack",
          sequence: event.sequence,
        } satisfies ControlToRunnerFrame,
        this.deps.config.maxOperatorBufferBytes,
      );
      if (!result.duplicate) {
        if (event.type === "run_finalized") {
          this.cancelOfflineTimer(runId);
        }
        this.deps.registry.broadcast(runId, event);
      }
    } catch (error) {
      if (error instanceof EventTooLargeError) {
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
    if (!record.registered || !record.runId) return;
    const wasActive = this.deps.registry.unregisterRunner(record);
    if (!wasActive) return;
    const runId = record.runId;
    try {
      const updated = await this.deps.runs.markRunnerDisconnected(runId, record.connectionId);
      if (
        updated &&
        updated.endedAt === null &&
        updated.status === "disconnected" &&
        !this.closed
      ) {
        this.scheduleOfflineTimeout(runId);
      }
    } catch {
      // Disconnect bookkeeping failures must not crash the control plane.
    }
  }

  private scheduleOfflineTimeout(runId: string): void {
    if (this.closed) return;
    this.cancelOfflineTimer(runId);
    const timer = setTimeout(() => {
      this.offlineTimers.delete(runId);
      void this.handleOfflineTimeout(runId);
    }, this.deps.config.runnerOfflineTimeoutMs);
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

  private async handleOfflineTimeout(runId: string): Promise<void> {
    if (this.closed) return;
    if (this.deps.registry.getRunner(runId)) return;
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
        this.deps.registry.broadcast(runId, finalized.event);
      }
    } catch {
      // Offline finalization is best-effort; next restart/query still sees disconnected state.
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
