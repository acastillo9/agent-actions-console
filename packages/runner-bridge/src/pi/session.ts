import { mkdirSync } from "node:fs";
import type { QueueSnapshot } from "@agent-actions-console/protocol";
import { buildPiArgs, type BridgeConfig } from "../config.js";
import {
  PiRpcClient,
  type PiDiagnostic,
  type PiTypedResponse,
} from "./client.js";
import type { PiExitInfo, PiShutdownOptions } from "./process.js";
import type {
  PiClearQueueData,
  PiExtensionUiRequest,
  PiExtensionUiResponse,
  PiGetEntriesData,
  PiGetMessagesData,
  PiGetStateData,
  PiPromptData,
  PiSessionEvent,
} from "./types.js";

export type PiSessionLifecycle =
  | "idle"
  | "starting"
  | "ready"
  | "stopping"
  | "stopped"
  | "failed";

export class PiSessionStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PiSessionStateError";
  }
}

export interface PiSessionOptions {
  config: BridgeConfig;
  env?: NodeJS.ProcessEnv;
}

export interface PiSessionExit {
  info: PiExitInfo;
  expected: boolean;
}

export class PiSession {
  readonly client: PiRpcClient;
  private readonly config: BridgeConfig;
  private lifecycle: PiSessionLifecycle = "idle";
  private streaming = false;
  private queue: QueueSnapshot = { steering: [], followUp: [] };
  private state: PiGetStateData = {};
  private shuttingDown = false;
  private shutdownPromise: Promise<PiExitInfo> | null = null;
  private resumeSessionFile: string | null = null;

  private readonly eventListeners = new Set<(event: PiSessionEvent) => void>();
  private readonly uiRequestListeners = new Set<(request: PiExtensionUiRequest) => void>();
  private readonly diagnosticListeners = new Set<(diagnostic: PiDiagnostic) => void>();
  private readonly exitListeners = new Set<(exit: PiSessionExit) => void>();

  constructor(options: PiSessionOptions) {
    this.config = options.config;
    this.client = new PiRpcClient({
      executable: this.config.piBin,
      sandbox: this.config.sandbox,
      args: () =>
        buildPiArgs(
          this.config,
          this.resumeSessionFile !== null ? { sessionFile: this.resumeSessionFile } : {},
        ),
      cwd: this.config.cwd,
      ...(options.env !== undefined ? { env: options.env } : {}),
      requestTimeoutMs: this.config.requestTimeoutMs,
    });

    this.client.onEvent((event) => {
      this.applyEvent(event);
      for (const listener of [...this.eventListeners]) {
        try {
          listener(event);
        } catch {
          // Listener errors must not interfere with Pi protocol processing.
        }
      }
    });
    this.client.onExtensionUiRequest((request) => {
      for (const listener of [...this.uiRequestListeners]) {
        try {
          listener(request);
        } catch {
          // Ignore listener failures.
        }
      }
    });
    this.client.onDiagnostic((diagnostic) => {
      for (const listener of [...this.diagnosticListeners]) {
        try {
          listener(diagnostic);
        } catch {
          // Ignore listener failures.
        }
      }
    });
    this.client.onExit((info) => {
      const expected =
        this.lifecycle === "stopping" ||
        this.lifecycle === "stopped" ||
        (this.shuttingDown && this.lifecycle !== "failed");
      if (!expected && this.lifecycle !== "failed") {
        this.lifecycle = "failed";
      }
      this.streaming = false;
      for (const listener of [...this.exitListeners]) {
        try {
          listener({ info, expected });
        } catch {
          // Ignore listener failures.
        }
      }
    });
  }

  getLifecycle(): PiSessionLifecycle {
    return this.lifecycle;
  }

  isStreaming(): boolean {
    return this.streaming;
  }

  getQueue(): QueueSnapshot {
    return { steering: [...this.queue.steering], followUp: [...this.queue.followUp] };
  }

  getPid(): number | undefined {
    return this.client.hasExited ? undefined : this.client.pid;
  }

  getPendingRequestCount(): number {
    return this.client.getPendingRequestCount();
  }

  setResumeSessionFile(path: string | null): void {
    if (this.lifecycle !== "idle") {
      throw new PiSessionStateError("Resume session file must be set before Pi starts");
    }
    this.resumeSessionFile = path;
  }

  onEvent(listener: (event: PiSessionEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onUiRequest(listener: (request: PiExtensionUiRequest) => void): () => void {
    this.uiRequestListeners.add(listener);
    return () => this.uiRequestListeners.delete(listener);
  }

  onDiagnostic(listener: (diagnostic: PiDiagnostic) => void): () => void {
    this.diagnosticListeners.add(listener);
    return () => this.diagnosticListeners.delete(listener);
  }

  onExit(listener: (exit: PiSessionExit) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  async start(): Promise<PiGetStateData> {
    if (this.shuttingDown || this.lifecycle === "stopping" || this.lifecycle === "stopped") {
      throw new PiSessionStateError("Pi session is shutting down");
    }
    if (this.lifecycle !== "idle") {
      throw new PiSessionStateError(`Pi session cannot start from state ${this.lifecycle}`);
    }

    this.lifecycle = "starting";
    try {
      mkdirSync(this.config.sessionDir, { recursive: true });
      this.client.start();
      const response = await this.client.getState(this.config.startupTimeoutMs);
      if (!response.data) {
        throw new PiSessionStateError("Pi get_state returned no data");
      }
      this.state = response.data;
      this.streaming = response.data.isStreaming === true;
      this.lifecycle = "ready";
      return response.data;
    } catch (error) {
      const wasShuttingDown = this.shuttingDown;
      this.shuttingDown = true;
      this.lifecycle = wasShuttingDown ? "stopped" : "failed";
      if (!wasShuttingDown) {
        await this.client
          .shutdown({
            graceMs: 0,
            termMs: this.config.shutdownTermMs,
            killMs: this.config.shutdownKillMs,
          })
          .catch(() => undefined);
        this.lifecycle = "failed";
      }
      throw error;
    }
  }

  async prompt(
    message: string,
    streamingMode?: "steer" | "follow_up",
  ): Promise<PiTypedResponse<PiPromptData>> {
    this.ensureReady();
    return this.client.prompt(message, streamingMode);
  }

  async steer(message: string): Promise<PiTypedResponse<PiPromptData>> {
    this.ensureReady();
    return this.client.steer(message);
  }

  async followUp(message: string): Promise<PiTypedResponse<PiPromptData>> {
    this.ensureReady();
    return this.client.followUp(message);
  }

  async abort(): Promise<PiTypedResponse<unknown>> {
    this.ensureReady();
    return this.client.abort();
  }

  async clearQueue(): Promise<PiClearQueueData | undefined> {
    this.ensureReady();
    const response = await this.client.clearQueue();
    this.queue = { steering: [], followUp: [] };
    return response.data;
  }

  async getState(): Promise<PiGetStateData> {
    this.ensureReady();
    const response = await this.client.getState();
    if (response.data) {
      this.state = response.data;
      if (typeof response.data.isStreaming === "boolean") {
        this.streaming = response.data.isStreaming;
      }
    }
    return this.state;
  }

  async getMessages(): Promise<PiGetMessagesData> {
    this.ensureReady();
    const response = await this.client.getMessages();
    return response.data ?? { messages: [] };
  }

  async getEntries(since?: string): Promise<PiGetEntriesData> {
    this.ensureReady();
    const response = await this.client.getEntries(since);
    return response.data ?? { entries: [] };
  }

  async sendDialogResponse(response: PiExtensionUiResponse): Promise<void> {
    this.ensureReady();
    await this.client.sendExtensionUiResponse(response);
  }

  shutdown(options: Partial<PiShutdownOptions> = {}): Promise<PiExitInfo> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;

    this.shutdownPromise = (async () => {
      if (this.lifecycle === "idle") {
        this.lifecycle = "stopped";
        return { code: null, signal: null };
      }
      if (this.lifecycle !== "stopped" && this.lifecycle !== "failed") {
        this.lifecycle = "stopping";
      }
      const exit = await this.client.shutdown({
        graceMs: options.graceMs ?? this.config.shutdownGraceMs,
        termMs: options.termMs ?? this.config.shutdownTermMs,
        killMs: options.killMs ?? this.config.shutdownKillMs,
      });
      this.lifecycle = "stopped";
      this.streaming = false;
      return exit;
    })();

    return this.shutdownPromise;
  }

  private ensureReady(): void {
    if (this.shuttingDown || this.lifecycle === "stopping" || this.lifecycle === "stopped") {
      throw new PiSessionStateError("Pi session is shutting down");
    }
    if (this.lifecycle !== "ready") {
      throw new PiSessionStateError(`Pi session is not ready (state: ${this.lifecycle})`);
    }
  }

  private applyEvent(event: PiSessionEvent): void {
    switch (event.type) {
      case "agent_start":
        this.streaming = true;
        break;
      case "agent_settled":
        this.streaming = false;
        break;
      case "queue_update": {
        const steering = Array.isArray(event.steering)
          ? event.steering.filter((item): item is string => typeof item === "string")
          : [];
        const followUp = Array.isArray(event.followUp)
          ? event.followUp.filter((item): item is string => typeof item === "string")
          : [];
        this.queue = { steering, followUp };
        break;
      }
      default:
        break;
    }
  }
}
