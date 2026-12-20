import {
  validateBridgeEvent,
  type BridgeEvent,
  type ControlRunStatus,
  type RunFinalizedPayload,
  type RunPullRequestRef,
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
  githubRunId: number;
  githubRunAttempt: number;
  ref: string;
  sha: string;
  status: ControlRunStatus;
  model: string | null;
  executionMode: string | null;
  runnerConnected: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  piSessionId: string | null;
  branch: string | null;
  pullRequest: RunPullRequestRef | null;
}

export interface RunDetail extends RunSummary {
  target: string | null;
  objective: string | null;
  piSessionFile: string | null;
  errorSummary: string | null;
  result: RunFinalizedPayload | null;
  latestSequence: number;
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
  | { mode: "control-plane"; authenticated: boolean }
  | { mode: "local" };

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
    const body = (await response.json()) as { authenticated?: unknown };
    if (typeof body.authenticated === "boolean") {
      return { mode: "control-plane", authenticated: body.authenticated };
    }
  } catch {
    // Fall through to local mode.
  }
  return { mode: "local" };
}

export async function getSession(): Promise<{ authenticated: boolean }> {
  return requestJson<{ authenticated: boolean }>("/api/session");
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

export async function listRuns(limit?: number): Promise<RunSummary[]> {
  const query = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : "";
  const body = await requestJson<{ runs: RunSummary[] }>(`/api/runs${query}`);
  return body.runs;
}

export async function getRun(id: string): Promise<RunDetail> {
  const body = await requestJson<{ run: RunDetail }>(`/api/runs/${encodeURIComponent(id)}`);
  return body.run;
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
  return {
    ...body,
    events: body.events.filter((candidate) => validateBridgeEvent(candidate).ok),
  };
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
    if (pages >= maxPages) break;
    const page = await getRunEvents(id, { after, limit: pageSize });
    pages += 1;
    latestSequence = Math.max(latestSequence, page.latestSequence);
    if (page.events.length > 0) {
      events.push(...page.events);
      options.onBatch?.(page.events);
      after = page.events.at(-1)?.sequence ?? after;
    } else {
      after = Math.max(after, page.after);
    }
    if (!page.hasMore || page.events.length === 0) break;
  }
  return { events, latestSequence, pages };
}
