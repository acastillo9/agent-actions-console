import {
  RunSnapshotDetailSchema,
  RunSnapshotStateSchema,
  RunStore,
  isThinkingLevel,
  validateBridgeEvent,
  type BootstrapState,
  type BridgeEvent,
  type CheckpointSummary,
  type ControlRunStatus,
  type FactoryState,
  type FactoryVerificationState,
  type FinishOptionId,
  type PublicationSnapshot,
  type PrFeedbackSnapshot,
  type RunFinalizedPayload,
  type RunOrchestrationSnapshot,
  type RunPullRequestRef,
  type RunSourceRef,
  type RunTimer,
  type RunUiState,
  type StartMode,
  type SupervisionPolicy,
  type JiraSyncRunSnapshot,
  type ThinkingLevel,
} from "@agent-actions-console/protocol";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

export interface RunSummary {
  id: string;
  runId: string;
  repository: { owner: string; name: string; id: number };
  githubRunId: number | null;
  githubRunAttempt: number | null;
  ref: string;
  sha: string;
  status: ControlRunStatus;
  model: string | null;
  thinkingLevel?: ThinkingLevel | null;
  executionMode: string | null;
  runnerConnected: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  piSessionId: string | null;
  branch: string | null;
  pullRequest: RunPullRequestRef | null;
  dispatchState?: string | null;
  dispatchError?: string | null;
  resumeFromRunId?: string | null;
  createdBy?: string | null;
  startMode?: StartMode;
  supervisionPolicy?: SupervisionPolicy;
  bootstrapState?: BootstrapState;
  bootstrapError?: string | null;
  factoryState?: FactoryState;
  factoryStateReason?: string | null;
  verificationState?: FactoryVerificationState;
  finishOption?: FinishOptionId | null;
  source?: RunSourceRef;
  jiraSync?: JiraSyncRunSnapshot;
  prFeedback?: PrFeedbackSnapshot;
}

export interface RunDetail extends RunSummary {
  timer?: RunTimer;
  target: string | null;
  objective: string | null;
  piSessionFile: string | null;
  errorSummary: string | null;
  result: RunFinalizedPayload | null;
  latestSequence: number;
  checkpoint?: CheckpointSummary | null;
  checkpointStatus?: string | null;
  workflowRef?: string | null;
  workflowSha?: string | null;
  resumeFromCheckpointId?: string | null;
  resumeAnswerDeliveredAt?: string | null;
  cancelRequestedAt?: string | null;
  orchestration?: RunOrchestrationSnapshot | null;
  publication?: PublicationSnapshot | null;
}

export interface SessionRepositoryRole {
  owner: string;
  name: string;
  role: "viewer" | "operator" | "approver" | "admin";
}

export interface RolloutInfo {
  jiraEnabled: boolean;
  jiraDryRun: boolean;
  jiraSyncMode: "disabled" | "dry_run" | "enabled";
  publishingEnabled: boolean;
}

export interface OperatorSessionInfo {
  authenticated: boolean;
  authMode?: "github" | "token";
  loginUrl?: string;
  user?: { id: string; login: string };
  repositories?: SessionRepositoryRole[];
  canDispatch?: boolean;
  allowedModels?: string[];
  thinkingLevels?: ThinkingLevel[];
  rollout?: RolloutInfo;
}

export function repositoryRole(session: OperatorSessionInfo | null | undefined, repository: RunSummary["repository"]) {
  if (!session?.authenticated) return;
  return session.repositories?.find(({ owner, name }) => owner === repository.owner && name === repository.name)?.role;
}

export interface RunEventPage {
  runId: string;
  events: BridgeEvent[];
  after: number;
  limit: number;
  nextAfter: number;
  hasMore: boolean;
  latestSequence: number;
  oldestSequence: number | null;
}

async function parseError(response: Response): Promise<ApiError> {
  let code: string | undefined;
  let message = `Request failed with HTTP ${response.status}`;
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string") {
      code = body.error;
      message = body.error;
    }
  } catch {
    // Non-JSON error response.
  }
  return new ApiError(response.status, message, code);
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      credentials: "same-origin",
      ...init,
      headers: {
        Accept: "application/json",
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
  } catch {
    throw new ApiError(0, "Network error");
  }
  if (!response.ok) throw await parseError(response);
  return (await response.json()) as T;
}

export type ConsoleModeCheck =
  | {
      mode: "control-plane";
      authenticated: boolean;
      session: OperatorSessionInfo;
    }
  | { mode: "local" };

function parseSessionInfo(body: Record<string, unknown>): OperatorSessionInfo {
  const result: OperatorSessionInfo = {
    authenticated: body.authenticated === true,
  };
  if (body.authMode === "github" || body.authMode === "token") {
    result.authMode = body.authMode;
  }
  if (typeof body.loginUrl === "string" && body.loginUrl.startsWith("/")) {
    result.loginUrl = body.loginUrl;
  }
  if (typeof body.user === "object" && body.user !== null) {
    const user = body.user as Record<string, unknown>;
    if (typeof user.id === "string" && typeof user.login === "string") {
      result.user = { id: user.id, login: user.login };
    }
  }
  if (Array.isArray(body.repositories)) {
    result.repositories = body.repositories
      .filter(
        (entry): entry is Record<string, unknown> =>
          typeof entry === "object" && entry !== null,
      )
      .flatMap((entry) => {
        const owner = entry.owner;
        const name = entry.name;
        const role = entry.role;
        if (
          typeof owner === "string" &&
          typeof name === "string" &&
          (role === "viewer" || role === "operator" || role === "approver" || role === "admin")
        ) {
          return [{ owner, name, role }];
        }
        return [];
      });
  }
  if (typeof body.canDispatch === "boolean") {
    result.canDispatch = body.canDispatch;
  }
  if (Array.isArray(body.allowedModels)) {
    const models = body.allowedModels.filter(
      (model): model is string =>
        typeof model === "string" && /^[A-Za-z0-9._:/@+-]{1,128}$/.test(model),
    );
    if (models.length > 0) result.allowedModels = [...new Set(models)].slice(0, 64);
  }
  if (Array.isArray(body.thinkingLevels)) {
    const levels = body.thinkingLevels.filter((level): level is ThinkingLevel =>
      isThinkingLevel(level),
    );
    if (levels.length > 0) result.thinkingLevels = [...new Set(levels)];
  }
  if (typeof body.rollout === "object" && body.rollout !== null) {
    const rollout = body.rollout as Record<string, unknown>;
    const syncMode = rollout.jiraSyncMode;
    if (
      typeof rollout.jiraEnabled === "boolean" &&
      typeof rollout.jiraDryRun === "boolean" &&
      typeof rollout.publishingEnabled === "boolean" &&
      (syncMode === "disabled" || syncMode === "dry_run" || syncMode === "enabled")
    ) {
      result.rollout = {
        jiraEnabled: rollout.jiraEnabled,
        jiraDryRun: rollout.jiraDryRun,
        jiraSyncMode: syncMode,
        publishingEnabled: rollout.publishingEnabled,
      };
    }
  }
  return result;
}

export async function detectConsoleMode(): Promise<ConsoleModeCheck> {
  let response: Response;
  try {
    response = await fetch("/api/session", {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
  } catch {
    return { mode: "local" };
  }
  if (!response.ok) {
    // The Phase 1 loopback bridge has no /api/session route (404).
    return { mode: "local" };
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return { mode: "local" };
  try {
    const body = (await response.json()) as Record<string, unknown>;
    if (typeof body.authenticated === "boolean") {
      const session = parseSessionInfo(body);
      return { mode: "control-plane", authenticated: session.authenticated, session };
    }
  } catch {
    // Fall through to local mode.
  }
  return { mode: "local" };
}

export async function getSession(): Promise<OperatorSessionInfo> {
  const body = await requestJson<Record<string, unknown>>("/api/session");
  return parseSessionInfo(body);
}

export async function loginOperator(token: string): Promise<void> {
  await requestJson<{ authenticated: boolean }>("/api/session", {
    method: "POST",
    body: JSON.stringify({ token }),
  });
}

export async function logoutOperator(): Promise<void> {
  const response = await fetch("/api/session", {
    method: "DELETE",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
  });
  if (!response.ok && response.status !== 204) throw await parseError(response);
}

export interface DispatchRunInput {
  repository: string;
  targetRef?: string;
  objective?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  executionMode?: "inline" | "subagent";
  startMode?: StartMode;
  supervisionPolicy?: SupervisionPolicy;
  resumeFromRunId?: string;
  pendingAnswer?: string;
}

export interface DispatchRunResponse {
  run: RunDetail;
  dispatch: { id: string; state: string; idempotentReplay: boolean };
}

export async function dispatchRun(
  input: DispatchRunInput,
  idempotencyKey: string,
): Promise<DispatchRunResponse> {
  return requestJson<DispatchRunResponse>("/api/runs", {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(input),
  });
}

export async function iteratePr(id: string, key: string): Promise<string> {
  const { runId } = await requestJson<{ runId: string }>(`/api/runs/${encodeURIComponent(id)}/iterate`, {
    method: "POST",
    headers: { "Idempotency-Key": key },
  });
  if (typeof runId !== "string" || !runId) throw new ApiError(502, "Invalid iteration response");
  return runId;
}

export async function cancelRun(id: string): Promise<RunDetail> {
  const body = await requestJson<{ run: RunDetail }>(
    `/api/runs/${encodeURIComponent(id)}/cancel`,
    { method: "POST" },
  );
  return body.run;
}

export async function recordVerificationException(
  id: string,
  reason: string,
): Promise<{ run: RunDetail; exception: unknown }> {
  return requestJson<{ run: RunDetail; exception: unknown }>(
    `/api/runs/${encodeURIComponent(id)}/verification-exception`,
    {
      method: "POST",
      body: JSON.stringify({ reason }),
    },
  );
}

export interface RunListQuery {
  jiraIssueId?: string;
  jiraIssueKey?: string;
  jiraSiteKey?: string;
}

export async function retryJiraSync(
  id: string,
): Promise<{ retried: boolean; sync?: JiraSyncRunSnapshot }> {
  return requestJson<{ retried: boolean; sync?: JiraSyncRunSnapshot }>(
    `/api/runs/${encodeURIComponent(id)}/jira-sync/retry`,
    { method: "POST" },
  );
}

export async function listRuns(limit?: number, filter: RunListQuery = {}): Promise<RunSummary[]> {
  const params = new URLSearchParams();
  if (limit !== undefined) params.set("limit", String(limit));
  if (filter.jiraIssueId !== undefined) params.set("jiraIssueId", filter.jiraIssueId);
  if (filter.jiraIssueKey !== undefined) params.set("jiraIssueKey", filter.jiraIssueKey);
  if (filter.jiraSiteKey !== undefined) params.set("jiraSiteKey", filter.jiraSiteKey);
  const query = params.toString();
  const body = await requestJson<{ runs: RunSummary[] }>(`/api/runs${query ? `?${query}` : ""}`);
  return body.runs;
}

function validDetail(id: string, run: RunDetail): boolean {
  return run?.id === id && run.runId === id && RunSnapshotDetailSchema.safeParse(run).success;
}

export async function getRun(id: string): Promise<RunDetail> {
  const body = await requestJson<{ run: RunDetail }>(`/api/runs/${encodeURIComponent(id)}`);
  if (!validDetail(id.toLowerCase(), body?.run)) throw new ApiError(502, "Invalid run detail", "INVALID_RUN");
  return body.run;
}

export interface RunSnapshot {
  run: RunDetail;
  state: RunUiState;
  atSequence: number;
}

// Keep the original JSON (including key order), just as the event reader does.
function validSnapshot(id: string, { run, state, atSequence }: RunSnapshot): boolean {
  return (
    Number.isSafeInteger(atSequence) && atSequence >= 0 &&
    validDetail(id, run) && run.latestSequence === atSequence &&
    state?.lastSequence === atSequence && state.runId === (atSequence === 0 ? null : id) &&
    RunSnapshotStateSchema.safeParse(state).success &&
    (atSequence !== 0 || JSON.stringify(state) === JSON.stringify(new RunStore().getSnapshot()))
  );
}

export async function getRunSnapshot(id: string): Promise<RunSnapshot> {
  const body = await requestJson<RunSnapshot>(`/api/runs/${encodeURIComponent(id)}/snapshot`);
  if (!body || !validSnapshot(id.toLowerCase(), body)) {
    throw new ApiError(502, "Invalid run snapshot", "INVALID_SNAPSHOT");
  }
  return body;
}

export async function getRunEvents(
  id: string,
  options: { after: number; limit?: number },
): Promise<RunEventPage> {
  const params = new URLSearchParams();
  params.set("after", String(options.after));
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  const body = await requestJson<RunEventPage>(
    `/api/runs/${encodeURIComponent(id)}/events?${params.toString()}`,
  );
  const runId = id.toLowerCase();
  if (
    body?.runId !== runId || body.after !== options.after || !Array.isArray(body.events) ||
    typeof body.hasMore !== "boolean" || (body.hasMore && body.events.length === 0) ||
    body.events.some((event, i) =>
      !validateBridgeEvent(event).ok || event.runId !== runId || event.sequence !== options.after + i + 1,
    )
  ) {
    throw new ApiError(502, "Invalid or incomplete run history", "INVALID_HISTORY");
  }
  return body;
}

export interface HydratedRunHistory {
  events: BridgeEvent[];
  latestSequence: number;
  pages: number;
}

/**
 * Hydrates durable HTTP history from sequence 0 in bounded pages. Returns
 * validated events in strictly increasing sequence order.
 */
export async function hydrateRunEvents(
  id: string,
  options: {
    pageSize?: number;
    maxPages?: number;
    collectEvents?: boolean;
    onBatch?: (events: BridgeEvent[]) => void;
    isCancelled?: () => boolean;
  } = {},
): Promise<HydratedRunHistory> {
  const pageSize = options.pageSize ?? 200;
  const maxPages = options.maxPages ?? 2_000;
  const events: BridgeEvent[] = [];
  let after = 0;
  let pages = 0;
  let latestSequence = 0;
  for (;;) {
    if (options.isCancelled?.()) break;
    if (pages >= maxPages) throw new ApiError(413, "Run history exceeds page limit", "HISTORY_LIMIT");
    const page = await getRunEvents(id, { after, limit: pageSize });
    if (options.isCancelled?.()) break;
    pages += 1;
    latestSequence = Math.max(latestSequence, page.latestSequence);
    if (page.events.length > 0) {
      if (options.collectEvents !== false) events.push(...page.events);
      options.onBatch?.(page.events);
      after = page.events.at(-1)?.sequence ?? after;
    }
    if (!page.hasMore) break;
  }
  return { events, latestSequence, pages };
}

/** Older servers and over-budget histories use bounded HTTP replay. Never
 * turn an authorization failure, missing run or rate limit into more requests. */
export async function hydrateRun(
  id: string,
  isCancelled: () => boolean = () => false,
): Promise<RunSnapshot | null> {
  try {
    return await getRunSnapshot(id);
  } catch (error) {
    if (error instanceof ApiError) {
      const unavailable = error.status >= 500 || [0, 404, 405, 409, 413].includes(error.status);
      if (!unavailable || error.code === "RUN_NOT_FOUND") throw error;
    } else if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  if (isCancelled()) return null;
  const run = await getRun(id);
  const replay = new RunStore();
  await hydrateRunEvents(id, {
    isCancelled,
    collectEvents: false,
    onBatch: (events) => {
      for (const event of events) replay.applyEvent(event);
    },
  });
  if (isCancelled()) return null;
  const state = replay.getSnapshot();
  if (state.lastSequence < run.latestSequence) {
    throw new ApiError(502, "Incomplete run history", "INVALID_HISTORY");
  }
  return { run, state, atSequence: state.lastSequence };
}
