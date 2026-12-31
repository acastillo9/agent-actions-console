/**
 * Minimal source-agnostic boundary for external work-item intake adapters
 * (Jira Cloud today; future GitHub Issues or Linear adapters can implement
 * this interface to share `work_items`, quotas, and dispatch scheduling).
 */
export type WorkItemSourceKind = "jira" | "github_issues" | "linear" | (string & {});

export interface WorkItemSourceParentContext {
  key: string;
  summary: string;
}

export interface WorkItemSourceCommentContext {
  author: string;
  created: string | null;
  body: string;
}

export interface WorkItemSourceIntakeContext {
  parentEpic: WorkItemSourceParentContext | null;
  comments: WorkItemSourceCommentContext[];
}

export interface WorkItemSourceAdapter<
  TWebhookInput = unknown,
  TWebhookResult = unknown,
> {
  readonly sourceKind: WorkItemSourceKind;
  start(): void;
  close(): Promise<void>;
  kick(): void;
  tick(): Promise<void>;
  ingestWebhook(input: TWebhookInput): Promise<TWebhookResult>;
}
