import { z } from "zod";
import { PROTOCOL_VERSION } from "./commands.js";
import { ThinkingLevelSchema, type ThinkingLevel } from "./thinking.js";

const CHECKPOINT_EXECUTION_MODES = ["inline", "subagent"] as const;

export const CHECKPOINT_LIMITS = {
  maxArtifacts: 32,
  maxArtifactNameChars: 200,
  /** Maximum single artifact payload accepted for upload/download. */
  maxArtifactBytes: 16 * 1024 * 1024,
  /** Maximum total checkpoint payload accepted for upload/download. */
  maxTotalBytes: 32 * 1024 * 1024,
  maxUntrackedFiles: 1_000,
  maxUntrackedFileBytes: 4 * 1024 * 1024,
  // Session files can span multiple RPC records. Keep the single-artifact and
  // total checkpoint bounds even for long conversations.
  maxSessionBytes: 16 * 1024 * 1024,
  maxUntrackedStoreBytes: 8 * 1024 * 1024,
  maxGitBundleBytes: 16 * 1024 * 1024,
  maxPatchBytes: 8 * 1024 * 1024,
  maxLineage: 50,
  maxPendingQuestionChars: 4_000,
  maxPendingAnswerChars: 32_000,
  maxBranchChars: 256,
  maxSessionFileNameChars: 512,
} as const;

export const SAFE_CHECKPOINT_ARTIFACT_NAME = /^[A-Za-z0-9._-]{1,200}$/;

export const CheckpointArtifactRefSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .max(CHECKPOINT_LIMITS.maxArtifactNameChars)
      .regex(SAFE_CHECKPOINT_ARTIFACT_NAME, "checkpoint artifact name must be a safe flat name"),
    bytes: z.number().int().min(0).max(CHECKPOINT_LIMITS.maxArtifactBytes),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export interface CheckpointArtifactRef {
  name: string;
  bytes: number;
  sha256: string;
}

export const CheckpointRepositorySchema = z
  .object({
    owner: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
    name: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
    id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export const CheckpointVersionsSchema = z
  .object({
    bridge: z.string().min(1).max(64),
    pi: z.string().min(1).max(64).nullable(),
    superpowers: z.string().min(1).max(128).nullable(),
    companion: z.string().min(1).max(64).nullable(),
  })
  .strict();

export interface CheckpointVersions {
  bridge: string;
  pi: string | null;
  superpowers: string | null;
  companion: string | null;
}

const hexSha = z.string().regex(/^[0-9a-f]{7,64}$/, "sha must be lowercase hex");

export const CheckpointSummarySchema = z
  .object({
    checkpointId: z.string().uuid(),
    sourceRunId: z.string().uuid(),
    repository: CheckpointRepositorySchema.nullable(),
    baseSha: hexSha,
    headSha: hexSha,
    branch: z.string().min(1).max(CHECKPOINT_LIMITS.maxBranchChars),
    sessionId: z.string().max(256).nullable(),
    sessionLeafId: z.string().max(256).nullable(),
    sessionFileName: z
      .string()
      .min(1)
      .max(CHECKPOINT_LIMITS.maxSessionFileNameChars)
      .regex(/^[A-Za-z0-9._-]+$/, "sessionFileName must be a safe flat filename")
      .nullable(),
    model: z.string().max(128).nullable(),
    thinkingLevel: ThinkingLevelSchema.nullable().optional(),
    executionMode: z.enum(CHECKPOINT_EXECUTION_MODES),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    versions: CheckpointVersionsSchema,
    artifacts: z.array(CheckpointArtifactRefSchema).max(CHECKPOINT_LIMITS.maxArtifacts),
    lineage: z.array(z.string().uuid()).max(CHECKPOINT_LIMITS.maxLineage),
    committedChanges: z.boolean(),
    trackedChanges: z.boolean(),
    untrackedFiles: z.number().int().min(0).max(CHECKPOINT_LIMITS.maxUntrackedFiles),
    messageCount: z.number().int().min(0).max(10_000_000),
    pendingQuestion: z.string().max(CHECKPOINT_LIMITS.maxPendingQuestionChars).nullable(),
    reason: z.string().min(1).max(128),
    createdAt: z.string().min(1).max(64),
  })
  .strict();

export interface CheckpointSummary {
  checkpointId: string;
  sourceRunId: string;
  repository: { owner: string; name: string; id: number } | null;
  baseSha: string;
  headSha: string;
  branch: string;
  sessionId: string | null;
  sessionLeafId: string | null;
  sessionFileName: string | null;
  model: string | null;
  thinkingLevel?: ThinkingLevel | null;
  executionMode: (typeof CHECKPOINT_EXECUTION_MODES)[number];
  protocolVersion: typeof PROTOCOL_VERSION;
  versions: CheckpointVersions;
  artifacts: CheckpointArtifactRef[];
  lineage: string[];
  committedChanges: boolean;
  trackedChanges: boolean;
  untrackedFiles: number;
  messageCount: number;
  pendingQuestion: string | null;
  reason: string;
  createdAt: string;
}

export const CheckpointRestoredPayloadSchema = z
  .object({
    checkpointId: z.string().uuid(),
    sourceRunId: z.string().uuid(),
    restoredSessionId: z.string().max(256).nullable(),
    sessionLeafId: z.string().max(256).nullable(),
    messageCount: z.number().int().min(0).max(10_000_000),
    artifactCount: z.number().int().min(0).max(CHECKPOINT_LIMITS.maxArtifacts),
    pendingAnswerDelivered: z.boolean(),
  })
  .strict();

export interface CheckpointRestoredPayload {
  checkpointId: string;
  sourceRunId: string;
  restoredSessionId: string | null;
  sessionLeafId: string | null;
  messageCount: number;
  artifactCount: number;
  pendingAnswerDelivered: boolean;
}
