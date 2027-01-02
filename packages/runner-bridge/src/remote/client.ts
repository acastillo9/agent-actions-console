import WebSocket, { type RawData } from "ws";
import {
  PROTOCOL_VERSION,
  RELAY_LIMITS,
  RUN_TIMER_HEADER,
  parseControlToRunnerFrame,
  type AcceptedFinalOutcome,
  type BrowserCommand,
  type CheckpointResumeDescriptor,
  type ControlToRunnerFrame,
  type FactoryVerificationException,
  type PublicationPolicy,
  type RelayErrorCode,
  type RunnerPublicationUpdate,
  type RunnerRegistration,
  type RunTimer,
  type RunTimerSupport,
  type SupervisionPolicy,
} from "@agent-actions-console/protocol";
import type { Outbox } from "./outbox.js";
import type { RemoteRegistrationFields } from "./registration.js";

export interface RemoteClientRegistrationInfo {
  runId: string;
  lastPersistedSequence: number;
  heartbeatIntervalMs: number;
  firstRegistration: boolean;
  resume?: CheckpointResumeDescriptor;
  sessionToken?: string;
  publicationPolicy?: PublicationPolicy;
}

export interface RunnerPolicyUpdate {
  supervisionPolicy: SupervisionPolicy;
  policyVersion: number;
  verificationException: FactoryVerificationException | null;
  publicationPolicy?: PublicationPolicy;
}

export interface RemoteClientFatalError {
  code: RelayErrorCode | "HANDSHAKE_FAILED" | "INVALID_FRAME";
  message: string;
}

export type FinalOutcomeWaitResult =
  | { ok: true; outcome: AcceptedFinalOutcome }
  | { ok: false; reason: string };

interface FinalOutcomeWaiter {
  runId: string;
  sequence: number;
  resolve: (result: FinalOutcomeWaitResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface RemoteClientOptions {
  url: string;
  token?: string;
  authProvider?: (forceRefresh: boolean) => Promise<string>;
  registration: RemoteRegistrationFields;
  outbox: Outbox;
  onRegistered: (info: RemoteClientRegistrationInfo) => Promise<void> | void;
  onCommand: (command: BrowserCommand) => void | Promise<void>;
  onPolicy?: (policy: RunnerPolicyUpdate) => void | Promise<void>;
  onPublication?: (publication: RunnerPublicationUpdate) => void | Promise<void>;
  timerSnapshot?: () => RunTimer | undefined;
  onFatalError?: (error: RemoteClientFatalError) => void;
  onDisconnect?: () => void;
  onError?: (message: string) => void;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  initialHeartbeatIntervalMs?: number;
  maxBufferedBytes?: number;
  maxFrameBytes?: number;
  random?: () => number;
}

function rawDataToString(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

export class RemoteClient {
  private readonly options: RemoteClientOptions;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly maxBufferedBytes: number;
  private readonly maxFrameBytes: number;
  private readonly random: () => number;
  private ws: WebSocket | null = null;
  private running = false;
  private registered = false;
  private runId: string | undefined;
  private everRegistered = false;
  private fatalStop = false;
  private fatalNotified = false;
  private reconnectAttempt = 0;
  private opening = false;
  private sessionToken: string | null = null;
  private authRetry = false;
  private sessionRefresh: {
    promise: Promise<string>;
    resolve: (token: string) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatIntervalMs: number;
  private runTimer?: RunTimerSupport;
  private timerUpdateQueued = false;
  private lastServerSeen = 0;
  private readonly sentAt = new Map<number, number>();
  private messageChain: Promise<void> = Promise.resolve();
  private finalSequence: number | null = null;
  private finalOutcome: AcceptedFinalOutcome | null = null;
  private finalOutcomeFailure: string | null = null;
  private finalOutcomeWaiter: FinalOutcomeWaiter | null = null;

  constructor(options: RemoteClientOptions) {
    this.options = options;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 500;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 15_000;
    this.maxBufferedBytes = options.maxBufferedBytes ?? 8 * 1024 * 1024;
    this.maxFrameBytes = options.maxFrameBytes ?? RELAY_LIMITS.maxFrameBytes;
    this.random = options.random ?? Math.random;
    this.heartbeatIntervalMs = Math.max(20, options.initialHeartbeatIntervalMs ?? 15_000);
  }

  get isRegistered(): boolean {
    return this.registered;
  }

  get checkpointStorageAvailable(): boolean {
    return this.runTimer?.checkpointStorage === true;
  }

  get currentRunId(): string | undefined {
    return this.runId;
  }

  getSessionToken(): string | undefined {
    return this.sessionToken ?? undefined;
  }

  /**
   * Refreshes short-lived runner session credentials after an HTTP 401.
   * Closes the active socket, forces a fresh auth-provider handshake, and
   * resolves with the rotated session token from the next runner_registered
   * frame. Concurrent callers share one bounded refresh.
   */
  refreshSessionToken(timeoutMs = 15_000): Promise<string> {
    if (this.sessionRefresh !== null) return this.sessionRefresh.promise;
    if (!this.running || this.fatalStop) {
      return Promise.reject(new Error("Runner client is not connected"));
    }
    if (this.options.authProvider === undefined && this.options.token === undefined) {
      return Promise.reject(new Error("Runner session refresh is unavailable"));
    }
    let resolveRefresh!: (token: string) => void;
    let rejectRefresh!: (error: Error) => void;
    const promise = new Promise<string>((resolve, reject) => {
      resolveRefresh = resolve;
      rejectRefresh = reject;
    });
    const timer = setTimeout(() => {
      if (this.sessionRefresh?.promise !== promise) return;
      this.sessionRefresh = null;
      rejectRefresh(new Error("Runner session refresh timed out"));
    }, Math.max(1, timeoutMs));
    timer.unref?.();
    this.sessionRefresh = {
      promise,
      resolve: resolveRefresh,
      reject: rejectRefresh,
      timer,
    };
    this.authRetry = true;
    this.sessionToken = null;
    this.registered = false;
    this.stopHeartbeat();
    this.sentAt.clear();
    this.clearReconnectTimer();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    const reconnect = (): void => {
      if (!this.running || this.fatalStop) return;
      this.open();
    };
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      let closed = false;
      let forceClose: ReturnType<typeof setTimeout> | null = null;
      const onClose = (): void => {
        if (closed) return;
        closed = true;
        if (forceClose !== null) clearTimeout(forceClose);
        reconnect();
      };
      // Existing socket listeners ignore events because this.ws is now null.
      ws.once("close", onClose);
      forceClose = setTimeout(() => {
        if (!closed) {
          try {
            ws.terminate();
          } catch {
            // Ignore.
          }
        }
      }, 1_000);
      forceClose.unref?.();
      try {
        ws.close(1000, "runner session refresh");
      } catch {
        try {
          ws.terminate();
        } catch {
          // Ignore.
        }
      }
    } else {
      const startTimer = setTimeout(reconnect, 0);
      startTimer.unref?.();
    }
    return promise;
  }

  private resolveSessionRefresh(token: string): void {
    const pending = this.sessionRefresh;
    if (pending === null) return;
    clearTimeout(pending.timer);
    this.sessionRefresh = null;
    pending.resolve(token);
  }

  private rejectSessionRefresh(message: string): void {
    const pending = this.sessionRefresh;
    if (pending === null) return;
    clearTimeout(pending.timer);
    this.sessionRefresh = null;
    pending.reject(new Error(message));
  }

  /**
   * Waits for the control plane's durable acknowledgment of the final event.
   * Only an acknowledgment carrying a matching accepted outcome succeeds;
   * missing outcomes, malformed/mismatched frames, and timeouts fail closed.
   */
  waitForFinalOutcome(
    runId: string,
    sequence: number,
    timeoutMs: number,
  ): Promise<FinalOutcomeWaitResult> {
    if (this.finalOutcome !== null) {
      if (this.finalOutcome.runId !== runId) {
        return Promise.resolve({ ok: false, reason: "run_mismatch" });
      }
      return Promise.resolve({ ok: true, outcome: this.finalOutcome });
    }
    if (this.finalOutcomeFailure !== null) {
      return Promise.resolve({ ok: false, reason: this.finalOutcomeFailure });
    }
    if (this.runId !== undefined && this.runId !== runId) {
      return Promise.resolve({ ok: false, reason: "run_mismatch" });
    }
    this.finalSequence = sequence;
    if (timeoutMs <= 0) return Promise.resolve({ ok: false, reason: "timeout" });
    return new Promise<FinalOutcomeWaitResult>((resolve) => {
      const timer = setTimeout(() => {
        if (
          this.finalOutcomeWaiter !== null &&
          this.finalOutcomeWaiter.runId === runId &&
          this.finalOutcomeWaiter.sequence === sequence
        ) {
          this.finalOutcomeWaiter = null;
          resolve({ ok: false, reason: "timeout" });
        }
      }, timeoutMs);
      timer.unref?.();
      this.finalOutcomeWaiter = { runId, sequence, resolve, timer };
    });
  }

  private resolveFinalOutcome(result: FinalOutcomeWaitResult): void {
    if (result.ok && this.finalOutcome === null) {
      this.finalOutcome = result.outcome;
    } else if (!result.ok && this.finalOutcome === null) {
      this.finalOutcomeFailure = result.reason;
    }
    const waiter = this.finalOutcomeWaiter;
    if (waiter === null) return;
    clearTimeout(waiter.timer);
    this.finalOutcomeWaiter = null;
    waiter.resolve(result);
  }

  private failFinalOutcomeIfPending(reason: string): void {
    const waiter = this.finalOutcomeWaiter;
    if (waiter === null) return;
    clearTimeout(waiter.timer);
    this.finalOutcomeWaiter = null;
    waiter.resolve({ ok: false, reason });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.fatalStop = false;
    this.fatalNotified = false;
    this.open();
  }

  stop(): void {
    this.running = false;
    this.registered = false;
    this.sessionToken = null;
    this.authRetry = false;
    this.rejectSessionRefresh("Runner client stopped");
    this.failFinalOutcomeIfPending("stopped");
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.sentAt.clear();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on("error", () => undefined);
      try {
        ws.close(1000, "runner stopping");
      } catch {
        // Ignore.
      }
      try {
        ws.terminate();
      } catch {
        // Ignore.
      }
    }
  }

  /** Sends unacknowledged outbox events, retrying pending sends after heartbeat cycles. */
  flushOutbox(): void {
    const ws = this.ws;
    if (!ws || !this.registered || ws.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    const resendAfterMs = Math.max(this.heartbeatIntervalMs * 2, 100);
    for (const event of this.options.outbox.pendingEvents()) {
      const sent = this.sentAt.get(event.sequence);
      if (sent !== undefined && now - sent < resendAfterMs) continue;
      const ok = this.sendFrame({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_event",
        event,
      });
      if (!ok) break;
      this.sentAt.set(event.sequence, now);
    }
  }

  private async resolveBearer(forceRefresh: boolean): Promise<string> {
    if (!forceRefresh && this.sessionToken !== null) return this.sessionToken;
    if (this.options.authProvider !== undefined) {
      return this.options.authProvider(forceRefresh || this.authRetry);
    }
    return this.options.token ?? "";
  }

  private open(): void {
    if (!this.running || this.fatalStop) return;
    if (this.ws || this.opening) return;
    this.opening = true;
    void (async () => {
      let bearer: string;
      try {
        bearer = await this.resolveBearer(false);
      } catch {
        this.options.onError?.("Failed to obtain runner authentication token");
        this.opening = false;
        if (this.running && !this.fatalStop) this.scheduleReconnect();
        return;
      }
      this.opening = false;
      if (!this.running || this.fatalStop || this.ws) return;
      if (bearer.length === 0) {
        this.notifyFatal("HANDSHAKE_FAILED", "Runner authentication token is unavailable");
        return;
      }
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.options.url, {
          headers: {
            Authorization: `Bearer ${bearer}`,
            ...(this.options.timerSnapshot ? { [RUN_TIMER_HEADER]: "1" } : {}),
          },
          maxPayload: this.maxFrameBytes,
          handshakeTimeout: 10_000,
        });
      } catch (error) {
        this.options.onError?.(
          `Failed to open control-plane socket: ${error instanceof Error ? error.message : String(error)}`,
        );
        this.scheduleReconnect();
        return;
      }
      this.ws = ws;
      this.registered = false;
      this.sentAt.clear();

      ws.on("open", () => {
        if (this.ws !== ws) return;
        this.lastServerSeen = Date.now();
        const registration: RunnerRegistration = {
          ...this.options.registration,
          ...(this.runId !== undefined ? { runId: this.runId } : {}),
          lastAckedSequence: this.options.outbox.lastAckedSequence,
        };
        this.sendFrame({
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_register",
          registration,
        });
      });

    ws.on("pong", () => {
      if (this.ws !== ws) return;
      this.lastServerSeen = Date.now();
    });

    ws.on("message", (data: RawData) => {
      if (this.ws !== ws) return;
      this.lastServerSeen = Date.now();
      const raw = rawDataToString(data);
      if (Buffer.byteLength(raw, "utf8") > this.maxFrameBytes) {
        try {
          ws.close(1009, "frame too large");
        } catch {
          // Ignore.
        }
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        this.notifyFatal("INVALID_FRAME", "Control plane sent invalid JSON");
        return;
      }
      const validated = parseControlToRunnerFrame(parsed);
      if (!validated.ok) {
        this.notifyFatal("INVALID_FRAME", validated.message);
        return;
      }
      this.messageChain = this.messageChain
        .then(() => this.handleFrame(ws, validated.frame as ControlToRunnerFrame))
        .catch(() => undefined);
    });

    ws.on("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.registered = false;
      this.stopHeartbeat();
      this.sentAt.clear();
      this.options.onDisconnect?.();
      if (this.running && !this.fatalStop) this.scheduleReconnect();
    });

    ws.on("error", () => {
      // The close event follows; reconnect logic lives there.
    });

    ws.on("unexpected-response", (request, response) => {
      if (this.ws !== ws) return;
      const status = response.statusCode ?? 0;
      response.resume();
      request.destroy();
      this.ws = null;
      this.registered = false;
      this.stopHeartbeat();
      if (
        (status === 408 || status === 429 || (status >= 500 && status <= 599)) &&
        this.running &&
        !this.fatalStop
      ) {
        // A restarting local proxy/control plane can briefly return 502/503/504
        // during the WebSocket upgrade. Retry with bounded backoff instead of
        // terminating the runner and stranding the live Pi process.
        this.scheduleReconnect();
        return;
      }
      if (
        status === 401 &&
        !this.authRetry &&
        (this.options.authProvider !== undefined || this.options.token !== undefined)
      ) {
        this.sessionToken = null;
        this.authRetry = true;
        this.clearReconnectTimer();
        if (this.running && !this.fatalStop && this.retryTimer === null) {
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.open();
          }, 25);
        }
        return;
      }
      this.running = false;
      this.fatalStop = true;
      this.clearReconnectTimer();
      this.notifyFatal(
        "HANDSHAKE_FAILED",
        `Control plane rejected the runner connection with HTTP ${status}`,
      );
    });
    })();
  }

  private async handleFrame(ws: WebSocket, frame: ControlToRunnerFrame): Promise<void> {
    if (this.ws !== ws) return;
    switch (frame.type) {
      case "runner_registered": {
        if (this.runId !== undefined && this.runId !== frame.runId) {
          this.notifyFatal("INVALID_FRAME", "Control plane changed the run id on reconnect");
          return;
        }
        const firstRegistration = !this.everRegistered;
        this.runId = frame.runId;
        this.registered = true;
        this.authRetry = false;
        if (frame.sessionToken !== undefined) {
          this.sessionToken = frame.sessionToken;
          this.resolveSessionRefresh(frame.sessionToken);
        }
        this.reconnectAttempt = 0;
        this.heartbeatIntervalMs = Math.max(20, frame.heartbeatIntervalMs);
        this.runTimer = frame.runTimer;
        this.startHeartbeat();
        this.options.outbox.resync(frame.lastPersistedSequence);
        const acked = this.options.outbox.lastAckedSequence;
        for (const sequence of [...this.sentAt.keys()]) {
          if (sequence <= acked) this.sentAt.delete(sequence);
        }
        await this.options.onRegistered({
          runId: frame.runId,
          lastPersistedSequence: frame.lastPersistedSequence,
          heartbeatIntervalMs: frame.heartbeatIntervalMs,
          firstRegistration,
          ...(frame.resume !== undefined ? { resume: frame.resume } : {}),
          ...(frame.sessionToken !== undefined ? { sessionToken: frame.sessionToken } : {}),
          ...(frame.publicationPolicy !== undefined
            ? { publicationPolicy: frame.publicationPolicy }
            : {}),
        });
        this.everRegistered = true;
        this.flushOutbox();
        this.queueTimerUpdate();
        return;
      }
      case "runner_event_ack": {
        if (frame.acceptedOutcome !== undefined) {
          const accepted = frame.acceptedOutcome;
          const matchesRun =
            this.runId !== undefined &&
            accepted.runId === this.runId &&
            (this.finalOutcomeWaiter === null ||
              accepted.runId === this.finalOutcomeWaiter.runId);
          const matchesSequence =
            this.finalSequence !== null &&
            frame.sequence === this.finalSequence &&
            (this.finalOutcomeWaiter === null ||
              frame.sequence === this.finalOutcomeWaiter.sequence);
          if (!matchesRun || !matchesSequence) {
            this.notifyFatal(
              "INVALID_FRAME",
              "Final acknowledgment does not match the registered run and final sequence",
            );
            return;
          }
          this.options.outbox.acknowledge(frame.sequence);
          for (const sequence of [...this.sentAt.keys()]) {
            if (sequence <= frame.sequence) this.sentAt.delete(sequence);
          }
          this.resolveFinalOutcome({ ok: true, outcome: accepted });
          return;
        }
        this.options.outbox.acknowledge(frame.sequence);
        for (const sequence of [...this.sentAt.keys()]) {
          if (sequence <= frame.sequence) this.sentAt.delete(sequence);
        }
        if (this.finalSequence !== null && frame.sequence === this.finalSequence) {
          this.resolveFinalOutcome({ ok: false, reason: "missing_outcome" });
        }
        return;
      }
      case "runner_heartbeat_ack":
        return;
      case "runner_command": {
        await this.options.onCommand(frame.command);
        return;
      }
      case "runner_policy": {
        await this.options.onPolicy?.({
          supervisionPolicy: frame.policy.supervisionPolicy,
          policyVersion: frame.policy.policyVersion,
          verificationException: frame.policy.verificationException,
          ...(frame.policy.publicationPolicy !== undefined
            ? { publicationPolicy: frame.policy.publicationPolicy }
            : {}),
        });
        return;
      }
      case "runner_publication": {
        await this.options.onPublication?.(frame.publication);
        return;
      }
      case "runner_error": {
        if (frame.fatal) {
          this.notifyFatal(frame.code, frame.message);
        } else {
          this.options.onError?.(`Control plane relay error (${frame.code}): ${frame.message}`);
        }
        return;
      }
    }
  }

  private sendFrame(frame: unknown): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > this.maxBufferedBytes) {
      try {
        ws.terminate();
      } catch {
        // Ignore.
      }
      return false;
    }
    try {
      ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  // Sample after all listeners have applied the state change, once per turn.
  queueTimerUpdate(): void {
    if (!this.runTimer || this.timerUpdateQueued || !this.registered) return;
    this.timerUpdateQueued = true;
    setImmediate(() => {
      this.timerUpdateQueued = false;
      this.sendHeartbeat();
    });
  }

  private sendHeartbeat(): void {
    if (!this.registered) return;
    const timer = this.runTimer ? this.options.timerSnapshot?.() : undefined;
    this.sendFrame({ protocolVersion: PROTOCOL_VERSION, type: "runner_heartbeat", timer });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      if (now - this.lastServerSeen > this.heartbeatIntervalMs * 2.5) {
        try {
          ws.terminate();
        } catch {
          // Ignore.
        }
        return;
      }
      this.sendHeartbeat();
      this.flushOutbox();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.running || this.fatalStop || this.reconnectTimer) return;
    const base = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * 2 ** Math.min(this.reconnectAttempt, 20),
    );
    const jitter = 0.5 + this.random() * 0.5;
    const delay = Math.max(1, Math.min(this.reconnectMaxDelayMs, Math.round(base * jitter)));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private notifyFatal(code: RemoteClientFatalError["code"], message: string): void {
    this.fatalStop = true;
    this.running = false;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.rejectSessionRefresh("Runner connection failed");
    this.failFinalOutcomeIfPending("fatal");
    if (this.fatalNotified) return;
    this.fatalNotified = true;
    this.options.onFatalError?.({ code, message });
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on("error", () => undefined);
      try {
        ws.close(1008, "fatal relay error");
      } catch {
        // Ignore.
      }
      try {
        ws.terminate();
      } catch {
        // Ignore.
      }
    }
  }
}
