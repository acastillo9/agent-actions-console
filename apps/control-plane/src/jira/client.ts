import type { JiraConfig } from "../config.js";

export class JiraApiError extends Error {
  constructor(
    message: string,
    readonly status: number = 0,
    readonly retryable: boolean = status === 0 ||
      status === 408 ||
      status === 409 ||
      status === 429 ||
      status >= 500,
    readonly retryAfterMs: number | null = null,
    readonly errorCode: string = status === 0 ? "network" : `http_${status}`,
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

export interface JiraIssueParent {
  id?: string;
  key?: string;
  fields?: {
    summary?: unknown;
    issuetype?: { id?: string; name?: string };
  };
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
    parent?: JiraIssueParent | null;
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

export interface JiraCommentAuthor {
  accountId: string | null;
  displayName: string | null;
  emailAddress: string | null;
}

export interface JiraIssueComment {
  id: string;
  body: unknown;
  author?: JiraCommentAuthor;
  created?: string | null;
}

export interface JiraAdfDocument {
  type: "doc";
  version: 1;
  content: Array<{
    type: "paragraph";
    content: Array<{ type: "text"; text: string }>;
  }>;
}

function parseRetryAfterMs(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(seconds * 1_000, 3_600_000);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(Math.max(0, parsed - Date.now()), 3_600_000);
}

/** Flattens bounded Jira ADF comment text without rendering or executing markup. */
export function jiraCommentText(body: unknown, maxChars: number = 4_000): string {
  const parts: string[] = [];
  let total = 0;
  let visited = 0;
  const visit = (node: unknown, depth: number): void => {
    if (visited >= 1_000 || total >= maxChars || depth > 12) return;
    if (typeof node === "string") {
      const remaining = maxChars - total;
      const slice = node.slice(0, remaining);
      parts.push(slice);
      total += slice.length;
      return;
    }
    if (Array.isArray(node)) {
      for (const child of node) visit(child, depth + 1);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    visited += 1;
    const record = node as Record<string, unknown>;
    if (record.type === "text" && typeof record.text === "string") {
      visit(record.text, depth + 1);
      return;
    }
    if (record.type === "hardBreak") {
      parts.push("\n");
      total += 1;
      return;
    }
    if (record.type === "mention" && typeof record.attrs === "object" && record.attrs !== null) {
      const text = (record.attrs as Record<string, unknown>).text;
      if (typeof text === "string") visit(text, depth + 1);
      return;
    }
    if (record.content !== undefined) visit(record.content, depth + 1);
  };
  visit(body, 0);
  return parts.join("").trim();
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

  private async request(
    method: "GET" | "POST" | "PUT",
    path: string,
    options: {
      query?: Record<string, string>;
      body?: unknown;
    } = {},
  ): Promise<Buffer> {
    const url = new URL(`${this.config.site.baseUrl}${path}`);
    if (options.query !== undefined) {
      for (const [key, value] of Object.entries(options.query)) {
        url.searchParams.set(key, value);
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    timer.unref?.();
    let response: FetchResponseLike;
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers: {
          Accept: "application/json",
          Authorization: basicAuth(
            this.config.serviceAccount.email,
            this.config.serviceAccount.apiToken,
          ),
          "User-Agent": "agent-actions-console",
          ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        redirect: "error",
        signal: controller.signal,
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
    } catch {
      clearTimeout(timer);
      throw new JiraApiError("Jira API request failed", 0, true, null, "network");
    }
    try {
      if (!response.ok) {
        const retryAfterMs = parseRetryAfterMs(response.headers?.get("retry-after") ?? null);
        const retryable =
          response.status === 408 ||
          response.status === 409 ||
          response.status === 429 ||
          response.status >= 500;
        throw new JiraApiError(
          `Jira API request failed with HTTP ${response.status}`,
          response.status,
          retryable,
          retryAfterMs,
          `http_${response.status}`,
        );
      }
      return await readBoundedBody(response, this.config.maxResponseBytes);
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestJson(
    path: string,
    query?: Record<string, string>,
  ): Promise<unknown> {
    const raw = await this.request("GET", path, {
      ...(query !== undefined ? { query } : {}),
    });
    try {
      return JSON.parse(raw.toString("utf8")) as unknown;
    } catch {
      throw new JiraApiError("Jira API returned invalid JSON", 0, false, null, "invalid_response");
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

  async transitionIssue(issueIdOrKey: string, transitionId: string): Promise<void> {
    if (!/^\d{1,32}$/.test(transitionId)) {
      throw new JiraApiError("Jira transition id was invalid", 0, false, null, "invalid_transition");
    }
    await this.request(
      "POST",
      `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/transitions`,
      { body: { transition: { id: transitionId } } },
    );
  }

  async addIssueComment(issueIdOrKey: string, body: JiraAdfDocument): Promise<{ id: string }> {
    const raw = await this.request(
      "POST",
      `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/comment`,
      { body: { body } },
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8")) as unknown;
    } catch {
      throw new JiraApiError("Jira API returned invalid JSON", 0, false, null, "invalid_response");
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new JiraApiError("Jira comment response was invalid", 0, false, null, "invalid_response");
    }
    const id = (parsed as Record<string, unknown>).id;
    if (typeof id !== "string" || id.length === 0 || id.length > 128) {
      throw new JiraApiError("Jira comment response had no id", 0, false, null, "invalid_response");
    }
    return { id };
  }

  async listIssueComments(issueIdOrKey: string, limit: number = 100): Promise<JiraIssueComment[]> {
    const maxResults = Math.max(1, Math.min(Math.floor(limit), 100));
    const parsed = await this.requestJson(
      `/rest/api/3/issue/${encodeURIComponent(issueIdOrKey)}/comment`,
      { maxResults: String(maxResults), orderBy: "-created" },
    );
    if (typeof parsed !== "object" || parsed === null) {
      throw new JiraApiError("Jira comments response was invalid", 0, false, null, "invalid_response");
    }
    const comments = (parsed as Record<string, unknown>).comments;
    if (!Array.isArray(comments)) {
      throw new JiraApiError("Jira comments response had no comments", 0, false, null, "invalid_response");
    }
    const result: JiraIssueComment[] = [];
    for (const entry of comments.slice(0, 100)) {
      if (typeof entry !== "object" || entry === null) continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.id !== "string" || record.id.length === 0) continue;
      let author: JiraCommentAuthor | undefined;
      if (typeof record.author === "object" && record.author !== null) {
        const rawAuthor = record.author as Record<string, unknown>;
        author = {
          accountId:
            typeof rawAuthor.accountId === "string" && rawAuthor.accountId.length > 0
              ? rawAuthor.accountId.slice(0, 128)
              : null,
          displayName:
            typeof rawAuthor.displayName === "string" && rawAuthor.displayName.length > 0
              ? rawAuthor.displayName.slice(0, 200)
              : null,
          emailAddress:
            typeof rawAuthor.emailAddress === "string" && rawAuthor.emailAddress.length > 0
              ? rawAuthor.emailAddress.slice(0, 320)
              : null,
        };
      }
      const created =
        typeof record.created === "string" && record.created.length > 0
          ? record.created.slice(0, 64)
          : null;
      result.push({
        id: record.id.slice(0, 128),
        body: record.body,
        ...(author !== undefined ? { author } : {}),
        created,
      });
    }
    return result;
  }
}
