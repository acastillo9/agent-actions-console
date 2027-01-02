import { z } from "zod";
import { SafeRepoRelativePathSchema } from "./artifacts.js";
import { CHECKPOINT_LIMITS, CheckpointRepositorySchema } from "./checkpoint.js";

// ---------------------------------------------------------------------------
// Secure hosted publication contracts (Plan 2)
// ---------------------------------------------------------------------------

export const PUBLICATION_LIMITS = {
  maxDiffFiles: 500,
  maxDiffPreviewChars: 24_000,
  maxProtectedPaths: 200,
  maxIssues: 20,
  maxErrorMessageChars: 2_000,
  maxBaseRefChars: 256,
  maxBranchChars: 256,
  maxPrTitleChars: 200,
  maxPrBodyChars: 8_000,
  maxBundleBytes: CHECKPOINT_LIMITS.maxGitBundleBytes,
  maxCandidateCommits: 200,
  maxBundleTreeEntries: 20_000,
  maxPrListResults: 100,
  maxLeaseOwnerChars: 128,
} as const;

export const PUBLICATION_STATES = [
  "requested",
  "candidate_pending",
  "awaiting_approval",
  "approved",
  "uploading",
  "publishing",
  "pushed",
  "pr_created",
  "verified",
  "failed",
  "cancelled",
] as const;
export type PublicationState = (typeof PUBLICATION_STATES)[number];
export const PublicationStateSchema = z.enum(PUBLICATION_STATES);

export const TERMINAL_PUBLICATION_STATES: ReadonlySet<PublicationState> = new Set<PublicationState>([
  "verified",
  "failed",
  "cancelled",
]);

export const ACTIVE_PUBLICATION_STATES: ReadonlySet<PublicationState> = new Set<PublicationState>(
  PUBLICATION_STATES.filter((state) => !TERMINAL_PUBLICATION_STATES.has(state)),
);

export function isActivePublicationState(state: string): state is PublicationState {
  return ACTIVE_PUBLICATION_STATES.has(state as PublicationState);
}

export const PUBLICATION_FAILURE_CODES = [
  "publication_disabled",
  "publication_not_configured",
  "candidate_invalid",
  "candidate_dirty_tree",
  "candidate_branch_invalid",
  "candidate_base_invalid",
  "candidate_base_ref_invalid",
  "candidate_no_changes",
  "candidate_too_large",
  "candidate_limit",
  "candidate_repository_mismatch",
  "candidate_changed",
  "candidate_superseded",
  "candidate_unsafe_path",
  "candidate_symlink",
  "direct_base_push",
  "protected_path",
  "workflow_incomplete",
  "approval_missing",
  "approval_mismatch",
  "approval_consumed",
  "non_approval",
  "approval_declined",
  "approval_cancelled",
  "approval_expired",
  "run_not_active",
  "run_cancelled",
  "bundle_missing",
  "bundle_invalid",
  "bundle_corrupt",
  "bundle_too_large",
  "bundle_conflict",
  "base_unavailable",
  "base_ancestry_failed",
  "remote_conflict",
  "remote_head_advanced",
  "remote_unavailable",
  "push_failed",
  "pr_conflict",
  "pr_create_failed",
  "pr_verification_failed",
  "checkpoint_resume",
  "lease_expired",
  "timeout",
  "internal_error",
] as const;
export type PublicationFailureCode = (typeof PUBLICATION_FAILURE_CODES)[number];
export const PublicationFailureCodeSchema = z.enum(PUBLICATION_FAILURE_CODES);

export const PublicationFailureSchema = z
  .object({
    code: PublicationFailureCodeSchema,
    message: z.string().min(1).max(PUBLICATION_LIMITS.maxErrorMessageChars),
    retryable: z.boolean(),
  })
  .strict();
export interface PublicationFailure {
  code: PublicationFailureCode;
  message: string;
  retryable: boolean;
}

const timestampSchema = z.string().min(1).max(64);
const nullableBounded = (max: number) => z.string().max(max).nullable();
const hexShaSchema = z.string().regex(/^[0-9a-f]{7,64}$/, "sha must be lowercase hex");
const candidateHashSchema = z.string().regex(/^[0-9a-f]{64}$/, "hash must be lowercase hex");

export const PUBLICATION_DIFF_STATUSES = ["A", "M", "D", "T"] as const;
export type PublicationDiffStatus = (typeof PUBLICATION_DIFF_STATUSES)[number];
export const PublicationDiffStatusSchema = z.enum(PUBLICATION_DIFF_STATUSES);

export const PublicationDiffFileSchema = z
  .object({
    path: SafeRepoRelativePathSchema,
    status: PublicationDiffStatusSchema,
    additions: z.number().int().min(0).max(10_000_000).nullable(),
    deletions: z.number().int().min(0).max(10_000_000).nullable(),
  })
  .strict();
export interface PublicationDiffFile {
  path: string;
  status: PublicationDiffStatus;
  additions: number | null;
  deletions: number | null;
}

export const PublicationDiffSummarySchema = z
  .object({
    files: z.array(PublicationDiffFileSchema).max(PUBLICATION_LIMITS.maxDiffFiles),
    fileCount: z.number().int().min(0).max(PUBLICATION_LIMITS.maxDiffFiles),
    additions: z.number().int().min(0).max(10_000_000),
    deletions: z.number().int().min(0).max(10_000_000),
    preview: z.string().max(PUBLICATION_LIMITS.maxDiffPreviewChars),
    previewTruncated: z.boolean(),
  })
  .strict();
export interface PublicationDiffSummary {
  files: PublicationDiffFile[];
  fileCount: number;
  additions: number;
  deletions: number;
  preview: string;
  previewTruncated: boolean;
}

const fullShaSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const prNumberSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const prUrlSchema = z.string().max(1_024).url()
  .refine((value) => value.startsWith("https://"), "pull request URL must use https://");

export const PrFollowupTargetSchema = z
  .object({
    parentRunId: z.string().uuid(),
    publicationReceiptId: z.string().uuid(),
    prNumber: prNumberSchema,
    priorHeadSha: fullShaSchema,
    branch: z.string().max(PUBLICATION_LIMITS.maxBranchChars)
      .refine((branch) => !branch.startsWith("-") && isValidPublicationBranchName(branch)),
    baseRef: z.string().max(PUBLICATION_LIMITS.maxBaseRefChars)
      .refine((ref) => ref === ref.trim() && publicationBaseBranchName(ref) !== null),
    baseSha: fullShaSchema,
  })
  .strict()
  .refine(
    (target) => !isProtectedPublicationBranch(target.branch, publicationBaseBranchName(target.baseRef)),
    "Follow-up must target a feature branch",
  );
export type PrFollowupTarget = z.infer<typeof PrFollowupTargetSchema>;

export const PublicationCandidateSchema = z
  .object({
    schemaVersion: z.literal(1),
    runId: z.string().uuid(),
    repository: CheckpointRepositorySchema,
    baseRef: z.string().min(1).max(PUBLICATION_LIMITS.maxBaseRefChars),
    baseSha: hexShaSchema,
    branch: z
      .string()
      .min(1)
      .max(PUBLICATION_LIMITS.maxBranchChars)
      .regex(/^[A-Za-z0-9._/-]+$/, "branch contains unsafe characters"),
    headSha: hexShaSchema,
    cleanTree: z.boolean(),
    protectedPaths: z
      .array(SafeRepoRelativePathSchema)
      .max(PUBLICATION_LIMITS.maxProtectedPaths),
    diff: PublicationDiffSummarySchema,
    capturedAt: timestampSchema,
    followup: PrFollowupTargetSchema.optional(),
  })
  .strict()
  .refine(
    ({ followup, branch, baseRef, baseSha }) => followup === undefined || (
      followup.branch === branch && followup.baseRef === baseRef && followup.baseSha === baseSha
    ),
    "Candidate must preserve the follow-up branch and base",
  );
export interface PublicationCandidate {
  schemaVersion: 1;
  runId: string;
  repository: { owner: string; name: string; id: number };
  baseRef: string;
  baseSha: string;
  branch: string;
  headSha: string;
  cleanTree: boolean;
  protectedPaths: string[];
  diff: PublicationDiffSummary;
  capturedAt: string;
  followup?: PrFollowupTarget;
}

export const PublicationExternalRefSchema = z
  .object({
    kind: z.literal("jira"),
    key: z.string().regex(/^[A-Z][A-Z0-9_]{1,31}-\d{1,10}$/),
    url: z
      .string()
      .max(1_024)
      .url()
      .refine((value) => value.startsWith("https://"), "external URL must use https://")
      .nullable(),
  })
  .strict();
export interface PublicationExternalRef {
  kind: "jira";
  key: string;
  url: string | null;
}

export const PublicationApprovalBindingSchema = z
  .object({
    requestId: z.string().uuid(),
    candidateHash: candidateHashSchema,
    repository: CheckpointRepositorySchema,
    baseRef: z.string().min(1).max(PUBLICATION_LIMITS.maxBaseRefChars),
    baseSha: hexShaSchema,
    branch: z.string().min(1).max(PUBLICATION_LIMITS.maxBranchChars),
    headSha: hexShaSchema,
    approvalRecordId: z.string().uuid().nullable(),
    actorType: z.enum(["operator", "dev-token", "system", "runner"]).nullable(),
    actorId: nullableBounded(256),
    actorLogin: nullableBounded(100),
    actorRole: z.enum(["viewer", "operator", "approver", "admin"]).nullable(),
    approvedAt: timestampSchema,
    consumedAt: timestampSchema.nullable(),
  })
  .strict();
export interface PublicationApprovalBinding {
  requestId: string;
  candidateHash: string;
  repository: { owner: string; name: string; id: number };
  baseRef: string;
  baseSha: string;
  branch: string;
  headSha: string;
  approvalRecordId: string | null;
  actorType: "operator" | "dev-token" | "system" | "runner" | null;
  actorId: string | null;
  actorLogin: string | null;
  actorRole: "viewer" | "operator" | "approver" | "admin" | null;
  approvedAt: string;
  consumedAt: string | null;
}

export const VerifiedPublicationReceiptSchema = z
  .object({
    receiptId: z.string().uuid(),
    requestId: z.string().uuid(),
    runId: z.string().uuid(),
    repository: CheckpointRepositorySchema,
    baseRef: z.string().min(1).max(PUBLICATION_LIMITS.maxBaseRefChars),
    baseSha: hexShaSchema,
    branch: z.string().min(1).max(PUBLICATION_LIMITS.maxBranchChars),
    headSha: hexShaSchema,
    candidateHash: candidateHashSchema,
    idempotencyKey: candidateHashSchema,
    prNumber: prNumberSchema,
    prUrl: prUrlSchema,
    revision: z.number().int().positive().optional(),
    previousReceiptId: z.string().uuid().nullable().optional(),
    prState: z.literal("open"),
    verificationSource: z.literal("github_api"),
    verifiedAt: timestampSchema,
  })
  .strict()
  .refine(
    ({ revision, previousReceiptId, receiptId }) => (revision ?? 1) === 1
      ? previousReceiptId == null
      : previousReceiptId != null && previousReceiptId !== receiptId,
    "Only updated revisions must link a previous receipt",
  );
export interface VerifiedPublicationReceipt {
  receiptId: string;
  requestId: string;
  runId: string;
  repository: { owner: string; name: string; id: number };
  baseRef: string;
  baseSha: string;
  branch: string;
  headSha: string;
  candidateHash: string;
  idempotencyKey: string;
  prNumber: number;
  prUrl: string;
  revision?: number;
  previousReceiptId?: string | null;
  prState: "open";
  verificationSource: "github_api";
  verifiedAt: string;
}

/** Shared across all verified revisions of a PR, not per run or per head. */
export const MAX_CI_REPAIR_ROUNDS = 2;
export const PrFeedbackTriggerSchema = z.enum(["manual", "mention", "ci"]);
export type PrFeedbackTrigger = z.infer<typeof PrFeedbackTriggerSchema>;

export const PrFeedbackSnapshotSchema = z
  .object({
    receiptId: z.string().uuid(),
    prNumber: prNumberSchema,
    prUrl: prUrlSchema,
    revision: z.number().int().positive(),
    headSha: fullShaSchema,
    isCurrentRevision: z.boolean(),
    ciStatus: z.enum(["unknown", "pending", "passing", "failing"]),
    checkedAt: timestampSchema.nullable(),
    ciRepairEnabled: z.boolean(),
    ciRepairRounds: z.number().int().min(0).max(MAX_CI_REPAIR_ROUNDS),
    canIterate: z.boolean(),
    parentRunId: z.string().uuid().nullable(),
    trigger: PrFeedbackTriggerSchema.nullable(),
    activeChild: z.object({ runId: z.string().uuid(), trigger: PrFeedbackTriggerSchema }).strict().nullable(),
  })
  .strict();
export type PrFeedbackSnapshot = z.infer<typeof PrFeedbackSnapshotSchema>;

export const PublicationIssueSchema = z
  .object({
    code: PublicationFailureCodeSchema,
    message: z.string().min(1).max(PUBLICATION_LIMITS.maxErrorMessageChars),
  })
  .strict();
export interface PublicationIssue {
  code: PublicationFailureCode;
  message: string;
}

export const PublicationArtifactRefSchema = z
  .object({
    name: z.literal("candidate.bundle"),
    bytes: z.number().int().min(1).max(PUBLICATION_LIMITS.maxBundleBytes),
    sha256: candidateHashSchema,
  })
  .strict();
export interface PublicationArtifactRef {
  name: "candidate.bundle";
  bytes: number;
  sha256: string;
}

export const PublicationSnapshotSchema = z
  .object({
    requestId: z.string().uuid(),
    runId: z.string().uuid(),
    repository: CheckpointRepositorySchema,
    state: PublicationStateSchema,
    publishable: z.boolean(),
    issues: z.array(PublicationIssueSchema).max(PUBLICATION_LIMITS.maxIssues),
    candidate: PublicationCandidateSchema.nullable(),
    candidateHash: candidateHashSchema.nullable(),
    idempotencyKey: candidateHashSchema,
    approval: PublicationApprovalBindingSchema.nullable(),
    artifact: PublicationArtifactRefSchema.nullable(),
    receipt: VerifiedPublicationReceiptSchema.nullable(),
    failure: PublicationFailureSchema.nullable(),
    externalRef: PublicationExternalRefSchema.nullable(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .strict();
export interface PublicationSnapshot {
  requestId: string;
  runId: string;
  repository: { owner: string; name: string; id: number };
  state: PublicationState;
  publishable: boolean;
  issues: PublicationIssue[];
  candidate: PublicationCandidate | null;
  candidateHash: string | null;
  idempotencyKey: string;
  approval: PublicationApprovalBinding | null;
  artifact: PublicationArtifactRef | null;
  receipt: VerifiedPublicationReceipt | null;
  failure: PublicationFailure | null;
  externalRef: PublicationExternalRef | null;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Pure publication policy helpers shared by the runner, workspace, and publisher
// ---------------------------------------------------------------------------

export function isProtectedPublicationPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  return lower === ".github/workflows" || lower.startsWith(".github/workflows/");
}

export function isValidPublicationBranchName(branch: string): boolean {
  if (
    branch.length === 0 ||
    branch.length > PUBLICATION_LIMITS.maxBranchChars ||
    !/^[A-Za-z0-9._/-]+$/.test(branch) ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.includes("..") ||
    branch.includes("//") ||
    branch.endsWith(".lock") ||
    branch.endsWith(".lock/") ||
    branch.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..")
  ) {
    return false;
  }
  return true;
}

/** Returns the branch name for `refs/heads/<branch>` or a plain branch ref; null if not branch-like. */
export function publicationBaseBranchName(baseRef: string): string | null {
  const raw = baseRef.trim();
  const prefix = "refs/heads/";
  const branch = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
  if (!isValidPublicationBranchName(branch)) return null;
  // Tags, full commit SHAs, and arbitrary refs must not be silently treated as branches.
  if (raw.startsWith("refs/") && !raw.startsWith(prefix)) return null;
  if (/^[0-9a-f]{40}$/i.test(raw) || /^[0-9a-f]{64}$/i.test(raw)) return null;
  return branch;
}

export function normalizePublicationBaseRef(baseRef: string): string | null {
  const branch = publicationBaseBranchName(baseRef);
  return branch === null ? null : `refs/heads/${branch}`;
}

export function isProtectedPublicationBranch(branch: string, baseBranch: string | null): boolean {
  const lower = branch.toLowerCase();
  if (lower === "main" || lower === "master") return true;
  if (baseBranch !== null && lower === baseBranch.toLowerCase()) return true;
  return false;
}

export function publicationDiffBaseSha(candidate: PublicationCandidate): string {
  return candidate.followup?.priorHeadSha ?? candidate.baseSha;
}

/**
 * Deterministic canonical representation used for candidate hashing. Preview
 * text and capture timestamps are deliberately excluded so redaction/truncation
 * cannot change candidate identity.
 */
export function publicationCandidateCanonicalString(candidate: PublicationCandidate): string {
  const files = [...candidate.diff.files]
    .map((file) => ({
      additions: file.additions,
      deletions: file.deletions,
      path: file.path,
      status: file.status,
    }))
    .sort((left, right) => left.path.localeCompare(right.path) || left.status.localeCompare(right.status));
  const protectedPaths = [...candidate.protectedPaths].sort();
  const { followup } = candidate;
  return JSON.stringify({
    schemaVersion: candidate.schemaVersion,
    runId: candidate.runId,
    repository: {
      id: candidate.repository.id,
      name: candidate.repository.name,
      owner: candidate.repository.owner,
    },
    baseRef: candidate.baseRef,
    baseSha: candidate.baseSha,
    branch: candidate.branch,
    headSha: candidate.headSha,
    cleanTree: candidate.cleanTree,
    protectedPaths,
    diff: {
      files,
      fileCount: candidate.diff.fileCount,
      additions: candidate.diff.additions,
      deletions: candidate.diff.deletions,
    },
    followup: followup === undefined ? undefined : {
      parentRunId: followup.parentRunId,
      publicationReceiptId: followup.publicationReceiptId,
      prNumber: followup.prNumber,
      priorHeadSha: followup.priorHeadSha,
      branch: followup.branch,
      baseRef: followup.baseRef,
      baseSha: followup.baseSha,
    },
  });
}

export const PUBLICATION_MODES = ["disabled", "local", "hosted"] as const;
export type PublicationMode = (typeof PUBLICATION_MODES)[number];

export const PublicationPolicySchema = z
  .object({
    hosted: z.boolean(),
    publishAvailable: z.boolean(),
    completionRequiresPublication: z.boolean(),
    reason: z.string().max(500).nullable(),
    followup: PrFollowupTargetSchema.optional(),
    resumeBaseRef: z.string().max(PUBLICATION_LIMITS.maxBaseRefChars)
      .refine((ref) => normalizePublicationBaseRef(ref) === ref).optional(),
  })
  .strict()
  .refine(({ followup, resumeBaseRef }) => !followup || !resumeBaseRef, "A resume cannot authorize a PR update");
export interface PublicationPolicy {
  hosted: boolean;
  publishAvailable: boolean;
  completionRequiresPublication: boolean;
  reason: string | null;
  followup?: PrFollowupTarget;
  /** Original PR target supplied by the host. Resume checkout stays pinned to the checkpoint SHA. */
  resumeBaseRef?: string;
}

export const RUNNER_PUBLICATION_ACTIONS = ["none", "upload_bundle"] as const;
export type RunnerPublicationAction = (typeof RUNNER_PUBLICATION_ACTIONS)[number];

export const RunnerPublicationUpdateSchema = z
  .object({
    requestId: z.string().uuid().nullable(),
    candidateHash: candidateHashSchema.nullable(),
    state: PublicationStateSchema.nullable(),
    action: z.enum(RUNNER_PUBLICATION_ACTIONS),
    failure: PublicationFailureSchema.nullable(),
    receipt: VerifiedPublicationReceiptSchema.nullable(),
  })
  .strict();
export interface RunnerPublicationUpdate {
  requestId: string | null;
  candidateHash: string | null;
  state: PublicationState | null;
  action: RunnerPublicationAction;
  failure: PublicationFailure | null;
  receipt: VerifiedPublicationReceipt | null;
}

export const RunnerPublicationCandidateSubmissionSchema = z
  .object({
    toolCallId: z.string().min(1).max(256).nullable().optional(),
    candidate: PublicationCandidateSchema.optional(),
    failure: PublicationFailureSchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      (value.candidate !== undefined) !== (value.failure !== undefined),
    "Provide exactly one of candidate or failure",
  );
export interface RunnerPublicationCandidateSubmission {
  toolCallId?: string | null;
  candidate?: PublicationCandidate;
  failure?: PublicationFailure;
}

export const PublicationBundleUploadSchema = z
  .object({
    candidate: PublicationCandidateSchema,
    bundle: z
      .object({
        bytes: z.number().int().min(1).max(PUBLICATION_LIMITS.maxBundleBytes),
        sha256: candidateHashSchema,
        data: z.string().min(1),
      })
      .strict(),
  })
  .strict();
export interface PublicationBundleUpload {
  candidate: PublicationCandidate;
  bundle: { bytes: number; sha256: string; data: string };
}

export const PublicationRunnerFailureSchema = z
  .object({
    code: PublicationFailureCodeSchema,
    message: z.string().min(1).max(PUBLICATION_LIMITS.maxErrorMessageChars),
    retryable: z.boolean(),
  })
  .strict();
export interface PublicationRunnerFailure {
  code: PublicationFailureCode;
  message: string;
  retryable: boolean;
}

export const PublicationPrTemplateMetadataSchema = z
  .object({
    runId: z.string().uuid(),
    requestId: z.string().uuid(),
    candidateHash: candidateHashSchema,
    baseRef: z.string().min(1).max(PUBLICATION_LIMITS.maxBaseRefChars),
    baseSha: hexShaSchema,
    branch: z.string().min(1).max(PUBLICATION_LIMITS.maxBranchChars),
    headSha: hexShaSchema,
    externalRef: PublicationExternalRefSchema.nullable(),
  })
  .strict();
export type PublicationPrTemplateMetadata = z.infer<typeof PublicationPrTemplateMetadataSchema>;

/** Fixed, bounded PR template (never includes raw agent text or tokens). */
export function buildPublicationPrTemplate(input: PublicationPrTemplateMetadata): {
  title: string;
  body: string;
} {
  const title = `[agent-actions-console] Publish ${input.branch} (${input.requestId.slice(0, 8)})`
    .slice(0, PUBLICATION_LIMITS.maxPrTitleChars);
  const lines = [
    "## Agent Actions Console publication",
    "",
    "This pull request was created by the fixed control-plane publisher after an",
    "authorized human approved an exact committed candidate.",
    "",
    `- Run: \`${input.runId}\``,
    `- Publication request: \`${input.requestId}\``,
    `- Candidate hash: \`${input.candidateHash}\``,
    `- Base: \`${input.baseRef}\` @ \`${input.baseSha}\``,
    `- Head: \`${input.branch}\` @ \`${input.headSha}\``,
    "- Verification: pending independent host verification by the control plane.",
  ];
  if (input.externalRef !== null) {
    const ref = input.externalRef;
    lines.push(
      ref.url !== null && ref.url.startsWith("https://")
        ? `- External reference: [${ref.key}](${ref.url})`
        : `- External reference: \`${ref.key}\``,
    );
  }
  lines.push(
    "",
    "Auto-merge and agent-side repository writes are disabled for this workflow.",
  );
  return {
    title,
    body: lines.join("\n").slice(0, PUBLICATION_LIMITS.maxPrBodyChars),
  };
}
