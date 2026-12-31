import { z } from "zod";
import {
  ARTIFACT_LIMITS,
  EvidenceSourceSchema,
  SafeRepoRelativePathSchema,
  WorkflowArtifactMetadataSchema,
  type EvidenceSource,
  type WorkflowArtifactMetadata,
} from "./artifacts.js";
import type { ExecutionMode } from "./relay.js";
import type { RunPullRequestRef } from "./finalized.js";

// ---------------------------------------------------------------------------
// Evidence sources and workflow phases. Phases and their evidence are kept
// strictly separate from run/transport states (queued/running/completed/...).
// ---------------------------------------------------------------------------

export const WORKFLOW_PIPELINE_PHASES = [
  "brainstorming",
  "design_review",
  "planning",
  "plan_review",
  "execution",
  "review",
  "finishing",
  "complete",
] as const;
export type WorkflowPipelinePhase = (typeof WORKFLOW_PIPELINE_PHASES)[number];

export const WORKFLOW_SPECIAL_PHASES = ["blocked", "unknown"] as const;
export type WorkflowSpecialPhase = (typeof WORKFLOW_SPECIAL_PHASES)[number];

export const WORKFLOW_PHASES = [
  ...WORKFLOW_PIPELINE_PHASES,
  ...WORKFLOW_SPECIAL_PHASES,
] as const;
export type WorkflowPhase = (typeof WORKFLOW_PHASES)[number];

export const WORKFLOW_PHASE_STATUSES = [
  "pending",
  "active",
  "waiting_for_approval",
  "completed",
  "blocked",
  "unknown",
] as const;
export type WorkflowPhaseStatus = (typeof WORKFLOW_PHASE_STATUSES)[number];

export const APPROVAL_KINDS = ["design", "plan", "finish", "security_sensitive"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export const APPROVAL_OUTCOMES = [
  "pending",
  "approved",
  "declined",
  "answered",
  "cancelled",
  "expired",
  "error",
  "unknown",
] as const;
export type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number];

export const APPROVAL_DIALOG_METHODS = ["select", "confirm", "input", "editor"] as const;
export type ApprovalDialogMethod = (typeof APPROVAL_DIALOG_METHODS)[number];

export const VERIFICATION_OUTCOMES = ["passed", "failed", "unknown"] as const;
export type VerificationOutcome = (typeof VERIFICATION_OUTCOMES)[number];

export const TASK_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "parked",
  "deferred",
  "unknown",
] as const;
export type WorkflowTaskStatus = (typeof TASK_STATUSES)[number];

export const FINDING_STATUSES = ["open", "resolved", "parked", "deferred", "ruled", "unknown"] as const;
export type WorkflowFindingStatus = (typeof FINDING_STATUSES)[number];

export const FINDING_SEVERITIES = ["critical", "important", "minor", "unknown"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const FINISH_OPTION_IDS = ["push_pr", "keep_branch", "merge_local"] as const;
export type FinishOptionId = (typeof FINISH_OPTION_IDS)[number];

export const WORKFLOW_LIMITS = {
  maxSummaryChars: 1_200,
  maxTasks: 100,
  maxTasksPerPlan: 100,
  maxFindings: 100,
  maxVerifications: 100,
  maxApprovals: 50,
  maxChoices: 8,
  maxChoiceChars: 120,
  maxCommandChars: 500,
  maxSuiteChars: 200,
  maxEvidenceChars: 1_200,
  maxNotes: 20,
  maxConflicts: 50,
  maxConflictSummaryChars: 500,
  maxBranchChars: 256,
  maxCommitChars: 64,
  maxPullRequestUrlChars: 1_024,
  maxToolCallIdChars: 256,
  maxReasonChars: 500,
  maxDialogFields: 1_000,
  maxFinishOptions: 4,
} as const;

export const WorkflowPhaseSchema = z.enum(WORKFLOW_PHASES);
export const WorkflowPipelinePhaseSchema = z.enum(WORKFLOW_PIPELINE_PHASES);
export const WorkflowPhaseStatusSchema = z.enum(WORKFLOW_PHASE_STATUSES);
export const ApprovalKindSchema = z.enum(APPROVAL_KINDS);
export const ApprovalOutcomeSchema = z.enum(APPROVAL_OUTCOMES);
export const ApprovalDialogMethodSchema = z.enum(APPROVAL_DIALOG_METHODS);
export const VerificationOutcomeSchema = z.enum(VERIFICATION_OUTCOMES);
export const WorkflowTaskStatusSchema = z.enum(TASK_STATUSES);
export const WorkflowFindingStatusSchema = z.enum(FINDING_STATUSES);
export const FindingSeveritySchema = z.enum(FINDING_SEVERITIES);
export const FinishOptionIdSchema = z.enum(FINISH_OPTION_IDS);

const boundedText = (max: number) => z.string().max(max);
const timestampSchema = z.string().min(1).max(64);
const positiveInt = (max = Number.MAX_SAFE_INTEGER) =>
  z.number().int().min(0).max(max);

// ---------------------------------------------------------------------------
// Projection contracts
// ---------------------------------------------------------------------------

export const WorkflowPhaseProjectionSchema = z
  .object({
    phase: WorkflowPhaseSchema,
    status: WorkflowPhaseStatusSchema,
    summary: boundedText(WORKFLOW_LIMITS.maxSummaryChars).nullable(),
    source: EvidenceSourceSchema,
    artifactPath: SafeRepoRelativePathSchema.optional(),
    sourceEventSequence: positiveInt().optional(),
    sourceToolCallId: z.string().min(1).max(WORKFLOW_LIMITS.maxToolCallIdChars).optional(),
    updatedAt: timestampSchema,
  })
  .strict();
export interface WorkflowPhaseProjection {
  phase: WorkflowPhase;
  status: WorkflowPhaseStatus;
  summary: string | null;
  source: EvidenceSource;
  artifactPath?: string;
  sourceEventSequence?: number;
  sourceToolCallId?: string;
  updatedAt: string;
}

export const ApprovalChoiceSchema = z
  .object({
    label: z.string().min(1).max(WORKFLOW_LIMITS.maxChoiceChars),
    approved: z.boolean(),
  })
  .strict();
export interface ApprovalChoice {
  label: string;
  approved: boolean;
}

export const WorkflowApprovalProjectionSchema = z
  .object({
    id: z.string().min(1).max(256),
    kind: ApprovalKindSchema,
    status: ApprovalOutcomeSchema,
    summary: boundedText(WORKFLOW_LIMITS.maxSummaryChars),
    source: EvidenceSourceSchema,
    artifactPath: SafeRepoRelativePathSchema.optional(),
    choices: z.array(ApprovalChoiceSchema).max(WORKFLOW_LIMITS.maxChoices),
    selectedChoice: z.string().max(WORKFLOW_LIMITS.maxChoiceChars).nullable(),
    approved: z.boolean().nullable(),
    toolCallId: z.string().min(1).max(WORKFLOW_LIMITS.maxToolCallIdChars).optional(),
    dialogRequestId: z.string().min(1).max(128).optional(),
    sourceEventSequence: positiveInt().optional(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .strict();
export interface WorkflowApprovalProjection {
  id: string;
  kind: ApprovalKind;
  status: ApprovalOutcome;
  summary: string;
  source: EvidenceSource;
  artifactPath?: string;
  choices: ApprovalChoice[];
  selectedChoice: string | null;
  approved: boolean | null;
  toolCallId?: string;
  dialogRequestId?: string;
  sourceEventSequence?: number;
  createdAt: string;
  updatedAt: string;
}

export const WorkflowTaskSchema = z
  .object({
    id: z.string().min(1).max(512),
    taskNumber: z.number().int().min(0).max(100_000).optional(),
    title: z.string().min(1).max(WORKFLOW_LIMITS.maxSummaryChars),
    status: WorkflowTaskStatusSchema,
    source: EvidenceSourceSchema,
    artifactPath: SafeRepoRelativePathSchema.optional(),
    line: z.number().int().min(1).max(1_000_000).optional(),
    checked: z.boolean().nullable().optional(),
    evidence: boundedText(WORKFLOW_LIMITS.maxEvidenceChars).nullable().optional(),
  })
  .strict();
export interface WorkflowTask {
  id: string;
  taskNumber?: number;
  title: string;
  status: WorkflowTaskStatus;
  source: EvidenceSource;
  artifactPath?: string;
  line?: number;
  checked?: boolean | null;
  evidence?: string | null;
}

export const WorkflowFindingSchema = z
  .object({
    id: z.string().min(1).max(512),
    summary: z.string().min(1).max(WORKFLOW_LIMITS.maxSummaryChars),
    status: WorkflowFindingStatusSchema,
    severity: FindingSeveritySchema.optional(),
    source: EvidenceSourceSchema,
    artifactPath: SafeRepoRelativePathSchema.optional(),
    line: z.number().int().min(1).max(1_000_000).optional(),
  })
  .strict();
export interface WorkflowFinding {
  id: string;
  summary: string;
  status: WorkflowFindingStatus;
  severity?: FindingSeverity;
  source: EvidenceSource;
  artifactPath?: string;
  line?: number;
}

export const WorkflowVerificationSchema = z
  .object({
    id: z.string().min(1).max(512),
    command: z.string().min(1).max(WORKFLOW_LIMITS.maxCommandChars),
    suite: z.string().max(WORKFLOW_LIMITS.maxSuiteChars).nullable(),
    outcome: VerificationOutcomeSchema,
    evidence: boundedText(WORKFLOW_LIMITS.maxEvidenceChars),
    source: EvidenceSourceSchema,
    independentlyVerified: z.boolean(),
    artifactPath: SafeRepoRelativePathSchema.optional(),
    timestamp: timestampSchema,
  })
  .strict();
export interface WorkflowVerification {
  id: string;
  command: string;
  suite: string | null;
  outcome: VerificationOutcome;
  evidence: string;
  source: EvidenceSource;
  independentlyVerified: boolean;
  artifactPath?: string;
  timestamp: string;
}

// Only ignore a simple test database assignment. Other environment variables,
// arguments, and even file name case can change which tests run.
const TEST_DATABASE_PREFIX =
  /^(?:env[ \t]+)?TEST_DATABASE_URL=(?:'[^'\r\n]+'|"[^"`\\()\r\n]+"|[^\s'"`\\;&|()<>]+)[ \t]+(?=[\w./-]+(?:[ \t]|$))/;

export function normalizeVerificationCommand(command: string): string {
  return command.trim().replace(TEST_DATABASE_PREFIX, "");
}

export function verificationKey(command: string, suite: string | null): string {
  return JSON.stringify([normalizeVerificationCommand(command), (suite ?? "").trim().toLowerCase()]);
}

export const WorkflowExecutionProjectionSchema = z
  .object({
    selectedMode: z.enum(["inline", "subagent"]),
    source: EvidenceSourceSchema,
    subagentAvailable: z.boolean(),
    taskToolAvailable: z.boolean(),
    notes: z.array(boundedText(WORKFLOW_LIMITS.maxEvidenceChars)).max(WORKFLOW_LIMITS.maxNotes),
  })
  .strict();
export interface WorkflowExecutionProjection {
  selectedMode: ExecutionMode;
  source: EvidenceSource;
  subagentAvailable: boolean;
  taskToolAvailable: boolean;
  notes: string[];
}

export const FinishOptionSchema = z
  .object({
    id: FinishOptionIdSchema,
    label: z.string().min(1).max(200),
    available: z.boolean(),
    reason: boundedText(WORKFLOW_LIMITS.maxReasonChars).optional(),
  })
  .strict();
export interface FinishOption {
  id: FinishOptionId;
  label: string;
  available: boolean;
  reason?: string;
}

export const RunPullRequestProjectionSchema = z
  .object({
    url: z
      .string()
      .max(WORKFLOW_LIMITS.maxPullRequestUrlChars)
      .url()
      .refine((value) => value.startsWith("https://"), "pull request URL must use https://"),
    number: z.number().int().positive().optional(),
    verified: z.boolean().optional(),
    source: z.enum(["reported", "verified"]).optional(),
    receiptId: z.string().uuid().optional(),
  })
  .strict();

export const WorkflowFinishProjectionSchema = z
  .object({
    environment: z.enum(["local", "detached_ci"]),
    options: z.array(FinishOptionSchema).max(WORKFLOW_LIMITS.maxFinishOptions),
    selectedOption: FinishOptionIdSchema.nullable(),
    selectedChoice: z.string().max(WORKFLOW_LIMITS.maxChoiceChars).nullable(),
    source: EvidenceSourceSchema,
    approved: z.boolean().nullable(),
    branch: z.string().max(WORKFLOW_LIMITS.maxBranchChars).nullable(),
    commit: z.string().max(WORKFLOW_LIMITS.maxCommitChars).nullable(),
    pullRequest: RunPullRequestProjectionSchema.nullable(),
    parked: z.array(boundedText(WORKFLOW_LIMITS.maxSummaryChars)).max(WORKFLOW_LIMITS.maxFindings),
    deferred: z.array(boundedText(WORKFLOW_LIMITS.maxSummaryChars)).max(WORKFLOW_LIMITS.maxFindings),
    updatedAt: timestampSchema,
  })
  .strict();
export interface WorkflowFinishProjection {
  environment: "local" | "detached_ci";
  options: FinishOption[];
  selectedOption: FinishOptionId | null;
  selectedChoice: string | null;
  source: EvidenceSource;
  approved: boolean | null;
  branch: string | null;
  commit: string | null;
  pullRequest: RunPullRequestRef | null;
  parked: string[];
  deferred: string[];
  updatedAt: string;
}

export const WorkflowCapabilitiesSchema = z
  .object({
    detachedCi: z.boolean(),
    finishPublishEnabled: z.boolean(),
    executionMode: z.enum(["inline", "subagent"]),
    companionConfigured: z.boolean(),
    subagentAvailable: z.boolean(),
    taskToolAvailable: z.boolean(),
  })
  .strict();
export interface WorkflowCapabilities {
  detachedCi: boolean;
  finishPublishEnabled: boolean;
  executionMode: ExecutionMode;
  companionConfigured: boolean;
  subagentAvailable: boolean;
  taskToolAvailable: boolean;
}

export const WorkflowArtifactLimitSchema = z
  .object({
    discovered: z.number().int().min(0).max(100_000),
    omitted: z.number().int().min(0).max(100_000),
    limit: z.number().int().min(1).max(ARTIFACT_LIMITS.maxArtifacts),
  })
  .strict();

export const WorkflowConflictSchema = z
  .object({
    id: z.string().min(1).max(512),
    summary: boundedText(WORKFLOW_LIMITS.maxConflictSummaryChars),
    sourceSequences: z.array(z.number().int().min(0)).max(20),
  })
  .strict();
export interface WorkflowConflict {
  id: string;
  summary: string;
  sourceSequences: number[];
}

export const WorkflowProjectionSnapshotSchema = z
  .object({
    schemaVersion: z.literal(1),
    currentPhase: WorkflowPhaseSchema,
    currentPhaseSource: EvidenceSourceSchema,
    phases: z.array(WorkflowPhaseProjectionSchema).max(WORKFLOW_PHASES.length),
    approvals: z.array(WorkflowApprovalProjectionSchema).max(WORKFLOW_LIMITS.maxApprovals),
    tasks: z.array(WorkflowTaskSchema).max(WORKFLOW_LIMITS.maxTasks),
    findings: z.array(WorkflowFindingSchema).max(WORKFLOW_LIMITS.maxFindings),
    verifications: z
      .array(WorkflowVerificationSchema)
      .max(WORKFLOW_LIMITS.maxVerifications),
    artifacts: z.array(WorkflowArtifactMetadataSchema).max(ARTIFACT_LIMITS.maxArtifacts),
    artifactLimit: WorkflowArtifactLimitSchema.nullable(),
    execution: WorkflowExecutionProjectionSchema,
    finish: WorkflowFinishProjectionSchema,
    capabilities: WorkflowCapabilitiesSchema,
    conflicts: z.array(WorkflowConflictSchema).max(WORKFLOW_LIMITS.maxConflicts),
    notes: z.array(boundedText(WORKFLOW_LIMITS.maxEvidenceChars)).max(WORKFLOW_LIMITS.maxNotes),
    updatedAt: timestampSchema,
  })
  .strict();
export interface WorkflowProjectionSnapshot {
  schemaVersion: 1;
  currentPhase: WorkflowPhase;
  currentPhaseSource: EvidenceSource;
  phases: WorkflowPhaseProjection[];
  approvals: WorkflowApprovalProjection[];
  tasks: WorkflowTask[];
  findings: WorkflowFinding[];
  verifications: WorkflowVerification[];
  artifacts: WorkflowArtifactMetadata[];
  artifactLimit: { discovered: number; omitted: number; limit: number } | null;
  execution: WorkflowExecutionProjection;
  finish: WorkflowFinishProjection;
  capabilities: WorkflowCapabilities;
  conflicts: WorkflowConflict[];
  notes: string[];
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Durable report events derived from companion tools / observed Pi tools
// ---------------------------------------------------------------------------

export const PhaseReportRecordSchema = z
  .object({
    reportType: z.literal("phase"),
    source: z.enum(["reported", "observed"]),
    toolCallId: z.string().min(1).max(WORKFLOW_LIMITS.maxToolCallIdChars),
    phase: WorkflowPhaseSchema,
    phaseStatus: WorkflowPhaseStatusSchema,
    summary: boundedText(WORKFLOW_LIMITS.maxSummaryChars).nullable(),
    artifactPath: SafeRepoRelativePathSchema.optional(),
    pullRequestUrl: z
      .string()
      .max(WORKFLOW_LIMITS.maxPullRequestUrlChars)
      .url()
      .refine((value) => value.startsWith("https://"), "pull request URL must use https://")
      .nullable()
      .optional(),
    branch: z.string().max(WORKFLOW_LIMITS.maxBranchChars).nullable().optional(),
    commit: z.string().max(WORKFLOW_LIMITS.maxCommitChars).nullable().optional(),
  })
  .strict();
export interface PhaseReportRecord {
  reportType: "phase";
  source: "reported" | "observed";
  toolCallId: string;
  phase: WorkflowPhase;
  phaseStatus: WorkflowPhaseStatus;
  summary: string | null;
  artifactPath?: string;
  pullRequestUrl?: string | null;
  branch?: string | null;
  commit?: string | null;
}

export const ApprovalReportRecordSchema = z
  .object({
    reportType: z.literal("approval"),
    source: z.literal("reported"),
    toolCallId: z.string().min(1).max(WORKFLOW_LIMITS.maxToolCallIdChars),
    approvalId: z.string().min(1).max(256),
    approvalKind: ApprovalKindSchema,
    summary: boundedText(WORKFLOW_LIMITS.maxSummaryChars),
    artifactPath: SafeRepoRelativePathSchema.optional(),
    choices: z.array(ApprovalChoiceSchema).max(WORKFLOW_LIMITS.maxChoices),
    expectedDialog: ApprovalDialogMethodSchema.optional(),
    outcome: ApprovalOutcomeSchema.nullable(),
    selectedChoice: z.string().max(WORKFLOW_LIMITS.maxChoiceChars).nullable(),
    approved: z.boolean().nullable(),
    timedOut: z.boolean().optional(),
  })
  .strict();
export interface ApprovalReportRecord {
  reportType: "approval";
  source: "reported";
  toolCallId: string;
  approvalId: string;
  approvalKind: ApprovalKind;
  summary: string;
  artifactPath?: string;
  choices: ApprovalChoice[];
  expectedDialog?: ApprovalDialogMethod;
  outcome: ApprovalOutcome | null;
  selectedChoice: string | null;
  approved: boolean | null;
  timedOut?: boolean;
}

export const VerificationReportRecordSchema = z
  .object({
    reportType: z.literal("verification"),
    source: EvidenceSourceSchema,
    toolCallId: z.string().min(1).max(WORKFLOW_LIMITS.maxToolCallIdChars),
    command: z.string().min(1).max(WORKFLOW_LIMITS.maxCommandChars),
    suite: z.string().max(WORKFLOW_LIMITS.maxSuiteChars).nullable(),
    outcome: VerificationOutcomeSchema,
    evidence: boundedText(WORKFLOW_LIMITS.maxEvidenceChars),
    artifactPath: SafeRepoRelativePathSchema.optional(),
    independentlyVerified: z.boolean(),
  })
  .strict();
export interface VerificationReportRecord {
  reportType: "verification";
  source: "reported" | "observed" | "inferred" | "unknown";
  toolCallId: string;
  command: string;
  suite: string | null;
  outcome: VerificationOutcome;
  evidence: string;
  artifactPath?: string;
  independentlyVerified: boolean;
}

export const TodoTaskItemSchema = z
  .object({
    id: z.string().min(1).max(128),
    title: z.string().min(1).max(WORKFLOW_LIMITS.maxSummaryChars),
    status: WorkflowTaskStatusSchema,
    evidence: boundedText(WORKFLOW_LIMITS.maxEvidenceChars).nullable().optional(),
    artifactPath: SafeRepoRelativePathSchema.optional(),
  })
  .strict();
export interface TodoTaskItem {
  id: string;
  title: string;
  status: WorkflowTaskStatus;
  evidence?: string | null;
  artifactPath?: string;
}

export const TasksReportRecordSchema = z
  .object({
    reportType: z.literal("tasks"),
    source: z.literal("reported"),
    toolCallId: z.string().min(1).max(WORKFLOW_LIMITS.maxToolCallIdChars),
    tasks: z.array(TodoTaskItemSchema).max(WORKFLOW_LIMITS.maxTasks),
  })
  .strict();
export interface TasksReportRecord {
  reportType: "tasks";
  source: "reported";
  toolCallId: string;
  tasks: TodoTaskItem[];
}

export const WorkflowReportPayloadSchema = z.discriminatedUnion("reportType", [
  PhaseReportRecordSchema,
  ApprovalReportRecordSchema,
  VerificationReportRecordSchema,
  TasksReportRecordSchema,
]);
export type WorkflowReportPayload =
  | PhaseReportRecord
  | ApprovalReportRecord
  | VerificationReportRecord
  | TasksReportRecord;

// ---------------------------------------------------------------------------
// Companion tool argument / result contracts (bridge validates before emitting)
// ---------------------------------------------------------------------------

export const CompanionPhaseToolArgsSchema = z
  .object({
    phase: WorkflowPhaseSchema,
    status: WorkflowPhaseStatusSchema,
    summary: z.string().max(WORKFLOW_LIMITS.maxSummaryChars).optional(),
    artifactPath: SafeRepoRelativePathSchema.optional(),
    pullRequestUrl: z
      .string()
      .max(WORKFLOW_LIMITS.maxPullRequestUrlChars)
      .url()
      .refine((value) => value.startsWith("https://"), "pull request URL must use https://")
      .optional(),
    branch: z.string().max(WORKFLOW_LIMITS.maxBranchChars).optional(),
    commit: z.string().max(WORKFLOW_LIMITS.maxCommitChars).optional(),
  })
  .strict();
export type CompanionPhaseToolArgs = z.infer<typeof CompanionPhaseToolArgsSchema>;

export const CompanionApprovalChoiceSchema = z
  .object({
    label: z.string().min(1).max(WORKFLOW_LIMITS.maxChoiceChars),
    approved: z.boolean().optional(),
  })
  .strict();

export const CompanionApprovalToolArgsSchema = z
  .object({
    kind: ApprovalKindSchema,
    summary: z.string().min(1).max(WORKFLOW_LIMITS.maxSummaryChars),
    artifactPath: SafeRepoRelativePathSchema.optional(),
    choices: z
      .array(CompanionApprovalChoiceSchema)
      .min(1)
      .max(WORKFLOW_LIMITS.maxChoices)
      .optional(),
    dialog: ApprovalDialogMethodSchema.optional(),
    timeoutMs: z.number().int().min(0).max(600_000).optional(),
  })
  .strict();
export type CompanionApprovalToolArgs = z.infer<typeof CompanionApprovalToolArgsSchema>;

export const CompanionVerificationToolArgsSchema = z
  .object({
    command: z.string().min(1).max(WORKFLOW_LIMITS.maxCommandChars),
    suite: z.string().max(WORKFLOW_LIMITS.maxSuiteChars).optional(),
    outcome: VerificationOutcomeSchema,
    evidence: z.string().max(WORKFLOW_LIMITS.maxEvidenceChars).default(""),
    artifactPath: SafeRepoRelativePathSchema.optional(),
  })
  .strict();
export type CompanionVerificationToolArgs = z.infer<typeof CompanionVerificationToolArgsSchema>;

export const CompanionTodoWriteToolArgsSchema = z
  .object({
    tasks: z.array(TodoTaskItemSchema).max(WORKFLOW_LIMITS.maxTasks),
  })
  .strict();
export type CompanionTodoWriteToolArgs = z.infer<typeof CompanionTodoWriteToolArgsSchema>;

export const CompanionApprovalResultDetailsSchema = z
  .object({
    kind: z.literal("approval"),
    approval: z
      .object({
        approvalKind: ApprovalKindSchema,
        summary: z.string().min(1).max(WORKFLOW_LIMITS.maxSummaryChars),
        artifactPath: SafeRepoRelativePathSchema.optional(),
        choices: z.array(ApprovalChoiceSchema).max(WORKFLOW_LIMITS.maxChoices),
        dialog: ApprovalDialogMethodSchema,
        outcome: ApprovalOutcomeSchema,
        selectedChoice: z.string().max(WORKFLOW_LIMITS.maxChoiceChars).nullable(),
        approved: z.boolean(),
        cancelled: z.boolean(),
        timedOut: z.boolean(),
      })
      .strict(),
  })
  .strict();

export const CompanionPhaseResultDetailsSchema = z
  .object({
    kind: z.literal("phase_report"),
    acknowledged: z.literal(true),
    report: z
      .object({
        phase: WorkflowPhaseSchema,
        status: WorkflowPhaseStatusSchema,
        summary: z.string().max(WORKFLOW_LIMITS.maxSummaryChars).nullable(),
        artifactPath: SafeRepoRelativePathSchema.optional(),
        pullRequestUrl: z.string().max(WORKFLOW_LIMITS.maxPullRequestUrlChars).nullable().optional(),
        branch: z.string().max(WORKFLOW_LIMITS.maxBranchChars).nullable().optional(),
        commit: z.string().max(WORKFLOW_LIMITS.maxCommitChars).nullable().optional(),
      })
      .strict(),
  })
  .strict();

export const CompanionVerificationResultDetailsSchema = z
  .object({
    kind: z.literal("verification_report"),
    independentlyVerified: z.literal(false),
    report: z
      .object({
        command: z.string().min(1).max(WORKFLOW_LIMITS.maxCommandChars),
        suite: z.string().max(WORKFLOW_LIMITS.maxSuiteChars).nullable(),
        outcome: VerificationOutcomeSchema,
        evidence: z.string().max(WORKFLOW_LIMITS.maxEvidenceChars),
        artifactPath: SafeRepoRelativePathSchema.optional(),
      })
      .strict(),
  })
  .strict();

export const CompanionTodoWriteResultDetailsSchema = z
  .object({
    kind: z.literal("tasks_report"),
    acknowledged: z.literal(true),
    report: z
      .object({
        tasks: z.array(TodoTaskItemSchema).max(WORKFLOW_LIMITS.maxTasks),
      })
      .strict(),
  })
  .strict();

export { EvidenceSourceSchema };

