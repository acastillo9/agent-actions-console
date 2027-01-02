import { z } from "zod";
import { CHECKPOINT_LIMITS, CheckpointSummarySchema } from "./checkpoint.js";
import { PROTOCOL_VERSION } from "./commands.js";
import type { BridgeEvent } from "./events.js";
import {
  AcceptedFinalOutcomeSchema,
  RELAY_LIMITS,
  type AcceptedFinalOutcome,
} from "./finalized.js";
import {
  DispatchSupervisionPolicySchema,
  FactoryVerificationExceptionSchema,
  START_MODES,
  SupervisionPolicySchema,
  type DispatchSupervisionPolicy,
  type StartMode,
  type SupervisionPolicy,
} from "./factory.js";
import {
  PublicationPolicySchema,
  RunnerPublicationUpdateSchema,
  type PublicationPolicy,
  type RunnerPublicationUpdate,
} from "./publication.js";
import { BridgeEventSchema, BrowserCommandSchema } from "./schemas.js";
import { ThinkingLevelSchema, type ThinkingLevel } from "./thinking.js";

export { RELAY_LIMITS, RUN_FINAL_STATUSES, RunFinalizedPayloadSchema } from "./finalized.js";
export type {
  AcceptedFinalOutcome,
  RunArtifactRef,
  RunFinalStatus,
  RunFinalizedOutcome,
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
  "checkpointed",
] as const;
export type ControlRunStatus = (typeof CONTROL_RUN_STATUSES)[number];

export const TERMINAL_RUN_STATUSES: ReadonlySet<ControlRunStatus> = new Set<ControlRunStatus>([
  "completed",
  "failed",
  "cancelled",
  "checkpointed",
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
  /** Pending control-plane run id supplied by browser dispatch for correlation. */
  controlPlaneRunId?: string;
  ref: string;
  sha: string;
  /** Workflow ref/SHA bound to GitHub OIDC claims (distinct from target ref/SHA). */
  workflowRef?: string;
  workflowSha?: string;
  target?: string;
  objective?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  executionMode?: ExecutionMode;
  startMode?: StartMode;
  supervisionPolicy?: DispatchSupervisionPolicy;
  lastAckedSequence?: number;
}

export interface CheckpointResumeDescriptor {
  checkpoint: z.infer<typeof CheckpointSummarySchema>;
  pendingAnswer: string | null;
}

export const CheckpointResumeDescriptorSchema = z
  .object({
    checkpoint: CheckpointSummarySchema,
    pendingAnswer: z
      .string()
      .max(CHECKPOINT_LIMITS.maxPendingAnswerChars)
      .nullable(),
  })
  .strict();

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

// Both older peers reject unknown frame fields. Negotiate this extension during the upgrade.
export const RUN_TIMER_HEADER = "x-aac-run-timer";
export const MAX_RUN_TIMER_MS = 6 * 60 * 60 * 1_000;
const runTimerSupportSchema = z.object({ checkpointStorage: z.boolean() }).strict();
export type RunTimerSupport = z.infer<typeof runTimerSupportSchema>;

/** Live estimate only. Timer updates never enter run history or authorize a checkpoint. */
export const RunTimerSchema = z.object({
  reason: z.enum(["checkpoint_inactivity", "inactivity_timeout", "awaiting_human_timeout", "checkpoint_deadline"]),
  remainingMs: z.number().int().min(0).max(MAX_RUN_TIMER_MS),
}).strict();
export type RunTimer = z.infer<typeof RunTimerSchema>;

export type RunnerToControlFrame =
  | {
      protocolVersion: typeof PROTOCOL_VERSION;
      type: "runner_register";
      registration: RunnerRegistration;
    }
  | { protocolVersion: typeof PROTOCOL_VERSION; type: "runner_event"; event: BridgeEvent }
  | { protocolVersion: typeof PROTOCOL_VERSION; type: "runner_heartbeat"; timer?: RunTimer };

export type ControlToRunnerFrame =
  | {
      protocolVersion: typeof PROTOCOL_VERSION;
      type: "runner_registered";
      runId: string;
      lastPersistedSequence: number;
      heartbeatIntervalMs: number;
      runTimer?: RunTimerSupport;
      sessionToken?: string;
      resume?: CheckpointResumeDescriptor;
      publicationPolicy?: PublicationPolicy;
    }
  | {
      protocolVersion: typeof PROTOCOL_VERSION;
      type: "runner_event_ack";
      sequence: number;
      /** Canonical persisted outcome for a run_finalized event; absent for ordinary events. */
      acceptedOutcome?: AcceptedFinalOutcome;
    }
  | {
      protocolVersion: typeof PROTOCOL_VERSION;
      type: "runner_command";
      command: z.infer<typeof BrowserCommandSchema>;
    }
  | {
      protocolVersion: typeof PROTOCOL_VERSION;
      type: "runner_policy";
      policy: {
        supervisionPolicy: SupervisionPolicy;
        policyVersion: number;
        verificationException: z.infer<typeof FactoryVerificationExceptionSchema> | null;
        publicationPolicy?: PublicationPolicy;
      };
    }
  | {
      protocolVersion: typeof PROTOCOL_VERSION;
      type: "runner_publication";
      publication: RunnerPublicationUpdate;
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
    controlPlaneRunId: z.string().uuid().optional(),
    ref: z
      .string()
      .min(1)
      .max(RELAY_LIMITS.maxRefChars)
      .regex(/^[A-Za-z0-9._/-]+$/, "ref must not contain whitespace or control characters"),
    sha: z.string().regex(/^[0-9a-f]{7,64}$/, "sha must be a lowercase hex git commit"),
    workflowRef: z
      .string()
      .min(1)
      .max(RELAY_LIMITS.maxRefChars)
      .regex(/^[A-Za-z0-9._/-]+$/, "workflowRef must not contain whitespace or control characters")
      .optional(),
    workflowSha: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/, "workflowSha must be a lowercase hex git commit")
      .optional(),
    target: z.string().max(512).optional(),
    objective: z.string().max(RELAY_LIMITS.maxObjectiveChars).optional(),
    model: z.string().max(128).optional(),
    thinkingLevel: ThinkingLevelSchema.optional(),
    executionMode: z.enum(EXECUTION_MODES).optional(),
    startMode: z.enum(START_MODES).optional(),
    supervisionPolicy: DispatchSupervisionPolicySchema.optional(),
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
    timer: RunTimerSchema.optional(),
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
      runTimer: runTimerSupportSchema.optional(),
      sessionToken: z
        .string()
        .regex(/^aac_rs_[A-Za-z0-9_-]{32,128}$/, "runner session token has an invalid format")
        .optional(),
      resume: CheckpointResumeDescriptorSchema.optional(),
      publicationPolicy: PublicationPolicySchema.optional(),
    })
    .strict(),
  z
    .object({
      protocolVersion: z.literal(PROTOCOL_VERSION),
      type: z.literal("runner_event_ack"),
      sequence: z.number().int().min(1),
      acceptedOutcome: AcceptedFinalOutcomeSchema.optional(),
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
      type: z.literal("runner_policy"),
      policy: z
        .object({
          supervisionPolicy: SupervisionPolicySchema,
          policyVersion: z.number().int().min(1).max(1_000),
          verificationException: FactoryVerificationExceptionSchema.nullable(),
          publicationPolicy: PublicationPolicySchema.optional(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      protocolVersion: z.literal(PROTOCOL_VERSION),
      type: z.literal("runner_publication"),
      publication: RunnerPublicationUpdateSchema,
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
