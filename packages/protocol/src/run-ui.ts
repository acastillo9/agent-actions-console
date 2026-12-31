import type {
  BridgeEvent,
  DialogMethod,
  ErrorCode,
  ExtensionUiRequestPayload,
  QueueSnapshot,
  ReplayGapPayload,
  RetryPayload,
  CompactionPayload,
  RunStatePayload,
  RunStatus,
} from "./events.js";
import type { RunFinalizedPayload } from "./finalized.js";
import type { WorkflowArtifactSnapshot } from "./artifacts.js";
import type { WorkflowProjectionSnapshot } from "./workflow.js";

export type ConnectionStatus = "connecting" | "connected" | "disconnected";

export interface UiBlock {
  kind: "text" | "thinking";
  text: string;
}

export interface UiMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  thinking: string;
  blocks: Record<number, UiBlock>;
  streaming: boolean;
  createdAt: string;
  stopReason?: string;
  errorMessage?: string;
  truncated?: boolean;
}

export interface UiTool {
  id: string;
  name: string;
  args: unknown;
  state: "running" | "completed" | "error";
  result?: unknown;
  updates: unknown[];
  isError: boolean;
  durationMs?: number;
  startedAt: string;
  endedAt?: string;
  error?: string;
}

export interface UiDialog {
  requestId: string;
  method: DialogMethod;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
  status: "pending" | "answered" | "cancelled" | "expired";
  createdAt: string;
}

export interface UiNotification {
  id: string;
  message: string;
  level: "info" | "warning" | "error";
  timestamp: string;
}

export interface UiDiagnostic {
  level: "debug" | "info" | "warn" | "error";
  source: "stderr" | "protocol" | "process" | "extension";
  message: string;
  timestamp: string;
}

export interface UiCommandError {
  commandId?: string;
  commandType?: string;
  code: ErrorCode;
  message: string;
  details?: unknown;
  timestamp: string;
}

export interface UiCommandAck {
  commandId: string;
  commandType: string;
  duplicate?: boolean;
  data?: unknown;
  timestamp: string;
}

export interface RunUiState {
  runId: string | null;
  lastSequence: number;
  connection: {
    status: ConnectionStatus;
    clients: number | null;
  };
  run: RunStatePayload;
  messages: UiMessage[];
  tools: UiTool[];
  dialogs: UiDialog[];
  notifications: UiNotification[];
  diagnostics: UiDiagnostic[];
  commandErrors: UiCommandError[];
  commandAcks: UiCommandAck[];
  extensionStatus: Record<string, string>;
  extensionWidgets: Record<string, string[]>;
  extensionTitle: string | null;
  extensionEditorText: string | null;
  retry: RetryPayload | null;
  compaction: CompactionPayload | null;
  processExit: {
    code: number | null;
    signal: string | null;
    expected: boolean;
    error?: string;
    timestamp: string;
  } | null;
  lastSettled: { aborted: boolean; timestamp: string } | null;
  runFinalized: (RunFinalizedPayload & { timestamp: string }) | null;
  lastReplayGap: ReplayGapPayload | null;
  lastEventAt: string | null;
  workflowProjection: WorkflowProjectionSnapshot | null;
  workflowArtifacts: Record<string, WorkflowArtifactSnapshot>;
}

export function emptyRunState(cwd = ""): RunStatePayload {
  return {
    status: "not_started",
    agentActive: false,
    sessionId: null,
    sessionFile: null,
    model: null,
    cwd,
    queue: { steering: [], followUp: [] },
    pendingDialogIds: [],
    lastError: null,
  };
}

function initialState(): RunUiState {
  return {
    runId: null,
    lastSequence: 0,
    connection: { status: "connecting", clients: null },
    run: emptyRunState(),
    messages: [],
    tools: [],
    dialogs: [],
    notifications: [],
    diagnostics: [],
    commandErrors: [],
    commandAcks: [],
    extensionStatus: {},
    extensionWidgets: {},
    extensionTitle: null,
    extensionEditorText: null,
    retry: null,
    compaction: null,
    processExit: null,
    lastSettled: null,
    runFinalized: null,
    lastReplayGap: null,
    lastEventAt: null,
    workflowProjection: null,
    workflowArtifacts: {},
  };
}

// JSONB and the live relay can emit the same object in different key orders.
// Only normalize payloads retained as objects, never the event or array order.
function orderedJson<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(orderedJson) as T;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record).sort().map((key) => [key, orderedJson(record[key])]),
  ) as T;
}

function cloneQueue(queue: QueueSnapshot): QueueSnapshot {
  return { steering: [...queue.steering], followUp: [...queue.followUp] };
}

function isDialogMethod(method: string): method is DialogMethod {
  return method === "select" || method === "confirm" || method === "input" || method === "editor";
}

function deriveFromBlocks(blocks: Record<number, UiBlock>): { text: string; thinking: string } {
  const entries = Object.entries(blocks)
    .map(([key, block]) => [Number(key), block] as const)
    .sort((a, b) => a[0] - b[0]);
  let text = "";
  let thinking = "";
  for (const [, block] of entries) {
    if (block.kind === "text") text += block.text;
    else thinking += block.text;
  }
  return { text, thinking };
}

function toolBase(id: string, name: string, args: unknown, timestamp: string): UiTool {
  return {
    id,
    name,
    args,
    state: "running",
    updates: [],
    isError: false,
    startedAt: timestamp,
  };
}

function dialogFromPayload(payload: ExtensionUiRequestPayload, timestamp: string): UiDialog {
  return {
    requestId: payload.requestId,
    method: payload.method as DialogMethod,
    ...(payload.title !== undefined ? { title: payload.title } : {}),
    ...(payload.message !== undefined ? { message: payload.message } : {}),
    ...(payload.options !== undefined ? { options: payload.options } : {}),
    ...(payload.placeholder !== undefined ? { placeholder: payload.placeholder } : {}),
    ...(payload.prefill !== undefined ? { prefill: payload.prefill } : {}),
    ...(payload.timeout !== undefined ? { timeout: payload.timeout } : {}),
    status: "pending",
    createdAt: timestamp,
  };
}

function replayGapBaseline(payload: ReplayGapPayload): number {
  if (payload.oldestSequence !== null) return Math.max(0, payload.oldestSequence - 1);
  return payload.latestSequence;
}

/**
 * Pure, snapshot-based reducer/store. Every logged event is applied at most
 * once by sequence, and queued events are replaced by authoritative content.
 */
function settleStreamingMessages(
  messages: UiMessage[],
  keepStreamingId?: string,
): UiMessage[] {
  let changed = false;
  const result: UiMessage[] = [];
  for (const message of messages) {
    if (!message.streaming || message.id === keepStreamingId) {
      result.push(message);
      continue;
    }
    changed = true;
    const isEmptyPlaceholder =
      message.text.length === 0 &&
      message.thinking.length === 0 &&
      message.errorMessage === undefined;
    if (!isEmptyPlaceholder) {
      result.push({ ...message, streaming: false });
    }
  }
  return changed ? result : messages;
}

export class RunStore {
  private state: RunUiState = initialState();
  private readonly listeners = new Set<() => void>();

  getSnapshot = (): RunUiState => this.state;

  /** Install a validated durable snapshot before starting the live subscription. */
  hydrate(state: RunUiState): void {
    this.state = state;
    this.notify();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  setConnectionStatus(status: ConnectionStatus): void {
    if (this.state.connection.status === status) return;
    this.commit({
      connection: {
        status,
        clients: status === "connected" ? this.state.connection.clients : null,
      },
    });
  }

  clearCommandErrors(): void {
    if (this.state.commandErrors.length === 0) return;
    this.commit({ commandErrors: [] });
  }

  applyEvent(event: BridgeEvent): void {
    if (event.sequence === 0) {
      this.applyControlEvent(event);
      return;
    }

    if (event.runId !== this.state.runId) {
      this.resetForRun(event.runId, 0);
    }
    if (event.sequence <= this.state.lastSequence) return;

    const base = {
      runId: event.runId,
      lastSequence: event.sequence,
      lastEventAt: event.timestamp,
    };

    switch (event.type) {
      case "run_state": {
        const run = orderedJson(event.payload);
        const clearedStreaming =
          !run.agentActive && run.status !== "streaming"
            ? settleStreamingMessages(this.state.messages)
            : this.state.messages;
        this.commit({ ...base, run, messages: clearedStreaming });
        return;
      }
      case "assistant_delta": {
        const { messageId, contentIndex, delta, kind } = event.payload;
        const existing = this.state.messages.find((message) => message.id === messageId);
        if (existing && !existing.streaming) {
          this.commit(base);
          return;
        }
        if (existing === undefined && delta.length === 0) {
          this.commit(base);
          return;
        }
        const previousBlock = existing?.blocks[contentIndex];
        const blocks: Record<number, UiBlock> = {
          ...(existing?.blocks ?? {}),
          [contentIndex]: {
            kind,
            text: (previousBlock?.text ?? "") + delta,
          },
        };
        const derived = deriveFromBlocks(blocks);
        const updated: UiMessage = {
          id: messageId,
          role: "assistant",
          text: derived.text,
          thinking: derived.thinking,
          blocks,
          streaming: true,
          createdAt: existing?.createdAt ?? event.timestamp,
        };
        const baseMessages = existing
          ? this.state.messages
          : settleStreamingMessages(this.state.messages);
        this.commit({
          ...base,
          messages: existing
            ? baseMessages.map((message) =>
                message.id === messageId ? updated : message,
              )
            : [...baseMessages, updated],
        });
        return;
      }
      case "message_block_completed": {
        const { messageId, contentIndex, kind, content } = event.payload;
        const existing = this.state.messages.find((message) => message.id === messageId);
        if (existing && !existing.streaming) {
          this.commit(base);
          return;
        }
        // Ignore empty completed blocks (e.g. empty thinking_end on tool-only turns)
        // when no message exists so they do not leave orphan "streaming..." cards.
        if (existing === undefined && content.length === 0) {
          this.commit(base);
          return;
        }
        const blocks: Record<number, UiBlock> = {
          ...(existing?.blocks ?? {}),
          [contentIndex]: { kind, text: content },
        };
        const derived = deriveFromBlocks(blocks);
        const updated: UiMessage = {
          id: messageId,
          role: "assistant",
          text: derived.text,
          thinking: derived.thinking,
          blocks,
          streaming: true,
          createdAt: existing?.createdAt ?? event.timestamp,
        };
        const baseMessages = existing
          ? this.state.messages
          : settleStreamingMessages(this.state.messages);
        this.commit({
          ...base,
          messages: existing
            ? baseMessages.map((message) =>
                message.id === messageId ? updated : message,
              )
            : [...baseMessages, updated],
        });
        return;
      }
      case "message_completed": {
        const existing = this.state.messages.find(
          (message) => message.id === event.payload.messageId,
        );
        const updated: UiMessage = {
          id: event.payload.messageId,
          role: event.payload.role,
          text: event.payload.text,
          thinking: event.payload.thinking ?? "",
          blocks: {},
          streaming: false,
          createdAt: existing?.createdAt ?? event.timestamp,
          ...(event.payload.stopReason !== undefined
            ? { stopReason: event.payload.stopReason }
            : {}),
          ...(event.payload.errorMessage !== undefined
            ? { errorMessage: event.payload.errorMessage }
            : {}),
          ...(event.payload.truncated === true ? { truncated: true } : {}),
        };
        const settled = settleStreamingMessages(this.state.messages, event.payload.messageId);
        this.commit({
          ...base,
          messages: existing
            ? settled.map((message) =>
                message.id === event.payload.messageId ? updated : message,
              )
            : [...settled, updated],
        });
        return;
      }
      case "tool_start": {
        const payload = orderedJson(event.payload);
        const existing = this.state.tools.find((tool) => tool.id === payload.toolCallId);
        const updated: UiTool = existing
          ? { ...existing, name: payload.toolName, args: payload.args }
          : toolBase(payload.toolCallId, payload.toolName, payload.args, event.timestamp);
        this.commit({
          ...base,
          tools: existing
            ? this.state.tools.map((tool) => (tool.id === payload.toolCallId ? updated : tool))
            : [...this.state.tools, updated],
        });
        return;
      }
      case "tool_update": {
        const payload = event.payload;
        const existing = this.state.tools.find((tool) => tool.id === payload.toolCallId);
        const updates = [orderedJson(payload.partialResult)];
        const updated: UiTool = existing
          ? { ...existing, name: payload.toolName, updates }
          : { ...toolBase(payload.toolCallId, payload.toolName, null, event.timestamp), updates };
        this.commit({
          ...base,
          tools: existing
            ? this.state.tools.map((tool) => (tool.id === payload.toolCallId ? updated : tool))
            : [...this.state.tools, updated],
        });
        return;
      }
      case "tool_end": {
        const payload = orderedJson(event.payload);
        const existing = this.state.tools.find((tool) => tool.id === payload.toolCallId);
        const updated: UiTool = existing
          ? {
              ...existing,
              name: payload.toolName,
              result: payload.result,
              isError: payload.isError,
              state: payload.isError ? "error" : "completed",
              ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
              endedAt: event.timestamp,
              ...(payload.isError ? { error: String(payload.result) } : {}),
            }
          : {
              ...toolBase(payload.toolCallId, payload.toolName, null, event.timestamp),
              result: payload.result,
              isError: payload.isError,
              state: payload.isError ? "error" : "completed",
              ...(payload.durationMs !== undefined ? { durationMs: payload.durationMs } : {}),
              endedAt: event.timestamp,
              ...(payload.isError ? { error: String(payload.result) } : {}),
            };
        this.commit({
          ...base,
          tools: existing
            ? this.state.tools.map((tool) => (tool.id === payload.toolCallId ? updated : tool))
            : [...this.state.tools, updated],
        });
        return;
      }
      case "extension_ui_request": {
        const payload = event.payload;
        if (isDialogMethod(payload.method)) {
          if (this.state.dialogs.some((dialog) => dialog.requestId === payload.requestId)) {
            this.commit(base);
            return;
          }
          const dialog = dialogFromPayload(payload, event.timestamp);
          this.commit({
            ...base,
            dialogs: [...this.state.dialogs, dialog],
            run: {
              ...this.state.run,
              pendingDialogIds: [...this.state.run.pendingDialogIds, payload.requestId],
            },
          });
          return;
        }
        if (payload.method === "notify") {
          const notification: UiNotification = {
            id: payload.requestId,
            message: payload.message ?? "",
            level: payload.notifyType ?? "info",
            timestamp: event.timestamp,
          };
          this.commit({
            ...base,
            notifications: [...this.state.notifications, notification].slice(-50),
          });
          return;
        }
        if (payload.method === "setStatus") {
          const key = payload.statusKey ?? "extension";
          const next = { ...this.state.extensionStatus };
          if (payload.statusText === undefined || payload.statusText.length === 0) {
            delete next[key];
          } else {
            next[key] = payload.statusText;
          }
          this.commit({ ...base, extensionStatus: next });
          return;
        }
        if (payload.method === "setWidget") {
          const key = payload.widgetKey ?? "extension";
          const next = { ...this.state.extensionWidgets };
          if (payload.widgetLines === undefined || payload.widgetLines.length === 0) {
            delete next[key];
          } else {
            next[key] = [...payload.widgetLines];
          }
          this.commit({ ...base, extensionWidgets: next });
          return;
        }
        if (payload.method === "setTitle") {
          this.commit({ ...base, extensionTitle: payload.title ?? null });
          return;
        }
        if (payload.method === "set_editor_text") {
          this.commit({ ...base, extensionEditorText: payload.text ?? null });
          return;
        }
        this.commit(base);
        return;
      }
      case "dialog_resolved": {
        const updated = this.state.dialogs.map((dialog) =>
          dialog.requestId === event.payload.requestId
            ? { ...dialog, status: event.payload.resolution }
            : dialog,
        );
        this.commit({
          ...base,
          dialogs: updated,
          run: {
            ...this.state.run,
            queue: cloneQueue(this.state.run.queue),
            pendingDialogIds: this.state.run.pendingDialogIds.filter(
              (id) => id !== event.payload.requestId,
            ),
          },
        });
        return;
      }
      case "command_ack": {
        const ack: UiCommandAck = {
          commandId: event.payload.commandId,
          commandType: event.payload.commandType,
          ...(event.payload.duplicate === true ? { duplicate: true } : {}),
          ...(event.payload.data !== undefined ? { data: orderedJson(event.payload.data) } : {}),
          timestamp: event.timestamp,
        };
        this.commit({
          ...base,
          commandAcks: [...this.state.commandAcks, ack].slice(-50),
          commandErrors: this.state.commandErrors.filter(
            (error) => error.commandId !== event.payload.commandId,
          ),
        });
        return;
      }
      case "command_error": {
        const error: UiCommandError = {
          ...(event.payload.commandId !== undefined
            ? { commandId: event.payload.commandId }
            : {}),
          ...(event.payload.commandType !== undefined
            ? { commandType: event.payload.commandType }
            : {}),
          code: event.payload.code,
          message: event.payload.message,
          ...(event.payload.details !== undefined ? { details: orderedJson(event.payload.details) } : {}),
          timestamp: event.timestamp,
        };
        this.commit({
          ...base,
          commandErrors: [...this.state.commandErrors, error].slice(-10),
        });
        return;
      }
      case "agent_start": {
        this.commit({
          ...base,
          run: { ...this.state.run, status: "streaming", agentActive: true },
        });
        return;
      }
      case "agent_end": {
        this.commit(base);
        return;
      }
      case "agent_settled": {
        const status: RunStatus =
          this.state.run.status === "stopping" ? "stopping" : "ready";
        const messages = settleStreamingMessages(this.state.messages);
        this.commit({
          ...base,
          messages,
          run: {
            ...this.state.run,
            status,
            agentActive: false,
            queue: { steering: [], followUp: [] },
          },
          lastSettled: { aborted: event.payload.aborted, timestamp: event.timestamp },
        });
        return;
      }
      case "queue_update": {
        this.commit({
          ...base,
          run: { ...this.state.run, queue: cloneQueue(event.payload) },
        });
        return;
      }
      case "retry": {
        this.commit({ ...base, retry: orderedJson(event.payload) });
        return;
      }
      case "compaction": {
        this.commit({ ...base, compaction: orderedJson(event.payload) });
        return;
      }
      case "diagnostic": {
        const diagnostic: UiDiagnostic = {
          level: event.payload.level,
          source: event.payload.source,
          message: event.payload.message,
          timestamp: event.timestamp,
        };
        this.commit({
          ...base,
          diagnostics: [...this.state.diagnostics, diagnostic].slice(-100),
        });
        return;
      }
      case "process_exit": {
        const exit = {
          code: event.payload.code,
          signal: event.payload.signal,
          expected: event.payload.expected,
          ...(event.payload.error !== undefined ? { error: event.payload.error } : {}),
          timestamp: event.timestamp,
        };
        if (!event.payload.expected) {
          this.commit({
            ...base,
            processExit: exit,
            messages: settleStreamingMessages(this.state.messages),
            run: {
              ...this.state.run,
              status: "failed",
              agentActive: false,
              lastError:
                event.payload.error ??
                `Pi process exited (code ${event.payload.code ?? "null"}, signal ${event.payload.signal ?? "null"})`,
            },
          });
        } else {
          this.commit({ ...base, processExit: exit });
        }
        return;
      }
      case "run_finalized": {
        const status: RunStatus =
          event.payload.status === "failed" ? "failed" : "stopped";
        this.commit({
          ...base,
          runFinalized: { ...orderedJson(event.payload), timestamp: event.timestamp },
          messages: settleStreamingMessages(this.state.messages),
          run: {
            ...this.state.run,
            status,
            agentActive: false,
            queue: { steering: [], followUp: [] },
            pendingDialogIds: [],
            ...(event.payload.error !== null ? { lastError: event.payload.error } : {}),
          },
        });
        return;
      }
      case "checkpoint_created":
      case "checkpoint_restored":
      case "workflow_report": {
        this.commit(base);
        return;
      }
      case "workflow_projection": {
        this.commit({ ...base, workflowProjection: orderedJson(event.payload) });
        return;
      }
      case "workflow_artifact": {
        const artifacts = {
          ...this.state.workflowArtifacts,
          [event.payload.path]: orderedJson(event.payload),
        };
        const keys = Object.keys(artifacts);
        if (keys.length > 64) {
          const oldest = keys
            .sort(
              (a, b) =>
                (artifacts[a]?.observedAt ?? "").localeCompare(artifacts[b]?.observedAt ?? ""),
            )
            .slice(0, keys.length - 64);
          for (const key of oldest) delete artifacts[key];
        }
        this.commit({ ...base, workflowArtifacts: artifacts });
        return;
      }
      case "connection_state":
      case "replay_gap":
        this.commit(base);
        return;
    }
  }

  private applyControlEvent(event: BridgeEvent): void {
    if (event.type === "connection_state") {
      if (this.state.connection.clients === event.payload.activeClients) return;
      this.commit({
        connection: { ...this.state.connection, clients: event.payload.activeClients },
      });
      return;
    }
    if (event.type === "replay_gap") {
      const baseline = replayGapBaseline(event.payload);
      this.resetForRun(event.runId, baseline);
      this.commit({
        lastReplayGap: event.payload,
        lastSequence: baseline,
      });
      return;
    }
    if (event.type === "command_ack") {
      const ack: UiCommandAck = {
        commandId: event.payload.commandId,
        commandType: event.payload.commandType,
        ...(event.payload.duplicate === true ? { duplicate: true } : {}),
        ...(event.payload.data !== undefined ? { data: event.payload.data } : {}),
        timestamp: event.timestamp,
      };
      this.commit({
        commandAcks: [...this.state.commandAcks, ack].slice(-50),
        commandErrors: this.state.commandErrors.filter(
          (error) => error.commandId !== event.payload.commandId,
        ),
      });
      return;
    }
    if (event.type === "command_error") {
      const error: UiCommandError = {
        ...(event.payload.commandId !== undefined
          ? { commandId: event.payload.commandId }
          : {}),
        ...(event.payload.commandType !== undefined
          ? { commandType: event.payload.commandType }
          : {}),
        code: event.payload.code,
        message: event.payload.message,
        ...(event.payload.details !== undefined ? { details: event.payload.details } : {}),
        timestamp: event.timestamp,
      };
      this.commit({
        commandErrors: [...this.state.commandErrors, error].slice(-10),
      });
      return;
    }
  }

  private resetForRun(runId: string, baseline: number): void {
    this.state = {
      ...initialState(),
      connection: this.state.connection,
      runId,
      lastSequence: baseline,
      lastReplayGap: this.state.lastReplayGap,
    };
    this.notify();
  }

  private commit(patch: Partial<RunUiState>): void {
    this.state = { ...this.state, ...patch };
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}
