import { z } from "zod";

export const EVIDENCE_SOURCES = ["reported", "observed", "inferred", "unknown"] as const;
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];

export const ARTIFACT_KINDS = [
  "spec",
  "plan",
  "ledger",
  "review",
  "test",
  "diff",
  "other",
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export const ARTIFACT_LIMITS = {
  /** Maximum number of discovered repository artifacts tracked per run. */
  maxArtifacts: 32,
  /** Maximum file size that is read fully for hashing/display. */
  maxCollectibleBytes: 2 * 1024 * 1024,
  /** Maximum display character budget for a single artifact. */
  maxDisplayChars: 24_000,
  maxPathChars: 512,
  maxRevisionChars: 128,
  maxObservedAtChars: 64,
  maxDiffBytes: 4 * 1024 * 1024,
  maxDiffDisplayChars: 24_000,
  maxGitStatusEntries: 200,
  maxGitCommandMs: 5_000,
  maxUntrackedEntries: 100,
} as const;

/**
 * Repo-relative path safety shared by artifact, plan, and ledger contracts.
 * Rejects absolute paths, traversal, backslashes, NUL, and empty segments.
 */
export function isSafeRepoRelativePath(value: string): boolean {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > ARTIFACT_LIMITS.maxPathChars ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
  return !value
    .split("/")
    .some((segment) => segment.length === 0 || segment === "." || segment === "..");
}

export const SafeRepoRelativePathSchema = z
  .string()
  .min(1)
  .max(ARTIFACT_LIMITS.maxPathChars)
  .refine(isSafeRepoRelativePath, "path must be a safe repo-relative path");

export const EvidenceSourceSchema = z.enum(EVIDENCE_SOURCES);
export const ArtifactKindSchema = z.enum(ARTIFACT_KINDS);

export const ARTIFACT_LIMIT_REASONS = [
  "oversized",
  "binary",
  "content_limit",
  "count_limit",
] as const;
export type ArtifactLimitReason = (typeof ARTIFACT_LIMIT_REASONS)[number];
export const ArtifactLimitReasonSchema = z.enum(ARTIFACT_LIMIT_REASONS);

export interface WorkflowArtifactCollectionInfo {
  discovered: number;
  omitted: number;
  limit: number;
}

export interface WorkflowArtifactMetadata {
  path: string;
  kind: ArtifactKind;
  /** Stable revision identifier (sha256 when hashed, otherwise a size marker). */
  revision: string;
  sha256: string | null;
  bytes: number;
  /** True when display content was capped, omitted, or is binary. */
  truncated: boolean;
  binary: boolean;
  limitReason?: ArtifactLimitReason;
}

export interface WorkflowArtifactSnapshot extends WorkflowArtifactMetadata {
  source: "observed";
  /** Bounded, redacted text content; null when binary or unreadable. */
  content: string | null;
  contentChars: number;
  contentLimit: number;
  observedAt: string;
  /** Count-limit metadata when the collector had to omit files. */
  collection?: WorkflowArtifactCollectionInfo;
  /** True for views computed in memory (for example a Git diff), not file reads. */
  synthetic?: boolean;
  /** Observed Git branch/commit for synthetic diff views (read-only commands). */
  gitRef?: { branch: string | null; commit: string | null };
}

export const WorkflowArtifactCollectionInfoSchema = z
  .object({
    discovered: z.number().int().min(0).max(100_000),
    omitted: z.number().int().min(0).max(100_000),
    limit: z.number().int().min(1).max(ARTIFACT_LIMITS.maxArtifacts),
  })
  .strict();

export const WorkflowArtifactMetadataSchema = z
  .object({
    path: SafeRepoRelativePathSchema,
    kind: ArtifactKindSchema,
    revision: z.string().min(1).max(ARTIFACT_LIMITS.maxRevisionChars),
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    truncated: z.boolean(),
    binary: z.boolean(),
    limitReason: ArtifactLimitReasonSchema.optional(),
  })
  .strict();

export const WorkflowArtifactSnapshotSchema = z
  .object({
    path: SafeRepoRelativePathSchema,
    kind: ArtifactKindSchema,
    revision: z.string().min(1).max(ARTIFACT_LIMITS.maxRevisionChars),
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    truncated: z.boolean(),
    binary: z.boolean(),
    limitReason: ArtifactLimitReasonSchema.optional(),
    source: z.literal("observed"),
    content: z.string().max(ARTIFACT_LIMITS.maxDisplayChars).nullable(),
    contentChars: z.number().int().min(0).max(ARTIFACT_LIMITS.maxDisplayChars),
    contentLimit: z
      .number()
      .int()
      .min(1)
      .max(ARTIFACT_LIMITS.maxDisplayChars),
    observedAt: z.string().min(1).max(ARTIFACT_LIMITS.maxObservedAtChars),
    collection: WorkflowArtifactCollectionInfoSchema.optional(),
    synthetic: z.boolean().optional(),
    gitRef: z
      .object({
        branch: z.string().max(256).nullable(),
        commit: z.string().max(64).nullable(),
      })
      .strict()
      .optional(),
  })
  .strict();
