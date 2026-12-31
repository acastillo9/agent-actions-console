import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeJiraActor {
  accountId: string;
  displayName: string;
  emailAddress?: string;
}

export interface FakeJiraStatus {
  id: string;
  name: string;
}

export interface FakeJiraHistoryItem {
  field: string;
  fieldtype?: string;
  from?: string;
  fromString?: string;
  to?: string;
  toString?: string;
}

export interface FakeJiraHistory {
  id: string;
  created: string;
  author: FakeJiraActor;
  items: FakeJiraHistoryItem[];
}

export interface FakeJiraIssueInput {
  id?: string;
  key: string;
  projectKey?: string;
  status?: FakeJiraStatus;
  issueType?: string;
  summary?: string;
  description?: unknown;
  updated?: string;
  extraFields?: Record<string, unknown>;
  histories?: FakeJiraHistory[];
  actor?: FakeJiraActor;
}

interface StoredComment {
  id: string;
  body: unknown;
  author: FakeJiraActor;
  created: string;
}

interface StoredIssue {
  id: string;
  key: string;
  projectKey: string;
  status: FakeJiraStatus;
  issueType: string;
  summary: string;
  description: unknown;
  updated: string;
  lastUpdatedMs: number;
  extraFields: Record<string, unknown>;
  histories: FakeJiraHistory[];
  comments: StoredComment[];
}

export interface FakeJiraRecord {
  method: string;
  path: string;
  query: string;
  authorization: string | undefined;
}

export interface FakeJiraOptions {
  serviceAccountEmail: string;
  apiToken: string;
  serviceAccountAccountId?: string;
  readyStatus?: FakeJiraStatus;
  toDoStatus?: FakeJiraStatus;
  transitions?: Array<{ id: string; name: string; to?: FakeJiraStatus }>;
}

export const DEFAULT_JIRA_SERVICE_ACCOUNT: FakeJiraActor = {
  accountId: "svc-account-id",
  displayName: "Jira Service Account",
  emailAddress: "jira-service@example.com",
};

export const DEFAULT_JIRA_READY_STATUS: FakeJiraStatus = {
  id: "10001",
  name: "Ready for Agent",
};

export const DEFAULT_JIRA_TODO_STATUS: FakeJiraStatus = {
  id: "10000",
  name: "To Do",
};

export function signJiraPayload(rawBody: string | Buffer, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

export class FakeJiraServer {
  private readonly server;
  readonly records: FakeJiraRecord[] = [];
  readonly issueGets: string[] = [];
  readonly searchRequests: Array<{ jql: string; maxResults: string | null; startAt: string | null }> = [];
  private readonly issues = new Map<string, StoredIssue>();
  private readonly byKey = new Map<string, string>();
  private readonly serviceAccountEmail: string;
  private readonly apiToken: string;
  private readonly serviceAccountAccountId: string;
  private readonly readyStatus: FakeJiraStatus;
  private readonly toDoStatus: FakeJiraStatus;
  private readonly transitions: Array<{ id: string; name: string; to?: FakeJiraStatus }>;
  private nextIssueId = 20_000;
  private nextHistoryId = 1;
  private issueGetFailuresRemaining = 0;
  private issueGetFailureStatus = 503;
  private searchFailuresRemaining = 0;
  private searchFailureStatus = 503;
  private myselfFailuresRemaining = 0;
  private myselfFailureStatus = 503;
  private transitionsGetFailuresRemaining = 0;
  private transitionsGetFailureStatus = 503;
  private issueGetDelayRemaining = 0;
  private issueGetDelayMs = 0;
  private transitionPostFailures: Array<{
    status: number;
    retryAfterSeconds?: number;
    applyFirst?: boolean;
    issueId?: string;
  }> = [];
  private commentListFailuresRemaining = 0;
  private commentListFailureStatus = 503;
  private commentCreateFailures: Array<{
    status: number;
    retryAfterSeconds?: number;
    createFirst?: boolean;
    issueId?: string;
  }> = [];
  private nextCommentId = 1;
  readonly transitionPosts: Array<{
    issueId: string;
    transitionId: string;
    targetStatus: FakeJiraStatus | null;
    authorization: string | undefined;
  }> = [];
  readonly commentCreateRequests: Array<{
    issueId: string;
    body: unknown;
    authorization: string | undefined;
  }> = [];
  private readonly transitionAuthor: FakeJiraActor;

  constructor(options: FakeJiraOptions) {
    this.serviceAccountEmail = options.serviceAccountEmail;
    this.apiToken = options.apiToken;
    this.serviceAccountAccountId = options.serviceAccountAccountId ?? DEFAULT_JIRA_SERVICE_ACCOUNT.accountId;
    this.transitionAuthor = {
      accountId: this.serviceAccountAccountId,
      displayName: "Jira Service Account",
      emailAddress: this.serviceAccountEmail,
    };
    this.readyStatus = options.readyStatus ?? DEFAULT_JIRA_READY_STATUS;
    this.toDoStatus = options.toDoStatus ?? DEFAULT_JIRA_TODO_STATUS;
    this.transitions = options.transitions ?? [
      { id: "11", name: "Start Progress", to: { id: "10002", name: "In Progress" } },
    ];
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch(() => {
        this.send(response, 500, { errorMessages: ["fake jira error"] });
      });
    });
  }

  get url(): string {
    const address = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  get readyStatusRef(): FakeJiraStatus {
    return this.readyStatus;
  }

  get toDoStatusRef(): FakeJiraStatus {
    return this.toDoStatus;
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    return this.url;
  }

  async close(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.server.closeAllConnections?.();
    await Promise.race([
      closed,
      new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
    ]);
  }

  addIssue(input: FakeJiraIssueInput): { id: string; key: string } {
    const id = input.id ?? String(this.nextIssueId++);
    const updated = input.updated ?? new Date().toISOString();
    const stored: StoredIssue = {
      id,
      key: input.key,
      projectKey: input.projectKey ?? input.key.split("-")[0] ?? "PROJ",
      status: input.status ?? { ...this.toDoStatus },
      issueType: input.issueType ?? "Task",
      summary: input.summary ?? "Jira issue summary",
      description: input.description ?? "Jira issue description",
      updated,
      lastUpdatedMs: Date.parse(updated) || Date.now(),
      extraFields: { ...(input.extraFields ?? {}) },
      histories: [...(input.histories ?? [])],
      comments: [],
    };
    this.issues.set(id, stored);
    this.byKey.set(stored.key, id);
    return { id: stored.id, key: stored.key };
  }

  getIssue(issueIdOrKey: string): StoredIssue | undefined {
    return this.issues.get(issueIdOrKey) ?? this.issues.get(this.byKey.get(issueIdOrKey) ?? "");
  }

  setExtraField(issueIdOrKey: string, fieldId: string, value: unknown): void {
    const issue = this.getIssue(issueIdOrKey);
    if (!issue) throw new Error("Unknown fake Jira issue");
    issue.extraFields[fieldId] = value;
  }

  updateIssue(
    issueIdOrKey: string,
    patch: Partial<Pick<StoredIssue, "summary" | "description" | "issueType" | "projectKey" | "key">> & {
      status?: FakeJiraStatus;
      updated?: string;
      appendHistory?: boolean;
    },
  ): void {
    const issue = this.getIssue(issueIdOrKey);
    if (!issue) throw new Error("Unknown fake Jira issue");
    const previousStatus = issue.status;
    const nextStatus = patch.status ?? issue.status;
    if (patch.summary !== undefined) issue.summary = patch.summary;
    if (patch.description !== undefined) issue.description = patch.description;
    if (patch.issueType !== undefined) issue.issueType = patch.issueType;
    if (patch.projectKey !== undefined) issue.projectKey = patch.projectKey;
    if (patch.key !== undefined) {
      this.byKey.delete(issue.key);
      issue.key = patch.key;
      this.byKey.set(issue.key, issue.id);
    }
    issue.status = nextStatus;
    if (patch.updated !== undefined) {
      issue.updated = patch.updated;
      issue.lastUpdatedMs = Date.parse(patch.updated) || issue.lastUpdatedMs;
    } else {
      issue.lastUpdatedMs = Math.max(Date.now(), issue.lastUpdatedMs + 1_000);
      issue.updated = new Date(issue.lastUpdatedMs).toISOString();
    }
    if (patch.appendHistory === true) {
      this.appendStatusHistory(issue, previousStatus, nextStatus, {
        accountId: "user-editor",
        displayName: "editor",
      });
    }
  }

  addComment(
    issueIdOrKey: string,
    body: unknown,
    author: FakeJiraActor = {
      accountId: "user-1",
      displayName: "Jira User",
      emailAddress: "jira-user@example.com",
    },
    created: string = new Date().toISOString(),
  ): StoredComment {
    const issue = this.getIssue(issueIdOrKey);
    if (!issue) throw new Error("Unknown fake Jira issue");
    const comment: StoredComment = {
      id: `comment-${this.nextCommentId++}`,
      body,
      author,
      created,
    };
    issue.comments.push(comment);
    return comment;
  }

  transitionIssue(
    issueIdOrKey: string,
    toStatus: FakeJiraStatus,
    actor: FakeJiraActor = {
      accountId: "user-1",
      displayName: "Jira User",
      emailAddress: "jira-user@example.com",
    },
    options: { historyId?: string; created?: string; updated?: string } = {},
  ): FakeJiraHistory {
    const issue = this.getIssue(issueIdOrKey);
    if (!issue) throw new Error("Unknown fake Jira issue");
    const fromStatus = issue.status;
    issue.status = toStatus;
    const updated =
      options.updated ??
      new Date(Math.max(Date.now(), issue.lastUpdatedMs + 1_000)).toISOString();
    issue.updated = updated;
    issue.lastUpdatedMs = Date.parse(updated) || issue.lastUpdatedMs;
    const history: FakeJiraHistory = {
      id: options.historyId ?? `history-${this.nextHistoryId++}`,
      created: options.created ?? updated,
      author: actor,
      items: [
        {
          field: "status",
          fieldtype: "jira",
          from: fromStatus.id,
          fromString: fromStatus.name,
          to: toStatus.id,
          toString: toStatus.name,
        },
      ],
    };
    issue.histories.push(history);
    return history;
  }

  private appendStatusHistory(
    issue: StoredIssue,
    fromStatus: FakeJiraStatus,
    toStatus: FakeJiraStatus,
    actor: FakeJiraActor,
  ): FakeJiraHistory {
    const history: FakeJiraHistory = {
      id: `history-${this.nextHistoryId++}`,
      created: issue.updated,
      author: actor,
      items: [
        {
          field: "status",
          fieldtype: "jira",
          from: fromStatus.id,
          fromString: fromStatus.name,
          to: toStatus.id,
          toString: toStatus.name,
        },
      ],
    };
    issue.histories.push(history);
    return history;
  }

  failNextIssueGets(count: number, status = 503): void {
    this.issueGetFailuresRemaining = count;
    this.issueGetFailureStatus = status;
  }

  failNextSearches(count: number, status = 503): void {
    this.searchFailuresRemaining = count;
    this.searchFailureStatus = status;
  }

  failNextMyself(count: number, status = 503): void {
    this.myselfFailuresRemaining = count;
    this.myselfFailureStatus = status;
  }

  failNextTransitionsGets(count: number, status = 503): void {
    this.transitionsGetFailuresRemaining = count;
    this.transitionsGetFailureStatus = status;
  }

  delayNextIssueGets(count: number, delayMs: number): void {
    this.issueGetDelayRemaining = count;
    this.issueGetDelayMs = delayMs;
  }

  failNextTransitionPosts(
    count: number,
    status = 503,
    options: { retryAfterSeconds?: number; applyFirst?: boolean; issueId?: string } = {},
  ): void {
    for (let i = 0; i < count; i += 1) {
      this.transitionPostFailures.push({
        status,
        ...(options.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: options.retryAfterSeconds }
          : {}),
        ...(options.applyFirst === true ? { applyFirst: true } : {}),
        ...(options.issueId !== undefined ? { issueId: options.issueId } : {}),
      });
    }
  }

  failNextCommentLists(count: number, status = 503): void {
    this.commentListFailuresRemaining = count;
    this.commentListFailureStatus = status;
  }

  failNextCommentCreates(
    count: number,
    status = 503,
    options: { retryAfterSeconds?: number; createFirst?: boolean; issueId?: string } = {},
  ): void {
    for (let i = 0; i < count; i += 1) {
      this.commentCreateFailures.push({
        status,
        ...(options.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: options.retryAfterSeconds }
          : {}),
        ...(options.createFirst === true ? { createFirst: true } : {}),
        ...(options.issueId !== undefined ? { issueId: options.issueId } : {}),
      });
    }
  }

  issueStatus(issueIdOrKey: string): FakeJiraStatus | null {
    const issue = this.getIssue(issueIdOrKey);
    return issue ? { ...issue.status } : null;
  }

  issueComments(issueIdOrKey: string): Array<{ id: string; body: unknown }> {
    const issue = this.getIssue(issueIdOrKey);
    if (!issue) throw new Error("Unknown fake Jira issue");
    return issue.comments.map((comment) => ({ id: comment.id, body: comment.body }));
  }

  private applyTransition(
    issue: StoredIssue,
    transition: { id: string; name: string; to?: FakeJiraStatus },
    author: FakeJiraActor,
  ): void {
    const fromStatus = issue.status;
    const toStatus = transition.to ?? issue.status;
    issue.status = { ...toStatus };
    issue.lastUpdatedMs = Math.max(Date.now(), issue.lastUpdatedMs + 1_000);
    issue.updated = new Date(issue.lastUpdatedMs).toISOString();
    issue.histories.push({
      id: `history-${this.nextHistoryId++}`,
      created: issue.updated,
      author,
      items: [
        {
          field: "status",
          fieldtype: "jira",
          from: fromStatus.id,
          fromString: fromStatus.name,
          to: toStatus.id,
          toString: toStatus.name,
        },
      ],
    });
  }

  buildIssueForWebhook(
    issueIdOrKey: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const issue = this.getIssue(issueIdOrKey);
    if (!issue) throw new Error("Unknown fake Jira issue");
    const base: Record<string, unknown> = {
      id: issue.id,
      key: issue.key,
      self: `${this.url}/rest/api/3/issue/${encodeURIComponent(issue.id)}`,
      fields: {
        summary: issue.summary,
        description: issue.description,
        status: { id: issue.status.id, name: issue.status.name },
        issuetype: { id: "10001", name: issue.issueType },
        project: {
          id: "10000",
          key: issue.projectKey,
          name: issue.projectKey,
          self: `${this.url}/rest/api/3/project/${encodeURIComponent(issue.projectKey)}`,
        },
        updated: issue.updated,
        ...issue.extraFields,
      },
    };
    return { ...base, ...overrides };
  }

  buildIssueUpdatedPayload(
    issueIdOrKey: string,
    options: {
      history?: FakeJiraHistory;
      historyId?: string;
      actor?: FakeJiraActor;
      timestamp?: number;
      webhookEvent?: string;
      issue?: Record<string, unknown>;
      changelogId?: string;
      item?: FakeJiraHistoryItem;
      includeChangelog?: boolean;
    } = {},
  ): Record<string, unknown> {
    const issue = this.getIssue(issueIdOrKey);
    if (!issue) throw new Error("Unknown fake Jira issue");
    const history =
      options.history ??
      issue.histories.at(-1) ?? {
        id: options.historyId ?? "history-manual",
        created: issue.updated,
        author: {
          accountId: "user-1",
          displayName: "Jira User",
          emailAddress: "jira-user@example.com",
        },
        items: [
          {
            field: "status",
            fieldtype: "jira",
            from: this.toDoStatus.id,
            fromString: this.toDoStatus.name,
            to: this.readyStatus.id,
            toString: this.readyStatus.name,
          },
        ],
      };
    const items = options.item !== undefined ? [options.item] : history.items;
    return {
      timestamp: options.timestamp ?? Date.now(),
      webhookEvent: options.webhookEvent ?? "jira:issue_updated",
      user: options.actor ?? history.author,
      issue: options.issue ?? this.buildIssueForWebhook(issue.id),
      ...(options.includeChangelog === false
        ? {}
        : {
            changelog: {
              id: options.changelogId ?? history.id,
              items,
            },
          }),
    };
  }

  private send(
    response: ServerResponse,
    status: number,
    body?: unknown,
    headers?: Record<string, string>,
  ): void {
    response.statusCode = status;
    if (headers !== undefined) {
      for (const [key, value] of Object.entries(headers)) response.setHeader(key, value);
    }
    if (body === undefined) {
      response.end();
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(body));
  }

  private failureHeaders(
    retryAfterSeconds: number | undefined,
  ): Record<string, string> | undefined {
    return retryAfterSeconds === undefined
      ? undefined
      : { "retry-after": String(retryAfterSeconds) };
  }

  private readBody(request: IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
  }

  private authorized(request: IncomingMessage): boolean {
    const expected = `Basic ${Buffer.from(
      `${this.serviceAccountEmail}:${this.apiToken}`,
      "utf8",
    ).toString("base64")}`;
    return request.headers.authorization === expected;
  }

  private serializeIssue(issue: StoredIssue): Record<string, unknown> {
    return {
      id: issue.id,
      key: issue.key,
      self: `${this.url}/rest/api/3/issue/${encodeURIComponent(issue.id)}`,
      fields: {
        summary: issue.summary,
        description: issue.description,
        status: { id: issue.status.id, name: issue.status.name },
        issuetype: { id: "10001", name: issue.issueType },
        project: {
          id: "10000",
          key: issue.projectKey,
          name: issue.projectKey,
          self: `${this.url}/rest/api/3/project/${encodeURIComponent(issue.projectKey)}`,
        },
        updated: issue.updated,
        ...issue.extraFields,
      },
      changelog: {
        histories: issue.histories,
      },
    };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const method = request.method ?? "GET";
    const path = url.pathname;
    const rawBody = await this.readBody(request);
    this.records.push({
      method,
      path,
      query: url.search,
      authorization: request.headers.authorization,
    });
    if (path === "/rest/api/3/myself" && method === "GET") {
      if (!this.authorized(request)) {
        this.send(response, 401, { errorMessages: ["Unauthorized"] });
        return;
      }
      if (this.myselfFailuresRemaining > 0) {
        this.myselfFailuresRemaining -= 1;
        this.send(response, this.myselfFailureStatus, { errorMessages: ["Simulated myself failure"] });
        return;
      }
      this.send(response, 200, {
        accountId: this.serviceAccountAccountId,
        displayName: "Jira Service Account",
        emailAddress: this.serviceAccountEmail,
      });
      return;
    }
    if (path === "/rest/api/3/search" && method === "GET") {
      if (!this.authorized(request)) {
        this.send(response, 401, { errorMessages: ["Unauthorized"] });
        return;
      }
      const jql = url.searchParams.get("jql") ?? "";
      const maxResultsRaw = url.searchParams.get("maxResults");
      const startAt = url.searchParams.get("startAt");
      this.searchRequests.push({ jql, maxResults: maxResultsRaw, startAt });
      if (this.searchFailuresRemaining > 0) {
        this.searchFailuresRemaining -= 1;
        this.send(response, this.searchFailureStatus, { errorMessages: ["Simulated search failure"] });
        return;
      }
      const projectMatch = /project\s+IN\s*\(([^)]*)\)/i.exec(jql);
      const projects = new Set<string>();
      if (projectMatch?.[1] !== undefined) {
        for (const part of projectMatch[1].split(",")) {
          const trimmed = part.trim();
          if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
            projects.add(trimmed.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\\\", "\\"));
          }
        }
      }
      const statusMatch = /status\s*=\s*"((?:\\.|[^"])*)"/i.exec(jql);
      const statusName =
        statusMatch?.[1]?.replaceAll('\\"', '"').replaceAll("\\\\", "\\") ?? this.readyStatus.name;
      const maxResults = Math.max(
        1,
        Math.min(Number(maxResultsRaw ?? "50") || 50, 100),
      );
      const matching = [...this.issues.values()]
        .filter(
          (issue) =>
            (projects.size === 0 || projects.has(issue.projectKey)) &&
            issue.status.name === statusName,
        )
        .sort((a, b) => a.updated.localeCompare(b.updated))
        .slice(0, maxResults)
        .map((issue) => ({
          id: issue.id,
          key: issue.key,
          fields: {
            status: { id: issue.status.id, name: issue.status.name },
            updated: issue.updated,
            project: { id: "10000", key: issue.projectKey, name: issue.projectKey },
            issuetype: { id: "10001", name: issue.issueType },
          },
        }));
      this.send(response, 200, {
        issues: matching,
        startAt: Number(startAt ?? "0") || 0,
        maxResults,
        total: matching.length,
      });
      return;
    }
    const transitionsMatch = /^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/.exec(path);
    if (transitionsMatch && method === "GET") {
      if (!this.authorized(request)) {
        this.send(response, 401, { errorMessages: ["Unauthorized"] });
        return;
      }
      if (this.transitionsGetFailuresRemaining > 0) {
        this.transitionsGetFailuresRemaining -= 1;
        if (this.transitionsGetFailureStatus === 0) {
          request.socket.destroy();
          return;
        }
        this.send(response, this.transitionsGetFailureStatus, {
          errorMessages: ["Simulated transitions failure"],
        });
        return;
      }
      const issue = this.getIssue(decodeURIComponent(transitionsMatch[1] ?? ""));
      if (!issue) {
        this.send(response, 404, { errorMessages: ["Issue does not exist"] });
        return;
      }
      this.send(response, 200, {
        transitions: this.transitions.map((transition) => ({
          id: transition.id,
          name: transition.name,
          ...(transition.to !== undefined ? { to: transition.to } : {}),
        })),
      });
      return;
    }
    if (transitionsMatch && method === "POST") {
      if (!this.authorized(request)) {
        this.send(response, 401, { errorMessages: ["Unauthorized"] });
        return;
      }
      const identifier = decodeURIComponent(transitionsMatch[1] ?? "");
      const issue = this.getIssue(identifier);
      if (!issue) {
        this.send(response, 404, { errorMessages: ["Issue does not exist"] });
        return;
      }
      let parsed: { transition?: { id?: unknown } } = {};
      try {
        parsed = JSON.parse(rawBody || "{}") as { transition?: { id?: unknown } };
      } catch {
        this.send(response, 400, { errorMessages: ["Invalid JSON"] });
        return;
      }
      const transitionId =
        typeof parsed.transition?.id === "string" ? parsed.transition.id : null;
      if (transitionId === null) {
        this.send(response, 400, { errorMessages: ["Transition id is required"] });
        return;
      }
      const transition = this.transitions.find((candidate) => candidate.id === transitionId);
      const failureIndex = this.transitionPostFailures.findIndex(
        (entry) => entry.issueId === undefined || entry.issueId === issue.id,
      );
      const failure =
        failureIndex >= 0 ? this.transitionPostFailures.splice(failureIndex, 1)[0] : undefined;
      if (failure !== undefined && failure.status !== 0) {
        if (failure.applyFirst === true && transition !== undefined) {
          this.applyTransition(issue, transition, this.transitionAuthor);
        }
        this.send(
          response,
          failure.status,
          { errorMessages: ["Simulated transition failure"] },
          this.failureHeaders(failure.retryAfterSeconds),
        );
        return;
      }
      if (failure?.status === 0) {
        request.socket.destroy();
        return;
      }
      if (transition === undefined) {
        this.send(response, 422, { errorMessages: ["Transition is not valid for this issue"] });
        return;
      }
      this.applyTransition(issue, transition, this.transitionAuthor);
      this.transitionPosts.push({
        issueId: issue.id,
        transitionId,
        targetStatus: transition.to ? { ...transition.to } : null,
        authorization: request.headers.authorization,
      });
      this.send(response, 204);
      return;
    }
    const commentsMatch = /^\/rest\/api\/3\/issue\/([^/]+)\/comment$/.exec(path);
    if (commentsMatch && method === "GET") {
      if (!this.authorized(request)) {
        this.send(response, 401, { errorMessages: ["Unauthorized"] });
        return;
      }
      if (this.commentListFailuresRemaining > 0) {
        this.commentListFailuresRemaining -= 1;
        if (this.commentListFailureStatus === 0) {
          request.socket.destroy();
          return;
        }
        this.send(response, this.commentListFailureStatus, {
          errorMessages: ["Simulated comment list failure"],
        });
        return;
      }
      const issue = this.getIssue(decodeURIComponent(commentsMatch[1] ?? ""));
      if (!issue) {
        this.send(response, 404, { errorMessages: ["Issue does not exist"] });
        return;
      }
      const ordered = [...issue.comments].reverse();
      this.send(response, 200, {
        comments: ordered.map((comment) => ({
          id: comment.id,
          author: comment.author,
          body: comment.body,
          created: comment.created,
        })),
        total: ordered.length,
        startAt: 0,
        maxResults: 100,
      });
      return;
    }
    if (commentsMatch && method === "POST") {
      if (!this.authorized(request)) {
        this.send(response, 401, { errorMessages: ["Unauthorized"] });
        return;
      }
      const issue = this.getIssue(decodeURIComponent(commentsMatch[1] ?? ""));
      if (!issue) {
        this.send(response, 404, { errorMessages: ["Issue does not exist"] });
        return;
      }
      let parsed: { body?: unknown } = {};
      try {
        parsed = JSON.parse(rawBody || "{}") as { body?: unknown };
      } catch {
        this.send(response, 400, { errorMessages: ["Invalid JSON"] });
        return;
      }
      if (parsed.body === undefined) {
        this.send(response, 400, { errorMessages: ["Comment body is required"] });
        return;
      }
      this.commentCreateRequests.push({
        issueId: issue.id,
        body: parsed.body,
        authorization: request.headers.authorization,
      });
      const failureIndex = this.commentCreateFailures.findIndex(
        (entry) => entry.issueId === undefined || entry.issueId === issue.id,
      );
      const failure =
        failureIndex >= 0 ? this.commentCreateFailures.splice(failureIndex, 1)[0] : undefined;
      const createComment = (): StoredComment => {
        const comment: StoredComment = {
          id: `comment-${this.nextCommentId++}`,
          body: parsed.body,
          author: this.transitionAuthor,
          created: new Date().toISOString(),
        };
        issue.comments.push(comment);
        return comment;
      };
      if (failure !== undefined && failure.status !== 0) {
        if (failure.createFirst === true) createComment();
        this.send(
          response,
          failure.status,
          { errorMessages: ["Simulated comment create failure"] },
          this.failureHeaders(failure.retryAfterSeconds),
        );
        return;
      }
      if (failure?.status === 0) {
        request.socket.destroy();
        return;
      }
      const comment = createComment();
      this.send(response, 201, { id: comment.id, body: comment.body });
      return;
    }
    const issueMatch = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(path);
    if (issueMatch && method === "GET") {
      if (!this.authorized(request)) {
        this.send(response, 401, { errorMessages: ["Unauthorized"] });
        return;
      }
      const identifier = decodeURIComponent(issueMatch[1] ?? "");
      this.issueGets.push(identifier);
      if (this.issueGetDelayRemaining > 0) {
        this.issueGetDelayRemaining -= 1;
        await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, this.issueGetDelayMs));
        if (response.destroyed || request.socket.destroyed) return;
      }
      if (this.issueGetFailuresRemaining > 0) {
        this.issueGetFailuresRemaining -= 1;
        this.send(response, this.issueGetFailureStatus, { errorMessages: ["Simulated issue failure"] });
        return;
      }
      const issue = this.getIssue(identifier);
      if (!issue) {
        this.send(response, 404, { errorMessages: ["Issue does not exist"] });
        return;
      }
      this.send(response, 200, this.serializeIssue(issue));
      return;
    }
    this.send(response, 404, { errorMessages: ["Not Found"] });
  }
}

export interface SendWebhookOptions {
  secret: string;
  deliveryId: string;
  payload?: unknown;
  rawBody?: string | Buffer;
  signature?: string | null;
  contentType?: string | null;
}

export async function sendJiraWebhook(
  controlPlaneUrl: string,
  options: SendWebhookOptions,
): Promise<{ status: number; body: unknown; text: string }> {
  const raw =
    options.rawBody !== undefined
      ? typeof options.rawBody === "string"
        ? Buffer.from(options.rawBody, "utf8")
        : options.rawBody
      : Buffer.from(JSON.stringify(options.payload ?? {}), "utf8");
  const signature =
    options.signature === null
      ? null
      : options.signature !== undefined
        ? options.signature
        : signJiraPayload(raw, options.secret);
  const headers: Record<string, string> = {
    "X-Atlassian-Webhook-Identifier": options.deliveryId,
  };
  if (options.contentType !== null) {
    headers["Content-Type"] = options.contentType ?? "application/json";
  }
  if (signature !== null) headers["X-Hub-Signature"] = signature;
  const response = await fetch(`${controlPlaneUrl}/api/integrations/jira/webhook`, {
    method: "POST",
    headers,
    body: raw as unknown as BodyInit,
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    // Keep raw text for non-JSON responses.
  }
  return { status: response.status, body, text };
}
