import type { JiraConfig } from "../config.js";

export class JiraApiError extends Error {
  constructor(
    message: string,
    readonly status: number = 0,
    readonly retryable: boolean = status === 0 || status === 429 || status >= 500,
  ) {
    super(message);
    this.name = "JiraApiError";
  }
}

export interface JiraMyself {
  accountId: string;
  displayName: string | null;
  emailAddress: string | null;
}

export interface JiraChangelogItem {
  field?: string;
  fieldtype?: string;
  from?: string;
  fromString?: string;
  to?: string;
  toString?: string;
}

export interface JiraChangelogHistory {
  id?: string;
  created?: string;
  author?: {
    accountId?: string;
    displayName?: string;
    emailAddress?: string;
  };
  items?: JiraChangelogItem[];
}

export interface JiraIssue {
  id: string;
  key: string;
  self?: string;
  fields?: {
    summary?: unknown;
    description?: unknown;
    status?: { id?: string; name?: string };
    issuetype?: { id?: string; name?: string };
    project?: { id?: string; key?: string; name?: string; self?: string };
    updated?: string;
    [field: string]: unknown;
  };
  changelog?: {
    histories?: JiraChangelogHistory[];
  };
}

export interface JiraTransitionMetadata {
  id: string;
  name: string;
  to?: { id?: string; name?: string };
}

interface FetchResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } } | null;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<FetchResponseLike>;

function basicAuth(email: string, token: string): string {
  return `Basic ${Buffer.from(`${email}:${token}`, "utf8").toString("base64")}`;
}

function jqlQuote(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

async function readBoundedBody(
  response: FetchResponseLike,
  maxBytes: number,
): Promise<Buffer> {
  const contentLength = response.headers?.get("content-length");
  if (contentLength !== null && contentLength !== undefined) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new JiraApiError("Jira response exceeded the configured size bound", 0, false);
    }
  }
  if (response.body !== null && response.body !== undefined) {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const value = next.value;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new JiraApiError("Jira response exceeded the configured size bound", 0, false);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) {
    throw new JiraApiError("Jira response exceeded the configured size bound", 0, false);
  }
  return buffer;
}

export class JiraClient {
  private readonly fetchImpl: FetchLike;
  private myselfCache: Promise<JiraMyself> | null = null;

  constructor(
    private readonly config: JiraConfig,
    options: { fetchImpl?: FetchLike; now?: () => number } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch.bind(globalThis) as unknown as FetchLike);
    void options.now;
  }

  private async requestJson(
    path: string,
    query?: Record<string, string>,
  ): Promise<unknown> {
    const url = new URL(`${this.config.site.baseUrl}${path}`);
    if (query !== undefined) {
      for (const [key, value] of Object.entries(query)) {
        url.searchParams.set(key, value);
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    timer.unref?.();
    let response: FetchResponseLike;
    try {
      response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: basicAuth(
            this.config.serviceAccount.email,
            this.config.serviceAccount.apiToken,
          ),
          "User-Agent": "agent-actions-console",
        },
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      throw new JiraApiError("Jira API request failed", 0, true);
    }
    try {
      if (!response.ok) {
        throw new JiraApiError(
          `Jira API request failed with HTTP ${response.status}`,
          response.status,
          response.status === 429 || response.status >= 500,
        );
      }
      const raw = await readBoundedBody(response, this.config.maxResponseBytes);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString("utf8"));
      } catch {
        throw new JiraApiError("Jira API returned invalid JSON", 0, false);
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  async getMyself(): Promise<JiraMyself> {
    if (this.myselfCache === null) {
      this.myselfCache = this.fetchMyself().catch((error: unknown) => {
        this.myselfCache = null;
        throw error;
      });
    }
    return this.myselfCache;
  }

  private async fetchMyself(): Promise<JiraMyself> {
    const parsed = await this.requestJson("/rest/api/3/myself");
    if (typeof parsed !== "object" || parsed === null) {
      throw new JiraApiError("Jira myself response was invalid", 0, false);
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.accountId !== "string" || record.accountId.length === 0) {
      throw new JiraApiError("Jira myself response had no accountId", 0, false);
    }
    return {
      accountId: record.accountId,
      displayName: typeof record.displayName === "string" ? record.displayName.slice(0, 200) : null,
      emailAddress:
        typeof record.emailAddress === "string" ? record.emailAddress.slice(0, 320) : null,
    };
  }

  async getIssue(issueIdOrKey: string): Promise<JiraIssue> {
    const parsed = await this.requestJson(
      `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}`,
      { expand: "changelog" },
    );
    if (typeof parsed !== "object" || parsed === null) {
      throw new JiraApiError("Jira issue response was invalid", 0, false);
    }
    return parsed as JiraIssue;
  }

  async getTransitions(issueIdOrKey: string): Promise<JiraTransitionMetadata[]> {
    const parsed = await this.requestJson(
      `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/transitions`,
    );
    if (typeof parsed !== "object" || parsed === null) {
      throw new JiraApiError("Jira transitions response was invalid", 0, false);
    }
    const transitions = (parsed as Record<string, unknown>).transitions;
    if (!Array.isArray(transitions)) {
      throw new JiraApiError("Jira transitions response had no transitions", 0, false);
    }
    const result: JiraTransitionMetadata[] = [];
    for (const entry of transitions.slice(0, 100)) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.id !== "string" || typeof record.name !== "string") continue;
      const rawTo = record.to;
      let to: JiraTransitionMetadata["to"];
      if (typeof rawTo === "object" && rawTo !== null) {
        const toRecord = rawTo as Record<string, unknown>;
        to = {
          ...(typeof toRecord.id === "string" ? { id: toRecord.id } : {}),
          ...(typeof toRecord.name === "string" ? { name: toRecord.name } : {}),
        };
      }
      result.push({
        id: record.id.slice(0, 64),
        name: record.name.slice(0, 100),
        ...(to !== undefined ? { to } : {}),
      });
    }
    return result;
  }

  async searchReadyIssues(input: {
    projectKeys: string[];
    readyStatusName: string;
    limit: number;
  }): Promise<Array<{ id: string; key: string; updated: string | null }>> {
    const projects = input.projectKeys.map(jqlQuote).join(",");
    const jql = `project IN (${projects}) AND status = ${jqlQuote(input.readyStatusName)} ORDER BY updated ASC`;
    const parsed = await this.requestJson("/rest/api/3/search", {
      jql,
      startAt: "0",
      maxResults: String(Math.max(1, Math.min(input.limit, 100))),
      fields: "updated,status,project,issuetype",
    });
    if (typeof parsed !== "object" || parsed === null) {
      throw new JiraApiError("Jira search response was invalid", 0, false);
    }
    const issues = (parsed as Record<string, unknown>).issues;
    if (!Array.isArray(issues)) {
      throw new JiraApiError("Jira search response had no issues", 0, false);
    }
    const result: Array<{ id: string; key: string; updated: string | null }> = [];
    for (const entry of issues.slice(0, 100)) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.id !== "string" || typeof record.key !== "string") continue;
      const fields =
        typeof record.fields === "object" && record.fields !== null
          ? (record.fields as Record<string, unknown>)
          : {};
      result.push({
        id: record.id.slice(0, 100),
        key: record.key.slice(0, 100),
        updated: typeof fields.updated === "string" ? fields.updated.slice(0, 64) : null,
      });
    }
    return result;
  }
}
