import { z } from "zod";
import { PROTOCOL_VERSION } from "./commands.js";
import type { BridgeEvent } from "./events.js";
import { RELAY_LIMITS } from "./finalized.js";
import { BridgeEventSchema, BrowserCommandSchema } from "./schemas.js";

export { RELAY_LIMITS, RUN_FINAL_STATUSES, RunFinalizedPayloadSchema } from "./finalized.js";
export type {
  RunArtifactRef,
  RunFinalStatus,
  RunFinalizedPayload,
  RunPullRequestRef,
} from "./finalized.js";

export const CONTROL_RUN_STATUSES = [
  "queued",
  "runner_connecting",
  "ready",
  "waiting_for_input",
  "running",
  "disconnected",
  "completed",
  "failed",
  "cancelled",
] as const;
export type ControlRunStatus = (typeof CONTROL_RUN_STATUSES)[number];

export const TERMINAL_RUN_STATUSES: ReadonlySet<ControlRunStatus> = new Set<ControlRunStatus>([
  "completed",
  "failed",
  "cancelled",
]);

export function isTerminalRunStatus(status: ControlRunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

export const EXECUTION_MODES = ["inline", "subagent"] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export interface RepositoryIdentity {
  owner: string;
  name: string;
  id: number;
}

export interface RunnerRegistration {
  repository: RepositoryIdentity;
  githubRunId: number;
  githubRunAttempt: number;
  /** Stable control-plane run id. Omitted on first registration, supplied on reconnect. */
  runId?: string;
  ref: string;
  sha: string;
  target?: string;
  objective?: string;
  model?: string;
  executionMode?: ExecutionMode;
  lastAckedSequence?: number;
}

export type RelayErrorCode =
  | "INVALID_FRAME"
  | "INVALID_REGISTRATION"
  | "RUN_ALREADY_CONNECTED"
  | "RUN_ALREADY_FINISHED"
  | "RUN_NOT_FOUND"
  | "SEQUENCE_CONFLICT"
  | "SEQUENCE_GAP"
  | "FRAME_TOO_LARGE"
  | "OVERLOADED"
  | "INTERNAL_ERROR";

export type RunnerToControlFrame =
  | {
      protocolVersion: typeof PROTOCOL_VERSION;
      type: "runner_register";
      registration: RunnerRegistration;
    }
  | { protocolVersion: typeof PROTOCOL_VERSION; type: "runner_event"; event: BridgeEvent }
  | { protocolVersion: typeof PROTOCOL_VERSION; type: "runner_heartbeat" };

export type ControlToRunnerFrame =
  | {
      protocolVersion: typeof PROTOCOL_VERSION;
      type: "runner_registered";
      runId: string;
      lastPersistedSequence: number;
      heartbeatIntervalMs: number;
    }
  | { protocolVersion: typeof PROTOCOL_VERSION; type: "runner_event_ack"; sequence: number }
  | {
      protocolVersion: typeof PROTOCOL_VERSION;
      type: "runner_command";
      command: z.infer<typeof BrowserCommandSchema>;
    }
  | { protocolVersion: typeof PROTOCOL_VERSION; type: "runner_heartbeat_ack" }
  | {
      protocolVersion: typeof PROTOCOL_VERSION;
      type: "runner_error";
      code: RelayErrorCode;
      message: string;
      fatal: boolean;
    };

const repositorySchema = z
  .object({
    owner: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
    name: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
    id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

const runnerRegistrationSchema = z
  .object({
    repository: repositorySchema,
    githubRunId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    githubRunAttempt: z.number().int().positive().max(10_000),
    runId: z.string().uuid().optional(),
    ref: z
      .string()
      .min(1)
      .max(RELAY_LIMITS.maxRefChars)
      .regex(/^[A-Za-z0-9._/-]+$/, "ref must not contain whitespace or control characters"),
    sha: z.string().regex(/^[0-9a-f]{7,64}$/, "sha must be a lowercase hex git commit"),
    target: z.string().max(512).optional(),
    objective: z.string().max(RELAY_LIMITS.maxObjectiveChars).optional(),
    model: z.string().max(128).optional(),
    executionMode: z.enum(EXECUTION_MODES).optional(),
    lastAckedSequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();

const runnerRegisterFrameSchema = z
  .object({
    protocolVersion: z.literal(PROTOCOL_VERSION),
    type: z.literal("runner_register"),
    registration: runnerRegistrationSchema,
  })
  .strict();

const runnerEventFrameSchema = z
  .object({
    protocolVersion: z.literal(PROTOCOL_VERSION),
    type: z.literal("runner_event"),
    event: BridgeEventSchema,
  })
  .strict();

const runnerHeartbeatFrameSchema = z
  .object({
    protocolVersion: z.literal(PROTOCOL_VERSION),
    type: z.literal("runner_heartbeat"),
  })
  .strict();

export const RunnerToControlFrameSchema = z.discriminatedUnion("type", [
  runnerRegisterFrameSchema,
  runnerEventFrameSchema,
  runnerHeartbeatFrameSchema,
]);

const relayErrorCodeSchema = z.enum([
  "INVALID_FRAME",
  "INVALID_REGISTRATION",
  "RUN_ALREADY_CONNECTED",
  "RUN_ALREADY_FINISHED",
  "RUN_NOT_FOUND",
  "SEQUENCE_CONFLICT",
  "SEQUENCE_GAP",
  "FRAME_TOO_LARGE",
  "OVERLOADED",
  "INTERNAL_ERROR",
]);

export const ControlToRunnerFrameSchema = z.discriminatedUnion("type", [
  z
    .object({
      protocolVersion: z.literal(PROTOCOL_VERSION),
      type: z.literal("runner_registered"),
      runId: z.string().uuid(),
      lastPersistedSequence: z.number().int().min(0),
      heartbeatIntervalMs: z.number().int().min(10).max(600_000),
    })
    .strict(),
  z
    .object({
      protocolVersion: z.literal(PROTOCOL_VERSION),
      type: z.literal("runner_event_ack"),
      sequence: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      protocolVersion: z.literal(PROTOCOL_VERSION),
      type: z.literal("runner_command"),
      command: BrowserCommandSchema,
    })
    .strict(),
  z
    .object({
      protocolVersion: z.literal(PROTOCOL_VERSION),
      type: z.literal("runner_heartbeat_ack"),
    })
    .strict(),
  z
    .object({
      protocolVersion: z.literal(PROTOCOL_VERSION),
      type: z.literal("runner_error"),
      code: relayErrorCodeSchema,
      message: z.string().max(RELAY_LIMITS.maxErrorChars),
      fatal: z.boolean(),
    })
    .strict(),
]);

export type RunnerToControlParseResult =
  | { ok: true; frame: RunnerToControlFrame }
  | { ok: false; message: string };

export type ControlToRunnerParseResult =
  | { ok: true; frame: ControlToRunnerFrame }
  | { ok: false; message: string };

function summarize(error: z.ZodError): string {
  return (
    error.issues
      .slice(0, 5)
      .map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join(".") : "frame";
        return `${path}: ${issue.message}`;
      })
      .join("; ") || "Invalid frame"
  );
}

export function parseRunnerToControlFrame(input: unknown): RunnerToControlParseResult {
  const parsed = RunnerToControlFrameSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: summarize(parsed.error) };
  return { ok: true, frame: parsed.data as RunnerToControlFrame };
}

export function parseControlToRunnerFrame(input: unknown): ControlToRunnerParseResult {
  const parsed = ControlToRunnerFrameSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: summarize(parsed.error) };
  return { ok: true, frame: parsed.data as ControlToRunnerFrame };
}
