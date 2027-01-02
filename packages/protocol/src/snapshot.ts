import { z } from "zod";
import { CheckpointRepositorySchema, CheckpointSummarySchema } from "./checkpoint.js";
import { RunOrchestrationSnapshotSchema } from "./factory.js";
import { RunFinalizedPayloadSchema } from "./finalized.js";
import {
  JIRA_OUTBOX_STATES,
  JIRA_SYNC_CATEGORIES,
  JIRA_SYNC_OPERATION_KINDS,
  JIRA_WORK_ITEM_STATES,
  type JiraSourceRef,
  type JiraSyncRunSnapshot,
} from "./jira.js";
import { PublicationSnapshotSchema } from "./publication.js";
import { CONTROL_RUN_STATUSES, RunTimerSchema } from "./relay.js";

const issue = z.object({
  workItemId: z.string(), siteKey: z.string(), siteUrl: z.string(), issueId: z.string(),
  issueKey: z.string(), issueUrl: z.string(), projectKey: z.string(),
});
const source: z.ZodType<JiraSourceRef> = issue.extend({
  type: z.literal("jira"), state: z.enum(JIRA_WORK_ITEM_STATES),
});
const sync: z.ZodType<JiraSyncRunSnapshot> = issue.extend({
  workItemState: z.enum(JIRA_WORK_ITEM_STATES), issueRevision: z.string(),
  mode: z.enum(["disabled", "dry_run", "enabled"]).optional(),
  desiredState: z.enum(JIRA_SYNC_CATEGORIES), desiredVersion: z.number(),
  appliedState: z.enum(JIRA_SYNC_CATEGORIES).nullable(), appliedVersion: z.number().nullable(),
  operation: z.object({
    id: z.string(), kind: z.enum(JIRA_SYNC_OPERATION_KINDS), state: z.enum(JIRA_OUTBOX_STATES),
    attempts: z.number(), nextAttemptAt: z.string(),
    lastErrorCategory: z.string().nullable(), lastErrorCode: z.string().nullable(),
  }).nullable(),
  deadLetterCount: z.number(),
  lastTransition: z.object({
    id: z.string().nullable(), statusName: z.string().nullable(), at: z.string(),
  }).nullable(),
  lastComment: z.object({ id: z.string().nullable(), at: z.string() }).nullable(),
  lastErrorCategory: z.string().nullable(), lastErrorCode: z.string().nullable(),
  verifiedPublication: z.object({
    receiptId: z.string(), prNumber: z.number(), prUrl: z.string(), branch: z.string(),
    headSha: z.string(), candidateHash: z.string(), verifiedAt: z.string(),
  }).nullable(),
});

/** Fields consumed by the workspace. Additional detail metadata is additive. */
export const RunSnapshotDetailSchema = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  repository: CheckpointRepositorySchema,
  status: z.enum(CONTROL_RUN_STATUSES),
  latestSequence: z.number().int().nonnegative(),
  ref: z.string(),
  sha: z.string(),
  model: z.string().nullable(),
  executionMode: z.string().nullable(),
  runnerConnected: z.boolean(),
  timer: RunTimerSchema.optional(),
  createdAt: z.string(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  resumeFromRunId: z.string().nullish(),
  errorSummary: z.string().nullable(),
  result: RunFinalizedPayloadSchema.nullable(),
  checkpoint: CheckpointSummarySchema.nullish(),
  checkpointStatus: z.string().nullish(),
  orchestration: RunOrchestrationSnapshotSchema.nullish(),
  publication: PublicationSnapshotSchema.nullish(),
  source: source.optional(),
  jiraSync: sync.optional(),
});
