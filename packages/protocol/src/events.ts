import type { CommandType, ProtocolVersion } from "./commands.js";
import type { RunFinalizedPayload } from "./finalized.js";
import type { WorkflowArtifactSnapshot } from "./artifacts.js";
import type { WorkflowProjectionSnapshot, WorkflowReportPayload } from "./workflow.js";
import type { CheckpointRestoredPayload, CheckpointSummary } from "./checkpoint.js";
import type { ThinkingLevel } from "./thinking.js";

export type RunStatus =
  | "not_started"
  | "starting"
  | "ready"
  | "streaming"
  | "stopping"
  | "stopped"
  | "failed";

export interface QueueSnapshot {
  steering: string[];
  followUp: string[];
}

export interface RunStatePayload {
  status: RunStatus;
  agentActive: boolean;
  sessionId: string | null;
  sessionFile: string | null;
  model: string | null;
  thinkingLevel?: ThinkingLevel | null;
  cwd: string;
  queue: QueueSnapshot;
  pendingDialogIds: string[];
  lastError: string | null;
  /** Optional cumulative provider-reported cost in USD; absent when unavailable. */
  costUsd?: number | null;
}

export interface ConnectionStatePayload {
  connected: boolean;
  activeClients: number;
  latestSequence: number;
  oldestSequence: number | null;
}

export type DialogMethod = "select" | "confirm" | "input" | "editor";
export type FireAndForgetMethod =
  | "notify"
  | "setStatus"
  | "setWidget"
  | "setTitle"
  | "set_editor_text";
export type ExtensionUiMethod = DialogMethod | FireAndForgetMethod;

export interface ExtensionUiRequestPayload {
  requestId: string;
  method: ExtensionUiMethod;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
  notifyType?: "info" | "warning" | "error";
  statusKey?: string;
  statusText?: string;
  widgetKey?: string;
  widgetLines?: string[];
  widgetPlacement?: "aboveEditor" | "belowEditor";
  text?: string;
}

export interface AssistantDeltaPayload {
  messageId: string;
  contentIndex: number;
  delta: string;
  kind: "text" | "thinking";
}

export interface MessageBlockCompletedPayload {
  messageId: string;
  contentIndex: number;
  kind: "text" | "thinking";
  content: string;
}

export interface MessageCompletedPayload {
  messageId: string;
  role: "user" | "assistant";
  text: string;
  thinking?: string;
  stopReason?: string;
  errorMessage?: string;
  truncated?: boolean;
}

export interface ToolStartPayload {
  toolCallId: string;
  toolName: string;
  args: unknown;
}

export interface ToolUpdatePayload {
  toolCallId: string;
  toolName: string;
  partialResult: unknown;
}

export interface ToolEndPayload {
  toolCallId: string;
  toolName: string;
  result: unknown;
  isError: boolean;
  durationMs?: number;
}

export interface DialogResolvedPayload {
  requestId: string;
  resolution: "answered" | "cancelled" | "expired";
}

export interface CommandAckPayload {
  commandId: string;
  commandType: CommandType;
  duplicate?: boolean;
  data?: unknown;
}

export type ErrorCode =
  | "INVALID_JSON"
  | "OVERSIZED_MESSAGE"
  | "VALIDATION_ERROR"
  | "UNSUPPORTED_PROTOCOL_VERSION"
  | "UNKNOWN_COMMAND"
  | "DUPLICATE_COMMAND_ID"
  | "RUN_NOT_STARTED"
  | "RUN_ALREADY_STARTED"
  | "RUN_NOT_STARTABLE"
  | "RUN_STOPPING"
  | "STREAMING_MODE_REQUIRED"
  | "PI_COMMAND_FAILED"
  | "PI_UNAVAILABLE"
  | "PI_TIMEOUT"
  | "DIALOG_NOT_FOUND"
  | "DIALOG_ALREADY_RESOLVED"
  | "INVALID_DIALOG_RESPONSE"
  | "INVALID_CURSOR"
  | "RUNNER_DISCONNECTED"
  | "RUN_NOT_FOUND"
  | "RUN_ALREADY_FINISHED"
  | "FORBIDDEN"
  | "RATE_LIMITED"
  | "CHECKPOINT_UNSAFE_BOUNDARY"
  | "CHECKPOINT_FAILED"
  | "RESUME_FAILED"
  | "PUBLICATION_UNAVAILABLE"
  | "INTERNAL_ERROR";

export interface CommandErrorPayload {
  commandId?: string;
  commandType?: string;
  code: ErrorCode;
  message: string;
  details?: unknown;
}

export interface DiagnosticPayload {
  level: "debug" | "info" | "warn" | "error";
  source: "stderr" | "protocol" | "process" | "extension";
  message: string;
}

export interface ProcessExitPayload {
  code: number | null;
  signal: string | null;
  expected: boolean;
  error?: string;
}

export interface RetryPayload {
  phase: "start" | "end";
  attempt?: number;
  maxAttempts?: number;
  delayMs?: number;
  errorMessage?: string;
  success?: boolean;
  finalError?: string;
}

export interface CompactionPayload {
  phase: "start" | "end";
  reason?: string;
  aborted?: boolean;
  errorMessage?: string;
  willRetry?: boolean;
}

export interface ReplayGapPayload {
  reason: "cursor_before_oldest" | "run_changed" | "cursor_ahead";
  requestedAfterSequence: number;
  oldestSequence: number | null;
  latestSequence: number;
  previousRunId?: string;
}

export type AgentStartPayload = Record<string, never>;

export interface AgentEndPayload {
  willRetry: boolean;
}

export interface AgentSettledPayload {
  aborted: boolean;
}

export interface EventPayloads {
  connection_state: ConnectionStatePayload;
  run_state: RunStatePayload;
  assistant_delta: AssistantDeltaPayload;
  message_block_completed: MessageBlockCompletedPayload;
  message_completed: MessageCompletedPayload;
  tool_start: ToolStartPayload;
  tool_update: ToolUpdatePayload;
  tool_end: ToolEndPayload;
  extension_ui_request: ExtensionUiRequestPayload;
  dialog_resolved: DialogResolvedPayload;
  command_ack: CommandAckPayload;
  command_error: CommandErrorPayload;
  agent_start: AgentStartPayload;
  agent_end: AgentEndPayload;
  agent_settled: AgentSettledPayload;
  queue_update: QueueSnapshot;
  retry: RetryPayload;
  compaction: CompactionPayload;
  diagnostic: DiagnosticPayload;
  process_exit: ProcessExitPayload;
  replay_gap: ReplayGapPayload;
  run_finalized: RunFinalizedPayload;
  workflow_report: WorkflowReportPayload;
  workflow_projection: WorkflowProjectionSnapshot;
  workflow_artifact: WorkflowArtifactSnapshot;
  checkpoint_created: CheckpointSummary;
  checkpoint_restored: CheckpointRestoredPayload;
}

export type EventType = keyof EventPayloads;

export interface EventEnvelope {
  protocolVersion: ProtocolVersion;
  runId: string;
  /**
   * Monotonic per-run sequence for logged events (>= 1).
   * Connection-scoped control events (`connection_state`, `replay_gap`) use 0.
   */
  sequence: number;
  timestamp: string;
}

export type BridgeEvent = {
  [K in EventType]: EventEnvelope & {
    type: K;
    payload: EventPayloads[K];
  };
}[EventType];

export type BridgeEventFor<T extends EventType> = Extract<BridgeEvent, { type: T }>;

/** Connection-scoped events are sent directly to a client and never enter the replay log. */
export const CONNECTION_SCOPED_EVENTS: ReadonlySet<EventType> = new Set<EventType>([
  "connection_state",
  "replay_gap",
]);
