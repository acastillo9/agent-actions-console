import { z } from "zod";
import {
  COMMAND_TYPES,
  PROTOCOL_VERSION,
  STREAMING_MODES,
  type BrowserCommand,
} from "./commands.js";
import type { BridgeEvent, ErrorCode } from "./events.js";
import type { RunUiState } from "./run-ui.js";
import { RunFinalizedPayloadSchema } from "./finalized.js";
import { WorkflowArtifactSnapshotSchema } from "./artifacts.js";
import { WorkflowProjectionSnapshotSchema, WorkflowReportPayloadSchema } from "./workflow.js";
import { CheckpointRestoredPayloadSchema, CheckpointSummarySchema } from "./checkpoint.js";
import { ThinkingLevelSchema } from "./thinking.js";

export const LIMITS = {
  maxCommandBytes: 256 * 1024,
  maxCommandIdLength: 128,
  maxMessageChars: 32_000,
  maxDialogValueChars: 65_536,
  maxRequestIdLength: 128,
  maxNonceLength: 128,
  maxPendingDialogs: 32,
  maxCommandDedupeEntries: 500,
} as const;

export const EVENT_LIMITS = {
  maxMessageTextChars: 200_000,
  maxThinkingChars: 100_000,
  maxToolNameChars: 128,
  maxToolValueChars: 12_000,
  maxToolPreviewBytes: 1_024,
  maxDiagnosticChars: 4_000,
  maxDialogFieldChars: 20_000,
  maxDialogOptions: 100,
  maxQueueItems: 100,
  maxQueueItemChars: 4_000,
  maxReplayEvents: 2_000,
  maxReplayBytes: 8 * 1024 * 1024,
  maxRecordBytes: 8 * 1024 * 1024,
  maxTimestampChars: 64,
  maxIdChars: 256,
  maxCwdChars: 4_096,
} as const;

const commandIdSchema = z
  .string()
  .min(1)
  .max(LIMITS.maxCommandIdLength)
  .regex(/^[A-Za-z0-9_.:-]+$/, "commandId must be a short identifier");

const nonEmptyMessageSchema = z
  .string()
  .max(LIMITS.maxMessageChars)
  .refine((value) => value.trim().length > 0, "message must not be empty");

const baseCommandFields = {
  protocolVersion: z.literal(PROTOCOL_VERSION),
  commandId: commandIdSchema,
};

export const DialogResponseSchema = z.union([
  z.object({ cancelled: z.literal(true) }).strict(),
  z.object({ value: z.string().max(LIMITS.maxDialogValueChars) }).strict(),
  z.object({ confirmed: z.boolean() }).strict(),
]);

export const BrowserCommandSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...baseCommandFields,
      type: z.literal("start"),
    })
    .strict(),
  z
    .object({
      ...baseCommandFields,
      type: z.literal("prompt"),
      message: nonEmptyMessageSchema,
      streamingMode: z.enum(STREAMING_MODES).optional(),
    })
    .strict(),
  z
    .object({
      ...baseCommandFields,
      type: z.literal("steer"),
      message: nonEmptyMessageSchema,
    })
    .strict(),
  z
    .object({
      ...baseCommandFields,
      type: z.literal("follow_up"),
      message: nonEmptyMessageSchema,
    })
    .strict(),
  z
    .object({
      ...baseCommandFields,
      type: z.literal("abort"),
      clearQueue: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      ...baseCommandFields,
      type: z.literal("dialog_response"),
      requestId: z.string().min(1).max(LIMITS.maxRequestIdLength),
      response: DialogResponseSchema,
      publicationRequestId: z.string().uuid().optional(),
      candidateHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    })
    .strict(),
  z
    .object({
      ...baseCommandFields,
      type: z.literal("resume"),
      afterSequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      runId: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      ...baseCommandFields,
      type: z.literal("ping"),
      nonce: z.string().max(LIMITS.maxNonceLength).optional(),
    })
    .strict(),
  z
    .object({
      ...baseCommandFields,
      type: z.literal("shutdown"),
    })
    .strict(),
  z
    .object({
      ...baseCommandFields,
      type: z.literal("checkpoint"),
      reason: z.string().max(128).optional(),
    })
    .strict(),
]);

export interface CommandValidationError {
  code: ErrorCode;
  message: string;
  commandId?: string;
  commandType?: string;
}

export type CommandParseResult =
  | { ok: true; command: BrowserCommand }
  | { ok: false; error: CommandValidationError };

function zodSummary(error: z.ZodError): string {
  const issues = error.issues.slice(0, 5).map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "command";
    return `${path}: ${issue.message}`;
  });
  return issues.join("; ") || "Invalid command";
}

function byteLength(input: string | Uint8Array): number {
  return typeof input === "string" ? new TextEncoder().encode(input).byteLength : input.byteLength;
}

export function validateBrowserCommand(input: unknown): CommandParseResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {
      ok: false,
      error: { code: "VALIDATION_ERROR", message: "Command must be a JSON object" },
    };
  }

  const record = input as Record<string, unknown>;
  const commandId = typeof record.commandId === "string" ? record.commandId : undefined;
  const commandType = typeof record.type === "string" ? record.type : undefined;

  if (record.protocolVersion !== undefined && record.protocolVersion !== PROTOCOL_VERSION) {
    return {
      ok: false,
      error: {
        code: "UNSUPPORTED_PROTOCOL_VERSION",
        message: `Unsupported protocolVersion; expected ${PROTOCOL_VERSION}`,
        ...(commandId !== undefined ? { commandId } : {}),
        ...(commandType !== undefined ? { commandType } : {}),
      },
    };
  }

  if (typeof record.type !== "string") {
    return {
      ok: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "Command type is required",
        ...(commandId !== undefined ? { commandId } : {}),
      },
    };
  }

  if (!(COMMAND_TYPES as readonly string[]).includes(record.type)) {
    return {
      ok: false,
      error: {
        code: "UNKNOWN_COMMAND",
        message: `Unknown command type: ${record.type.slice(0, 80)}`,
        ...(commandId !== undefined ? { commandId } : {}),
        commandType: record.type.slice(0, 80),
      },
    };
  }

  const parsed = BrowserCommandSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: {
        code: "VALIDATION_ERROR",
        message: zodSummary(parsed.error),
        ...(commandId !== undefined ? { commandId } : {}),
        ...(commandType !== undefined ? { commandType } : {}),
      },
    };
  }

  return { ok: true, command: parsed.data as BrowserCommand };
}

export function parseCommandBytes(input: string | Uint8Array): CommandParseResult {
  if (byteLength(input) > LIMITS.maxCommandBytes) {
    return {
      ok: false,
      error: {
        code: "OVERSIZED_MESSAGE",
        message: `Command exceeds ${LIMITS.maxCommandBytes} bytes`,
      },
    };
  }

  let text: string;
  try {
    text =
      typeof input === "string"
        ? input
        : new TextDecoder("utf-8", { fatal: true }).decode(input);
  } catch {
    return {
      ok: false,
      error: { code: "INVALID_JSON", message: "Command bytes are not valid UTF-8" },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: { code: "INVALID_JSON", message: "Command is not valid JSON" },
    };
  }

  return validateBrowserCommand(parsed);
}

// ---------------------------------------------------------------------------
// Bridge event schemas (used by the browser to validate incoming events).
// ---------------------------------------------------------------------------

const envelopeFields = {
  protocolVersion: z.literal(PROTOCOL_VERSION),
  runId: z.string().min(1).max(LIMITS.maxCommandIdLength),
  sequence: z.number().int().min(0),
  timestamp: z.string().min(1).max(EVENT_LIMITS.maxTimestampChars),
};

const queueSchema = z
  .object({
    steering: z.array(z.string().max(EVENT_LIMITS.maxQueueItemChars)).max(EVENT_LIMITS.maxQueueItems),
    followUp: z.array(z.string().max(EVENT_LIMITS.maxQueueItemChars)).max(EVENT_LIMITS.maxQueueItems),
  })
  .strict();

const nullableString = (max: number) => z.string().max(max).nullable();

const runStatusSchema = z.enum([
  "not_started",
  "starting",
  "ready",
  "streaming",
  "stopping",
  "stopped",
  "failed",
]);

const errorCodeSchema = z.enum([
  "INVALID_JSON",
  "OVERSIZED_MESSAGE",
  "VALIDATION_ERROR",
  "UNSUPPORTED_PROTOCOL_VERSION",
  "UNKNOWN_COMMAND",
  "DUPLICATE_COMMAND_ID",
  "RUN_NOT_STARTED",
  "RUN_ALREADY_STARTED",
  "RUN_NOT_STARTABLE",
  "RUN_STOPPING",
  "STREAMING_MODE_REQUIRED",
  "PI_COMMAND_FAILED",
  "PI_UNAVAILABLE",
  "PI_TIMEOUT",
  "DIALOG_NOT_FOUND",
  "DIALOG_ALREADY_RESOLVED",
  "INVALID_DIALOG_RESPONSE",
  "INVALID_CURSOR",
  "RUNNER_DISCONNECTED",
  "RUN_NOT_FOUND",
  "RUN_ALREADY_FINISHED",
  "FORBIDDEN",
  "RATE_LIMITED",
  "CHECKPOINT_UNSAFE_BOUNDARY",
  "CHECKPOINT_FAILED",
  "RESUME_FAILED",
  "PUBLICATION_UNAVAILABLE",
  "INTERNAL_ERROR",
]);

const extensionUiRequestPayloadSchema = z
  .object({
    requestId: z.string().min(1).max(LIMITS.maxRequestIdLength),
    method: z.enum([
      "select",
      "confirm",
      "input",
      "editor",
      "notify",
      "setStatus",
      "setWidget",
      "setTitle",
      "set_editor_text",
    ]),
    title: z.string().max(EVENT_LIMITS.maxDialogFieldChars).optional(),
    message: z.string().max(EVENT_LIMITS.maxDialogFieldChars).optional(),
    options: z
      .array(z.string().max(EVENT_LIMITS.maxDialogFieldChars))
      .max(EVENT_LIMITS.maxDialogOptions)
      .optional(),
    placeholder: z.string().max(EVENT_LIMITS.maxDialogFieldChars).optional(),
    prefill: z.string().max(EVENT_LIMITS.maxDialogFieldChars).optional(),
    timeout: z.number().int().min(0).max(86_400_000).optional(),
    notifyType: z.enum(["info", "warning", "error"]).optional(),
    statusKey: z.string().max(256).optional(),
    statusText: z.string().max(EVENT_LIMITS.maxDialogFieldChars).optional(),
    widgetKey: z.string().max(256).optional(),
    widgetLines: z
      .array(z.string().max(EVENT_LIMITS.maxDialogFieldChars))
      .max(EVENT_LIMITS.maxDialogOptions)
      .optional(),
    widgetPlacement: z.enum(["aboveEditor", "belowEditor"]).optional(),
    text: z.string().max(EVENT_LIMITS.maxDialogFieldChars).optional(),
  })
  .strict();

function eventSchema<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return z
    .object({
      ...envelopeFields,
      type: z.literal(type),
      payload,
    })
    .strict();
}

const runStatePayloadSchema = z
  .object({
    status: runStatusSchema,
    agentActive: z.boolean(),
    sessionId: nullableString(EVENT_LIMITS.maxIdChars),
    sessionFile: nullableString(EVENT_LIMITS.maxCwdChars),
    model: nullableString(EVENT_LIMITS.maxIdChars),
    thinkingLevel: ThinkingLevelSchema.nullable().optional(),
    cwd: z.string().max(EVENT_LIMITS.maxCwdChars),
    queue: queueSchema,
    pendingDialogIds: z.array(z.string().max(LIMITS.maxRequestIdLength)).max(LIMITS.maxPendingDialogs),
    lastError: nullableString(EVENT_LIMITS.maxDiagnosticChars),
    costUsd: z.number().min(0).max(10_000_000).nullable().optional(),
  })
  .strict();

export const BridgeEventSchema = z.discriminatedUnion("type", [
  eventSchema(
    "connection_state",
    z
      .object({
        connected: z.boolean(),
        activeClients: z.number().int().min(0),
        latestSequence: z.number().int().min(0),
        oldestSequence: z.number().int().min(0).nullable(),
      })
      .strict(),
  ),
  eventSchema("run_state", runStatePayloadSchema),
  eventSchema(
    "assistant_delta",
    z
      .object({
        messageId: z.string().min(1).max(EVENT_LIMITS.maxIdChars),
        contentIndex: z.number().int().min(0).max(10_000),
        delta: z.string().max(EVENT_LIMITS.maxMessageTextChars),
        kind: z.enum(["text", "thinking"]),
      })
      .strict(),
  ),
  eventSchema(
    "message_block_completed",
    z
      .object({
        messageId: z.string().min(1).max(EVENT_LIMITS.maxIdChars),
        contentIndex: z.number().int().min(0).max(10_000),
        kind: z.enum(["text", "thinking"]),
        content: z.string().max(EVENT_LIMITS.maxMessageTextChars),
      })
      .strict(),
  ),
  eventSchema(
    "message_completed",
    z
      .object({
        messageId: z.string().min(1).max(EVENT_LIMITS.maxIdChars),
        role: z.enum(["user", "assistant"]),
        text: z.string().max(EVENT_LIMITS.maxMessageTextChars),
        thinking: z.string().max(EVENT_LIMITS.maxThinkingChars).optional(),
        stopReason: z.string().max(128).optional(),
        errorMessage: z.string().max(EVENT_LIMITS.maxDiagnosticChars).optional(),
        truncated: z.boolean().optional(),
      })
      .strict(),
  ),
  eventSchema(
    "tool_start",
    z
      .object({
        toolCallId: z.string().min(1).max(EVENT_LIMITS.maxIdChars),
        toolName: z.string().min(1).max(EVENT_LIMITS.maxToolNameChars),
        args: z.unknown(),
      })
      .strict(),
  ),
  eventSchema(
    "tool_update",
    z
      .object({
        toolCallId: z.string().min(1).max(EVENT_LIMITS.maxIdChars),
        toolName: z.string().min(1).max(EVENT_LIMITS.maxToolNameChars),
        partialResult: z.unknown(),
      })
      .strict(),
  ),
  eventSchema(
    "tool_end",
    z
      .object({
        toolCallId: z.string().min(1).max(EVENT_LIMITS.maxIdChars),
        toolName: z.string().min(1).max(EVENT_LIMITS.maxToolNameChars),
        result: z.unknown(),
        isError: z.boolean(),
        durationMs: z.number().min(0).optional(),
      })
      .strict(),
  ),
  eventSchema("extension_ui_request", extensionUiRequestPayloadSchema),
  eventSchema(
    "dialog_resolved",
    z
      .object({
        requestId: z.string().min(1).max(LIMITS.maxRequestIdLength),
        resolution: z.enum(["answered", "cancelled", "expired"]),
      })
      .strict(),
  ),
  eventSchema(
    "command_ack",
    z
      .object({
        commandId: z.string().min(1).max(LIMITS.maxCommandIdLength),
        commandType: z.enum(COMMAND_TYPES),
        duplicate: z.boolean().optional(),
        data: z.unknown().optional(),
      })
      .strict(),
  ),
  eventSchema(
    "command_error",
    z
      .object({
        commandId: z.string().max(LIMITS.maxCommandIdLength).optional(),
        commandType: z.string().max(128).optional(),
        code: errorCodeSchema,
        message: z.string().max(EVENT_LIMITS.maxDiagnosticChars),
        details: z.unknown().optional(),
      })
      .strict(),
  ),
  eventSchema("agent_start", z.object({}).strict()),
  eventSchema("agent_end", z.object({ willRetry: z.boolean() }).strict()),
  eventSchema("agent_settled", z.object({ aborted: z.boolean() }).strict()),
  eventSchema("queue_update", queueSchema),
  eventSchema(
    "retry",
    z
      .object({
        phase: z.enum(["start", "end"]),
        attempt: z.number().int().min(0).optional(),
        maxAttempts: z.number().int().min(0).optional(),
        delayMs: z.number().min(0).optional(),
        errorMessage: z.string().max(EVENT_LIMITS.maxDiagnosticChars).optional(),
        success: z.boolean().optional(),
        finalError: z.string().max(EVENT_LIMITS.maxDiagnosticChars).optional(),
      })
      .strict(),
  ),
  eventSchema(
    "compaction",
    z
      .object({
        phase: z.enum(["start", "end"]),
        reason: z.string().max(64).optional(),
        aborted: z.boolean().optional(),
        errorMessage: z.string().max(EVENT_LIMITS.maxDiagnosticChars).optional(),
        willRetry: z.boolean().optional(),
      })
      .strict(),
  ),
  eventSchema(
    "diagnostic",
    z
      .object({
        level: z.enum(["debug", "info", "warn", "error"]),
        source: z.enum(["stderr", "protocol", "process", "extension"]),
        message: z.string().max(EVENT_LIMITS.maxDiagnosticChars),
      })
      .strict(),
  ),
  eventSchema(
    "process_exit",
    z
      .object({
        code: z.number().int().nullable(),
        signal: z.string().max(32).nullable(),
        expected: z.boolean(),
        error: z.string().max(EVENT_LIMITS.maxDiagnosticChars).optional(),
      })
      .strict(),
  ),
  eventSchema(
    "replay_gap",
    z
      .object({
        reason: z.enum(["cursor_before_oldest", "run_changed", "cursor_ahead"]),
        requestedAfterSequence: z.number().int().min(0),
        oldestSequence: z.number().int().min(0).nullable(),
        latestSequence: z.number().int().min(0),
        previousRunId: z.string().max(128).optional(),
      })
      .strict(),
  ),
  eventSchema("run_finalized", RunFinalizedPayloadSchema),
  eventSchema("workflow_report", WorkflowReportPayloadSchema),
  eventSchema("workflow_projection", WorkflowProjectionSnapshotSchema),
  eventSchema("workflow_artifact", WorkflowArtifactSnapshotSchema),
  eventSchema("checkpoint_created", CheckpointSummarySchema),
  eventSchema("checkpoint_restored", CheckpointRestoredPayloadSchema),
]);

/** A durable snapshot has no connection-scoped state. Validate the complete
 * replacement before handing it to the store, including nested render data. */
export const RunSnapshotStateSchema: z.ZodType<RunUiState> = z.object({
  runId: z.string().nullable(),
  lastSequence: z.number().int().nonnegative(),
  connection: z.object({ status: z.literal("connecting"), clients: z.null() }),
  run: runStatePayloadSchema,
  messages: z.array(z.object({
    id: z.string(), role: z.enum(["user", "assistant"]), text: z.string(), thinking: z.string(),
    blocks: z.record(z.string(), z.object({ kind: z.enum(["text", "thinking"]), text: z.string() })),
    streaming: z.boolean(), createdAt: z.string(), stopReason: z.string().optional(),
    errorMessage: z.string().optional(), truncated: z.boolean().optional(),
  })),
  tools: z.array(z.object({
    id: z.string(), name: z.string(), args: z.unknown(), result: z.unknown().optional(),
    state: z.enum(["running", "completed", "error"]), updates: z.array(z.unknown()).max(1),
    isError: z.boolean(), durationMs: z.number().optional(), startedAt: z.string(),
    endedAt: z.string().optional(), error: z.string().optional(),
  })),
  dialogs: z.array(extensionUiRequestPayloadSchema.pick({
    requestId: true, title: true, message: true, options: true, placeholder: true, prefill: true, timeout: true,
  }).extend({
    method: z.enum(["select", "confirm", "input", "editor"]),
    status: z.enum(["pending", "answered", "cancelled", "expired"]), createdAt: z.string(),
  })),
  notifications: z.array(z.object({
    id: z.string(), message: z.string(), level: z.enum(["info", "warning", "error"]), timestamp: z.string(),
  })).max(50),
  diagnostics: z.array(z.object({
    level: z.enum(["debug", "info", "warn", "error"]), source: z.enum(["stderr", "protocol", "process", "extension"]),
    message: z.string(), timestamp: z.string(),
  })).max(100),
  commandErrors: z.array(z.object({
    commandId: z.string().optional(), commandType: z.string().optional(), code: errorCodeSchema,
    message: z.string(), details: z.unknown().optional(), timestamp: z.string(),
  })).max(10),
  commandAcks: z.array(z.object({
    commandId: z.string(), commandType: z.string(), duplicate: z.boolean().optional(),
    data: z.unknown().optional(), timestamp: z.string(),
  })).max(50),
  extensionStatus: z.record(z.string(), z.string()),
  extensionWidgets: z.record(z.string(), z.array(z.string())),
  extensionTitle: z.string().nullable(),
  extensionEditorText: z.string().nullable(),
  retry: z.object({
    phase: z.enum(["start", "end"]), attempt: z.number().optional(), maxAttempts: z.number().optional(),
    delayMs: z.number().optional(), errorMessage: z.string().optional(), success: z.boolean().optional(),
    finalError: z.string().optional(),
  }).nullable(),
  compaction: z.object({
    phase: z.enum(["start", "end"]), reason: z.string().optional(), aborted: z.boolean().optional(),
    errorMessage: z.string().optional(), willRetry: z.boolean().optional(),
  }).nullable(),
  processExit: z.object({
    code: z.number().nullable(), signal: z.string().nullable(), expected: z.boolean(),
    error: z.string().optional(), timestamp: z.string(),
  }).nullable(),
  lastSettled: z.object({ aborted: z.boolean(), timestamp: z.string() }).nullable(),
  runFinalized: RunFinalizedPayloadSchema.extend({ timestamp: z.string() }).nullable(),
  lastReplayGap: z.null(),
  lastEventAt: z.string().nullable(),
  workflowProjection: WorkflowProjectionSnapshotSchema.nullable(),
  workflowArtifacts: z.record(z.string(), WorkflowArtifactSnapshotSchema),
});

export function validateBridgeEvent(
  input: unknown,
): { ok: true; event: BridgeEvent } | { ok: false; error: string } {
  const parsed = BridgeEventSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: zodSummary(parsed.error) };
  }
  return { ok: true, event: parsed.data as BridgeEvent };
}

export function isConnectionScopedEvent(event: BridgeEvent): boolean {
  return event.sequence === 0;
}
