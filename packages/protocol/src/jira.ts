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
  | "rejected_queue_full"
  | "rejected_project_queue_full"
  | "rejected_repository_queue_full"
  | "rejected_jira_transient_exhausted"
  | "no_active_work_item"
  | "withdrawal_cancelled_before_dispatch"
  | "withdrawal_requested"
  | "withdrawal_recorded_after_dispatch"
  | "already_terminal";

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
