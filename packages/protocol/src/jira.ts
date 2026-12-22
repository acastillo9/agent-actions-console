export const JIRA_WORK_ITEM_STATES = [
  "queued",
  "dispatching",
  "dispatched",
  "completed",
  "failed",
  "cancelled",
  "checkpointed",
] as const;

export type JiraWorkItemState = (typeof JIRA_WORK_ITEM_STATES)[number];

export const JIRA_RECEIPT_STATES = [
  "received",
  "processing",
  "completed",
  "ignored",
  "rejected",
  "superseded",
] as const;

export type JiraReceiptState = (typeof JIRA_RECEIPT_STATES)[number];

export const JIRA_TRANSITION_KINDS = ["enter_ready", "leave_ready", "ignored"] as const;

export type JiraTransitionKind = (typeof JIRA_TRANSITION_KINDS)[number];

export type JiraReceiptOutcome =
  | "work_item_queued"
  | "dry_run_validated"
  | "existing_work_item"
  | "ignored_event"
  | "ignored_no_ready_transition"
  | "superseded_status_not_ready"
  | "superseded_stale_transition"
  | "superseded_revision_not_newer"
  | "superseded_issue_key_mismatch"
  | "superseded_still_ready"
  | "rejected_site_mismatch"
  | "rejected_issue_identity_mismatch"
  | "rejected_issue_not_found"
  | "rejected_jira_api"
  | "rejected_project_not_mapped"
  | "rejected_issue_type"
  | "rejected_actor_missing"
  | "rejected_actor_not_allowed"
  | "rejected_actor_mismatch"
  | "rejected_service_account_loop"
  | "rejected_summary_missing"
  | "rejected_acceptance_criteria_missing"
  | "rejected_acceptance_criteria_too_large"
  | "rejected_objective_too_large"
  | "rejected_verified_publication_conflict"
  | "rejected_queue_full"
  | "rejected_project_queue_full"
  | "rejected_repository_queue_full"
  | "rejected_jira_transient_exhausted"
  | "no_active_work_item"
  | "withdrawal_cancelled_before_dispatch"
  | "withdrawal_requested"
  | "withdrawal_recorded_after_dispatch"
  | "already_terminal"
  | "ignored_service_account_loop"
  | "ignored_automation_status";

export interface JiraSourceRef {
  type: "jira";
  workItemId: string;
  state: JiraWorkItemState;
  siteKey: string;
  siteUrl: string;
  issueId: string;
  issueKey: string;
  projectKey: string;
  issueUrl: string;
}

export type RunSourceRef = JiraSourceRef;

export const JIRA_SYNC_CATEGORIES = [
  "queued",
  "in_progress",
  "waiting_for_human",
  "checkpointed",
  "cancelled",
  "failed",
  "completed",
  "in_review",
] as const;

export type JiraSyncCategory = (typeof JIRA_SYNC_CATEGORIES)[number];

export const JIRA_OUTBOX_STATES = [
  "pending",
  "processing",
  "completed",
  "dead_letter",
  "superseded",
  "simulated",
] as const;

export type JiraOutboxState = (typeof JIRA_OUTBOX_STATES)[number];

export const JIRA_SYNC_OPERATION_KINDS = ["state_sync"] as const;

export type JiraSyncOperationKind = (typeof JIRA_SYNC_OPERATION_KINDS)[number];

export interface JiraSyncTarget {
  statusName: string;
  statusId?: string;
  transitionId?: string;
}

export interface JiraSyncDesiredProjection {
  category: JiraSyncCategory;
  reasonCode: string;
}

export interface JiraSyncSourceFacts {
  workItemState: JiraWorkItemState;
  runId: string | null;
  runStatus: string | null;
  runEnded: boolean;
  runHasResult: boolean;
  runReason: string | null;
  bootstrapState: string | null;
  factoryState: string | null;
  factoryStateReason: string | null;
  finishOption: string | null;
  publicationState: string | null;
  hasVerifiedPublication: boolean;
  lastErrorCode: string | null;
  withdrawnAfterDispatch: boolean;
}

function sanitizeSyncReason(value: string | null | undefined, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0) return fallback;
  const safe = trimmed.replace(/[^a-z0-9_-]/g, "_").slice(0, 64);
  return safe.length > 0 ? safe : fallback;
}

/**
 * Pure durable-state-to-Jira mapping policy. The same decisions are mirrored in
 * the PostgreSQL trigger function `jira_sync_compute_desired` so outbox rows are
 * enqueued in the causative transaction; tests compare both implementations.
 */
export function mapJiraSyncState(facts: JiraSyncSourceFacts): JiraSyncDesiredProjection {
  // Terminal non-completion states are authoritative and never turn into In Review.
  if (facts.workItemState === "failed") {
    const reason = facts.runEnded && facts.runStatus === "failed"
      ? facts.runReason
      : facts.lastErrorCode ?? facts.factoryStateReason ?? facts.runReason;
    return { category: "failed", reasonCode: sanitizeSyncReason(reason, "failed") };
  }
  if (facts.workItemState === "cancelled") {
    return { category: "cancelled", reasonCode: sanitizeSyncReason(facts.lastErrorCode, "cancelled") };
  }
  if (facts.workItemState === "checkpointed") {
    return { category: "checkpointed", reasonCode: "checkpointed" };
  }
  // Only a correlated verified publication receipt may trigger In Review.
  if (facts.hasVerifiedPublication && facts.runId !== null) {
    return { category: "in_review", reasonCode: "verified_pr" };
  }
  if (facts.workItemState === "queued") {
    return { category: "queued", reasonCode: "queued" };
  }
  if (facts.workItemState === "dispatching") {
    // A claimed dispatch lease that may still return to the queue maps as
    // queued; only a confirmed dispatched/linked run is In Progress.
    return { category: "queued", reasonCode: "queued" };
  }
  if (facts.workItemState === "completed") {
    if (facts.finishOption === "push_pr") {
      return { category: "failed", reasonCode: "publication_unverified" };
    }
    return {
      category: "completed",
      reasonCode: facts.finishOption === "keep_branch" ? "keep_branch" : "completed",
    };
  }
  // workItemState === "dispatched" (or an unrecognized active state)
  if (
    facts.runStatus === "failed" ||
    facts.bootstrapState === "failed" ||
    facts.factoryState === "failed" ||
    facts.publicationState === "failed" ||
    facts.factoryStateReason === "publication_failed"
  ) {
    let reason: string | null = null;
    if (facts.bootstrapState === "failed") reason = "bootstrap_failed";
    else if (facts.publicationState === "failed" || facts.factoryStateReason === "publication_failed") {
      reason = "publication_failed";
    } else if (facts.runEnded && facts.runStatus === "failed") reason = facts.runReason;
    else reason = facts.lastErrorCode ?? facts.factoryStateReason;
    return { category: "failed", reasonCode: sanitizeSyncReason(reason, "failed") };
  }
  if (facts.runStatus === "checkpointed") {
    return { category: "checkpointed", reasonCode: "checkpointed" };
  }
  if (facts.runEnded && facts.runStatus === "cancelled") {
    return { category: "cancelled", reasonCode: "cancelled" };
  }
  if (
    facts.runStatus === "waiting_for_input" ||
    facts.factoryState === "waiting_for_human_input" ||
    facts.factoryState === "waiting_for_approval"
  ) {
    return { category: "waiting_for_human", reasonCode: "waiting_for_human" };
  }
  if (facts.runEnded && facts.runHasResult && facts.runStatus === "completed") {
    if (facts.finishOption === "push_pr") {
      return { category: "failed", reasonCode: "publication_unverified" };
    }
    return {
      category: "completed",
      reasonCode: facts.finishOption === "keep_branch" ? "keep_branch" : "completed",
    };
  }
  return { category: "in_progress", reasonCode: "in_progress" };
}

export interface JiraVerifiedPublicationRef {
  receiptId: string;
  prNumber: number;
  prUrl: string;
  branch: string;
  headSha: string;
  candidateHash: string;
  verifiedAt: string;
}

export interface JiraSyncRunSnapshot {
  workItemId: string;
  siteKey: string;
  siteUrl: string;
  issueId: string;
  issueKey: string;
  projectKey: string;
  issueUrl: string;
  workItemState: JiraWorkItemState;
  issueRevision: string;
  desiredState: JiraSyncCategory;
  desiredVersion: number;
  appliedState: JiraSyncCategory | null;
  appliedVersion: number | null;
  operation: {
    id: string;
    kind: JiraSyncOperationKind;
    state: JiraOutboxState;
    attempts: number;
    nextAttemptAt: string;
    lastErrorCategory: string | null;
    lastErrorCode: string | null;
  } | null;
  deadLetterCount: number;
  lastTransition: {
    id: string | null;
    statusName: string | null;
    at: string;
  } | null;
  lastComment: {
    id: string | null;
    at: string;
  } | null;
  lastErrorCategory: string | null;
  lastErrorCode: string | null;
  verifiedPublication: JiraVerifiedPublicationRef | null;
  mode?: "disabled" | "dry_run" | "enabled";
}
