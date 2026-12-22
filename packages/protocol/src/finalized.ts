import { z } from "zod";
import { VerifiedPublicationReceiptSchema, type VerifiedPublicationReceipt } from "./publication.js";

export const RELAY_LIMITS = {
  /** Maximum WebSocket frame accepted on relay sockets. */
  maxFrameBytes: 2 * 1024 * 1024,
  maxObjectiveChars: 16_000,
  maxRefChars: 512,
  maxSummaryChars: 8_000,
  maxErrorChars: 2_000,
  maxArtifacts: 64,
  maxArtifactPathChars: 512,
  maxArtifactNameChars: 200,
  maxBranchChars: 256,
  maxPrUrlChars: 1_024,
  maxCommandsPerReconnect: 100,
} as const;

export const RUN_FINAL_STATUSES = ["completed", "failed", "cancelled", "checkpointed"] as const;
export type RunFinalStatus = (typeof RUN_FINAL_STATUSES)[number];

export interface RunArtifactRef {
  name: string;
  path: string;
  bytes: number;
  sha256: string;
}

export interface RunPullRequestRef {
  url: string;
  number?: number;
  /** Distinguishes host/GitHub-verified receipts from agent-reported URLs. */
  verified?: boolean;
  source?: "reported" | "verified";
  receiptId?: string;
}

export interface RunFinalizedPayload {
  status: RunFinalStatus;
  reason: string;
  summary: string | null;
  branch: string | null;
  /** Optional observed final commit SHA (never implies a push on its own). */
  commit?: string | null;
  pullRequest: RunPullRequestRef | null;
  artifacts: RunArtifactRef[];
  error: string | null;
  messageCount?: number;
  sessionId?: string | null;
  /** Explicit finish decision retained for downstream Jira/publication mapping. */
  finishOption?: "push_pr" | "keep_branch" | "merge_local" | null;
  /** Host/GitHub-verified publication receipt; null/absent for non-publishing finishes. */
  publicationReceipt?: VerifiedPublicationReceipt | null;
}

const safeRelativeArtifactPath = z
  .string()
  .min(1)
  .max(RELAY_LIMITS.maxArtifactPathChars)
  .refine((value) => {
    if (value.includes("\\") || value.includes("\0") || value.startsWith("/")) return false;
    if (/^[A-Za-z]:/.test(value)) return false;
    return !value.split("/").some((segment) => segment === "" || segment === "." || segment === "..");
  }, "path must be a safe relative path");

export const RunArtifactRefSchema = z
  .object({
    name: z.string().min(1).max(RELAY_LIMITS.maxArtifactNameChars),
    path: safeRelativeArtifactPath,
    bytes: z.number().int().min(0),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export const RunFinalizedPayloadSchema = z
  .object({
    status: z.enum(RUN_FINAL_STATUSES),
    reason: z.string().min(1).max(128),
    summary: z.string().max(RELAY_LIMITS.maxSummaryChars).nullable(),
    branch: z.string().max(RELAY_LIMITS.maxBranchChars).nullable(),
    commit: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/)
      .nullable()
      .optional(),
    pullRequest: z
      .object({
        url: z
          .string()
          .max(RELAY_LIMITS.maxPrUrlChars)
          .url()
          .refine((value) => value.startsWith("https://"), "pull request URL must use https://"),
        number: z.number().int().positive().optional(),
        verified: z.boolean().optional(),
        source: z.enum(["reported", "verified"]).optional(),
        receiptId: z.string().uuid().optional(),
      })
      .strict()
      .nullable(),
    artifacts: z.array(RunArtifactRefSchema).max(RELAY_LIMITS.maxArtifacts),
    error: z.string().max(RELAY_LIMITS.maxErrorChars).nullable(),
    messageCount: z.number().int().min(0).optional(),
    sessionId: z.string().max(256).nullable().optional(),
    finishOption: z.enum(["push_pr", "keep_branch", "merge_local"]).nullable().optional(),
    publicationReceipt: VerifiedPublicationReceiptSchema.nullable().optional(),
  })
  .strict();
