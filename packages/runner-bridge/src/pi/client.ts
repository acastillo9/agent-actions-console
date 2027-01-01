import { EVENT_LIMITS } from "@agent-actions-console/protocol";
import { PiProcess, type PiExitInfo, type PiProcessOptions, type PiShutdownOptions } from "./process.js";
import type {
  PiClearQueueData,
  PiCommandRecord,
  PiExtensionUiRequest,
  PiExtensionUiResponse,
  PiGetEntriesData,
  PiGetMessagesData,
  PiGetStateData,
  PiPromptData,
  PiResponseRecord,
  PiSessionEvent,
} from "./types.js";

export interface PiDiagnostic {
  level: "debug" | "info" | "warn" | "error";
  source: "stderr" | "protocol" | "process";
  message: string;
}

export class PiCommandError extends Error {
  readonly command: string;
  constructor(command: string, message: string) {
    super(message);
    this.name = "PiCommandError";
    this.command = command;
  }
}

export class PiRequestTimeoutError extends Error {
  readonly command: string;
  readonly timeoutMs: number;
  constructor(command: string, timeoutMs: number) {
    super(`Pi command "${command}" timed out after ${timeoutMs}ms`);
    this.name = "PiRequestTimeoutError";
    this.command = command;
    this.timeoutMs = timeoutMs;
  }
}

export class PiProcessExitError extends Error {
  readonly exit: PiExitInfo;
  constructor(exit: PiExitInfo) {
    const detail =
      exit.error ??
      `code ${exit.code ?? "null"}, signal ${exit.signal ?? "null"}`;
    super(`Pi process exited before responding (${detail})`);
    this.name = "PiProcessExitError";
    this.exit = exit;
  }
}

export class PiClientUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PiClientUnavailableError";
  }
}

export interface PiTypedResponse<TData> extends PiResponseRecord {
  data?: TData;
}

export interface PiRpcClientOptions extends PiProcessOptions {
  requestTimeoutMs?: number;
}

interface PendingRequest {
  commandType: string;
  resolve: (response: PiResponseRecord) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export class PiRpcClient {
  readonly process: PiProcess;
  private readonly requestTimeoutMs: number;
  private nextId = 0;
  private started = false;
  private shuttingDown = false;
  private readonly pending = new Map<string, PendingRequest>();

  private readonly eventListeners = new Set<(event: PiSessionEvent) => void>();
  private readonly uiRequestListeners = new Set<(request: PiExtensionUiRequest) => void>();
  private readonly diagnosticListeners = new Set<(diagnostic: PiDiagnostic) => void>();
  private readonly exitListeners = new Set<(info: PiExitInfo) => void>();

  constructor(options: PiRpcClientOptions) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    this.process = new PiProcess({
      executable: options.executable,
      sandbox: options.sandbox,
      args: options.args,
      cwd: options.cwd,
      ...(options.env !== undefined ? { env: options.env } : {}),
      maxRecordBytes: options.maxRecordBytes ?? EVENT_LIMITS.maxRecordBytes,
    });

    options.sandbox?.onDenied((code, detail) => {
      const message = `Sandbox egress denied (${code})${detail ? `: ${detail}` : ""}`;
      this.emitDiagnostic({ level: "warn", source: "process", message });
    });

    this.process.onRecord((record) => this.handleRecord(record));
    this.process.onParseError((error) => {
      this.emitDiagnostic({
        level: "warn",
        source: "protocol",
        message: `Pi protocol parse error (${error.kind}): ${error.message}`,
      });
    });
    this.process.onStderr((line) => {
      this.emitDiagnostic({ level: "info", source: "stderr", message: line });
    });
    this.process.onError((error) => {
      this.emitDiagnostic({ level: "error", source: "process", message: error.message });
    });
    this.process.onExit((info) => this.handleExit(info));
  }

  get pid(): number | undefined {
    return this.process.pid;
  }

  getPendingRequestCount(): number {
    return this.pending.size;
  }

  get hasExited(): boolean {
    return this.process.hasExited;
  }

  getExitInfo(): PiExitInfo | null {
    return this.process.getExitInfo();
  }

  start(): void {
    if (this.started) throw new Error("PiRpcClient has already been started");
    this.started = true;
    this.process.start();
  }

  onEvent(listener: (event: PiSessionEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onExtensionUiRequest(listener: (request: PiExtensionUiRequest) => void): () => void {
    this.uiRequestListeners.add(listener);
    return () => this.uiRequestListeners.delete(listener);
  }

  onDiagnostic(listener: (diagnostic: PiDiagnostic) => void): () => void {
    this.diagnosticListeners.add(listener);
    return () => this.diagnosticListeners.delete(listener);
  }

  onExit(listener: (info: PiExitInfo) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  async request<TData = unknown>(
    command: PiCommandRecord,
    options: { timeoutMs?: number } = {},
  ): Promise<PiTypedResponse<TData>> {
    if (this.shuttingDown) {
      throw new PiClientUnavailableError("Pi session is shutting down");
    }
    const exitInfo = this.process.getExitInfo();
    if (exitInfo) throw new PiProcessExitError(exitInfo);
    if (!this.started) throw new PiClientUnavailableError("Pi client has not been started");

    const id = `rpc-${++this.nextId}`;
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;

    return new Promise<PiTypedResponse<TData>>((resolve, reject) => {
      const pending: PendingRequest = {
        commandType: command.type,
        resolve: (response) => resolve(response as PiTypedResponse<TData>),
        reject,
      };
      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (this.pending.get(id) !== pending) return;
          this.pending.delete(id);
          reject(new PiRequestTimeoutError(command.type, timeoutMs));
        }, timeoutMs);
      }
      this.pending.set(id, pending);

      this.process.writeRecord({ ...command, id }).catch((error: unknown) => {
        if (this.pending.get(id) !== pending) return;
        this.pending.delete(id);
        if (pending.timer) clearTimeout(pending.timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  getState(timeoutMs?: number): Promise<PiTypedResponse<PiGetStateData>> {
    return this.request<PiGetStateData>(
      { type: "get_state" },
      timeoutMs !== undefined ? { timeoutMs } : undefined,
    );
  }

  getMessages(): Promise<PiTypedResponse<PiGetMessagesData>> {
    return this.request<PiGetMessagesData>({ type: "get_messages" });
  }

  getEntries(since?: string): Promise<PiTypedResponse<PiGetEntriesData>> {
    return this.request<PiGetEntriesData>({
      type: "get_entries",
      ...(since !== undefined ? { since } : {}),
    });
  }

  prompt(
    message: string,
    streamingMode?: "steer" | "follow_up",
  ): Promise<PiTypedResponse<PiPromptData>> {
    const command: PiCommandRecord = { type: "prompt", message };
    if (streamingMode === "steer") command.streamingBehavior = "steer";
    else if (streamingMode === "follow_up") command.streamingBehavior = "followUp";
    return this.request<PiPromptData>(command);
  }

  steer(message: string): Promise<PiTypedResponse<PiPromptData>> {
    return this.request<PiPromptData>({ type: "steer", message });
  }

  followUp(message: string): Promise<PiTypedResponse<PiPromptData>> {
    return this.request<PiPromptData>({ type: "follow_up", message });
  }

  abort(): Promise<PiTypedResponse<unknown>> {
    return this.request<unknown>({ type: "abort" });
  }

  clearQueue(): Promise<PiTypedResponse<PiClearQueueData>> {
    return this.request<PiClearQueueData>({ type: "clear_queue" });
  }

  async sendExtensionUiResponse(response: PiExtensionUiResponse): Promise<void> {
    if (this.shuttingDown) {
      throw new PiClientUnavailableError("Pi session is shutting down");
    }
    const exitInfo = this.process.getExitInfo();
    if (exitInfo) throw new PiProcessExitError(exitInfo);
    await this.process.writeRecord(response);
  }

  shutdown(options: PiShutdownOptions = {}): Promise<PiExitInfo> {
    this.shuttingDown = true;
    return this.process.shutdown(options);
  }

  private handleRecord(record: Record<string, unknown>): void {
    if (record.type === "response") {
      this.handleResponse(record as unknown as PiResponseRecord);
      return;
    }
    if (record.type === "extension_ui_request") {
      if (typeof record.id !== "string" || typeof record.method !== "string") {
        this.emitDiagnostic({
          level: "warn",
          source: "protocol",
          message: "Malformed extension_ui_request from Pi (missing id or method)",
        });
        return;
      }
      const request = record as unknown as PiExtensionUiRequest;
      for (const listener of [...this.uiRequestListeners]) {
        try {
          listener(request);
        } catch {
          // Listener errors must not break stdout draining.
        }
      }
      return;
    }
    if (typeof record.type !== "string") {
      this.emitDiagnostic({
        level: "warn",
        source: "protocol",
        message: "Malformed Pi record without a string type",
      });
      return;
    }
    const event = record as unknown as PiSessionEvent;
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event);
      } catch (error) {
        this.emitDiagnostic({
          level: "error",
          source: "protocol",
          message: `Pi event listener failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  }

  private handleResponse(record: PiResponseRecord): void {
    const command = typeof record.command === "string" ? record.command : "unknown";
    const errorMessage = typeof record.error === "string" ? record.error : "Pi command failed";
    const id = typeof record.id === "string" ? record.id : undefined;

    if (id === undefined) {
      this.emitDiagnostic({
        level: "warn",
        source: "protocol",
        message: `Uncorrelated Pi response (${command}: ${errorMessage})`,
      });
      return;
    }

    const pending = this.pending.get(id);
    if (!pending) {
      this.emitDiagnostic({
        level: "warn",
        source: "protocol",
        message: `Ignoring unexpected or duplicate Pi response id ${id}`,
      });
      return;
    }

    this.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);

    if (record.success === true) {
      pending.resolve(record);
    } else {
      pending.reject(new PiCommandError(pending.commandType, errorMessage));
    }
  }

  private handleExit(info: PiExitInfo): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new PiProcessExitError(info));
    }
    for (const listener of [...this.exitListeners]) {
      try {
        listener(info);
      } catch {
        // Ignore listener failures.
      }
    }
  }

  private emitDiagnostic(diagnostic: PiDiagnostic): void {
    for (const listener of [...this.diagnosticListeners]) {
      try {
        listener(diagnostic);
      } catch {
        // Ignore listener failures.
      }
    }
  }
}
