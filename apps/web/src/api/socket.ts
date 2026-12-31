import {
  PROTOCOL_VERSION,
  isTerminalRunStatus,
  validateBridgeEvent,
  type BridgeEvent,
  type BrowserCommand,
} from "@agent-actions-console/protocol";
import type { ConnectionStatus } from "../state/run";
import { EventSequencer } from "../state/sequence";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type BrowserCommandInput = DistributiveOmit<
  BrowserCommand,
  "protocolVersion" | "commandId"
>;

export interface ConsoleSocketOptions {
  url?: string;
  runId?: string;
  initialCursor?: number;
  onEvent: (event: BridgeEvent) => void;
  onConnectionChange: (status: ConnectionStatus) => void;
  onUnauthorized?: () => void;
  isTerminal?: () => boolean;
  probeSession?: () => Promise<boolean>;
  authProbeThreshold?: number;
  random?: () => number;
  createCommandId?: () => string;
  heartbeatIntervalMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

async function defaultProbeSession(): Promise<boolean> {
  if (typeof fetch !== "function") return true;
  try {
    const response = await fetch("/api/session", { credentials: "same-origin" });
    if (response.status === 401) return false;
    if (!response.ok) return true;
    const body = (await response.json()) as { authenticated?: unknown };
    return body.authenticated !== false;
  } catch {
    // Transient network outage should back off rather than force logout.
    return true;
  }
}

function defaultCommandId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `cmd-${crypto.randomUUID()}`;
  }
  return `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function defaultSocketUrl(runId: string | undefined): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const base = `${protocol}//${window.location.host}/ws`;
  return runId !== undefined ? `${base}?runId=${encodeURIComponent(runId)}` : base;
}

export class ConsoleSocket {
  private readonly options: ConsoleSocketOptions;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly authProbeThreshold: number;
  private ws: WebSocket | null = null;
  private closedByUser = false;
  private halted = false;
  private terminal = false;
  private openedCurrentConnection = false;
  private consecutiveFailedOpens = 0;
  private probingAuth = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pendingPingId: string | null = null;
  private cursor: number;
  private runId: string | undefined;
  private readonly sequencer: EventSequencer;

  constructor(options: ConsoleSocketOptions) {
    this.options = options;
    this.cursor = options.initialCursor ?? 0;
    this.runId = options.runId;
    this.sequencer = new EventSequencer(this.cursor);
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 300;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30_000;
    this.authProbeThreshold = Math.max(1, options.authProbeThreshold ?? 2);
  }

  connect(): void {
    this.closedByUser = false;
    this.halted = false;
    this.consecutiveFailedOpens = 0;
    this.open();
  }

  markTerminal(): void {
    this.terminal = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  close(): void {
    this.closedByUser = true;
    this.halted = true;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try {
        ws.close(1000, "client closed");
      } catch {
        // Ignore close errors.
      }
    }
    this.options.onConnectionChange("disconnected");
  }

  getCursor(): number {
    return this.cursor;
  }

  sendCommand(input: BrowserCommandInput): string | null {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return null;
    const commandId = this.createCommandId();
    const command = {
      ...input,
      protocolVersion: PROTOCOL_VERSION,
      commandId,
    } as BrowserCommand;
    try {
      ws.send(JSON.stringify(command));
      return commandId;
    } catch {
      return null;
    }
  }

  private createCommandId(): string {
    return (this.options.createCommandId ?? defaultCommandId)();
  }

  private open(): void {
    if (this.closedByUser || this.halted) return;
    this.options.onConnectionChange("connecting");
    const url = this.options.url ?? defaultSocketUrl(this.options.runId);
    this.openedCurrentConnection = false;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.options.onConnectionChange("disconnected");
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.openedCurrentConnection = true;
      this.consecutiveFailedOpens = 0;
      this.reconnectAttempt = 0;
      this.options.onConnectionChange("connected");
      this.startHeartbeat();
      this.sendResume();
    };

    ws.onmessage = (messageEvent: MessageEvent) => {
      if (this.ws !== ws) return;
      if (typeof messageEvent.data !== "string") return;
      this.handleRawMessage(messageEvent.data);
    };

    ws.onclose = (closeEvent: CloseEvent) => {
      if (this.ws !== ws) return;
      const opened = this.openedCurrentConnection;
      this.openedCurrentConnection = false;
      this.ws = null;
      this.stopHeartbeat();
      this.options.onConnectionChange("disconnected");
      if (this.closedByUser || this.halted) return;
      const code = typeof closeEvent?.code === "number" ? closeEvent.code : 1006;
      if (code === 4401) {
        this.halted = true;
        this.clearTimers();
        this.options.onUnauthorized?.();
        return;
      }
      if (code === 1008 || code === 4403) {
        this.halted = true;
        this.clearTimers();
        return;
      }
      if (this.isRunTerminal()) {
        this.halted = true;
        this.clearTimers();
        return;
      }
      if (!opened) {
        this.consecutiveFailedOpens += 1;
        if (this.shouldProbeAuth()) {
          void this.probeAuthAndMaybeReconnect();
          return;
        }
      }
      this.scheduleReconnect();
    };

    ws.onerror = () => {
      // The browser follows with a close event; reconnect handling lives there.
    };
  }

  private isRunTerminal(): boolean {
    return this.terminal || this.options.isTerminal?.() === true;
  }

  private shouldProbeAuth(): boolean {
    if (this.probingAuth) return false;
    const hasProbe = this.options.probeSession !== undefined || this.options.runId !== undefined;
    return hasProbe && this.consecutiveFailedOpens >= this.authProbeThreshold;
  }

  private async probeAuthAndMaybeReconnect(): Promise<void> {
    if (this.probingAuth || this.closedByUser || this.halted) return;
    this.probingAuth = true;
    const probe = this.options.probeSession ?? defaultProbeSession;
    try {
      const authenticated = await probe();
      if (this.closedByUser || this.halted) return;
      if (!authenticated) {
        this.halted = true;
        this.clearTimers();
        this.options.onUnauthorized?.();
        return;
      }
    } finally {
      this.probingAuth = false;
    }
    this.scheduleReconnect();
  }

  private sendResume(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const commandId = this.createCommandId();
    const command: BrowserCommand = {
      protocolVersion: PROTOCOL_VERSION,
      commandId,
      type: "resume",
      afterSequence: this.cursor,
      ...(this.runId !== undefined ? { runId: this.runId } : {}),
    };
    try {
      ws.send(JSON.stringify(command));
    } catch {
      // Close handling will reconnect.
    }
  }

  private handleRawMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const validated = validateBridgeEvent(parsed);
    if (!validated.ok) return;
    const event = validated.event;

    if (event.sequence === 0) {
      if (event.type === "replay_gap") {
        const baseline =
          event.payload.oldestSequence !== null
            ? Math.max(0, event.payload.oldestSequence - 1)
            : event.payload.latestSequence;
        this.sequencer.reset(baseline);
        this.cursor = baseline;
        this.runId = event.runId;
        this.options.onEvent(event);
        return;
      }
      if (event.type === "connection_state" || event.type === "command_ack" || event.type === "command_error") {
        if (
          this.pendingPingId !== null &&
          event.type === "command_ack" &&
          event.payload.commandId === this.pendingPingId
        ) {
          this.pendingPingId = null;
        }
        this.options.onEvent(event);
      }
      return;
    }

    const delivered = this.sequencer.push(event);
    for (const deliveredEvent of delivered) {
      this.cursor = Math.max(this.cursor, deliveredEvent.sequence);
      this.runId = deliveredEvent.runId;
      if (
        deliveredEvent.type === "run_finalized" &&
        isTerminalRunStatus(deliveredEvent.payload.status)
      ) {
        this.markTerminal();
      }
      if (
        this.pendingPingId !== null &&
        deliveredEvent.type === "command_ack" &&
        deliveredEvent.payload.commandId === this.pendingPingId
      ) {
        this.pendingPingId = null;
      }
      this.options.onEvent(deliveredEvent);
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (this.pendingPingId !== null) {
        try {
          ws.close(4000, "ping timeout");
        } catch {
          // Ignore.
        }
        return;
      }
      const commandId = this.createCommandId();
      this.pendingPingId = commandId;
      try {
        ws.send(
          JSON.stringify({
            protocolVersion: PROTOCOL_VERSION,
            commandId,
            type: "ping",
          } satisfies BrowserCommand),
        );
      } catch {
        this.pendingPingId = null;
      }
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (
      this.closedByUser ||
      this.halted ||
      this.isRunTerminal() ||
      this.reconnectTimer !== null
    ) {
      return;
    }
    const expDelay = Math.min(
      this.reconnectBaseDelayMs * 2 ** this.reconnectAttempt,
      this.reconnectMaxDelayMs,
    );
    const rand = Math.min(1, Math.max(0, (this.options.random ?? Math.random)()));
    const delay = Math.min(
      this.reconnectMaxDelayMs,
      Math.round(expDelay * (0.5 + 0.5 * rand)),
    );
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 20);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.open();
    }, delay);
  }

  private clearTimers(): void {
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.pendingPingId = null;
  }
}
