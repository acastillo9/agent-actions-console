import { createSign } from "node:crypto";
import type { ControlPlaneConfig } from "../config.js";

export class GitHubApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number = 0) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
  }
}

export type GitHubPermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

export interface GitHubUser {
  id: number;
  login: string;
}

export interface GitHubRepositoryAccess {
  permission: GitHubPermission;
  repositoryId: number | null;
}

export interface GitHubRepositoryInfo {
  id: number;
  owner: string;
  name: string;
  fullName: string;
  fork: boolean;
}

export interface GitHubOAuthTokens {
  accessToken: string;
  tokenType: string;
  scope: string | null;
  refreshToken: string | null;
  expiresInSeconds: number | null;
}

interface FetchResponseLike {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: AsyncIterable<Uint8Array> | null;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<FetchResponseLike>;

function base64Url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

function stableTokenRequestKey(
  permissions: Record<string, "read" | "write">,
  repositoryNames: string[],
): string {
  const sortedPermissions = Object.fromEntries(
    Object.entries(permissions).sort(([a], [b]) => a.localeCompare(b)),
  );
  return `${JSON.stringify(sortedPermissions)}:${repositoryNames.join(",")}`;
}

function permissionFromObject(value: unknown): GitHubPermission | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.role_name === "string") {
    const normalized = record.role_name.toLowerCase();
    if (["admin", "maintain", "write", "triage", "read"].includes(normalized)) {
      return normalized as GitHubPermission;
    }
    if (normalized === "push") return "write";
    if (normalized === "pull") return "read";
    if (normalized === "none") return "none";
  }
  if (typeof record.permission === "string") {
    const normalized = record.permission.toLowerCase();
    if (normalized === "push") return "write";
    if (normalized === "pull") return "read";
    if (["admin", "maintain", "write", "triage", "read", "none"].includes(normalized)) {
      return normalized as GitHubPermission;
    }
  }
  const permissions = record.permissions;
  if (typeof permissions === "object" && permissions !== null) {
    const p = permissions as Record<string, unknown>;
    if (p.admin === true) return "admin";
    if (p.maintain === true) return "maintain";
    if (p.push === true) return "write";
    if (p.triage === true) return "triage";
    if (p.pull === true) return "read";
    return "none";
  }
  return null;
}

export class GitHubClient {
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly installationTokens = new Map<
    string,
    { token: string; expiresAtMs: number }
  >();

  constructor(
    private readonly config: ControlPlaneConfig,
    options: { fetchImpl?: FetchLike; now?: () => number } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch.bind(globalThis) as unknown as FetchLike);
    this.now = options.now ?? Date.now;
  }

  private ensureOAuth() {
    if (!this.config.githubOAuth) {
      throw new GitHubApiError("GitHub OAuth is not configured");
    }
    return this.config.githubOAuth;
  }

  private ensureApp() {
    if (!this.config.githubApp) {
      throw new GitHubApiError("GitHub App is not configured");
    }
    return this.config.githubApp;
  }

  private async request(
    url: string,
    init: RequestInit,
    timeoutMs: number = 10_000,
  ): Promise<FetchResponseLike> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch {
      throw new GitHubApiError("GitHub API request failed");
    } finally {
      clearTimeout(timer);
    }
  }

  // The abort deadline covers the body as well as headers, including token acquisition.
  private async feedbackRequest(url: string, init: RequestInit): Promise<FetchResponseLike> {
    try {
      const response = await this.fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10_000) });
      if (response.status === 204 && !response.body) return response;
      if (!response.body) throw new GitHubApiError("Missing GitHub response", response.status);
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) throw new GitHubApiError("GitHub response too large", 413);
        chunks.push(Buffer.from(chunk));
      }
      const text = Buffer.concat(chunks).toString("utf8");
      return { ok: response.ok, status: response.status, json: async () => JSON.parse(text), text: async () => text };
    } catch (error) {
      if (error instanceof GitHubApiError) throw error;
      throw new GitHubApiError("GitHub feedback request failed");
    }
  }

  buildAuthorizeUrl(state: string, redirectUrl?: string): string {
    const oauth = this.ensureOAuth();
    const url = new URL("/login/oauth/authorize", `${oauth.baseUrl}/`);
    url.searchParams.set("client_id", oauth.clientId);
    url.searchParams.set("redirect_uri", redirectUrl ?? oauth.redirectUrl);
    url.searchParams.set("state", state);
    if (oauth.scope.length > 0) url.searchParams.set("scope", oauth.scope);
    return url.toString();
  }

  private async parseOAuthTokenResponse(
    response: FetchResponseLike,
    label: string,
  ): Promise<GitHubOAuthTokens> {
    if (!response.ok) {
      throw new GitHubApiError(`GitHub OAuth ${label} failed with HTTP ${response.status}`, response.status);
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new GitHubApiError(`GitHub OAuth ${label} returned invalid JSON`, response.status);
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new GitHubApiError(`GitHub OAuth ${label} returned an invalid response`, response.status);
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.error === "string") {
      // GitHub returns HTTP 200 with { error: "bad_refresh_token" } on rejected OAuth payloads.
      const errorStatus = response.status >= 400 ? response.status : 401;
      throw new GitHubApiError(`GitHub OAuth error: ${record.error.slice(0, 80)}`, errorStatus);
    }
    if (typeof record.access_token !== "string" || record.access_token.length === 0) {
      throw new GitHubApiError(`GitHub OAuth ${label} returned no access token`, response.status);
    }
    const refreshToken =
      typeof record.refresh_token === "string" && record.refresh_token.length > 0
        ? record.refresh_token
        : null;
    const expiresInSeconds =
      typeof record.expires_in === "number" &&
      Number.isFinite(record.expires_in) &&
      record.expires_in > 0
        ? Math.floor(record.expires_in)
        : null;
    return {
      accessToken: record.access_token,
      tokenType: typeof record.token_type === "string" ? record.token_type : "bearer",
      scope: typeof record.scope === "string" ? record.scope : null,
      refreshToken,
      expiresInSeconds,
    };
  }

  async exchangeOAuthCode(code: string): Promise<GitHubOAuthTokens> {
    const oauth = this.ensureOAuth();
    const url = new URL("/login/oauth/access_token", `${oauth.baseUrl}/`);
    const body = new URLSearchParams({
      client_id: oauth.clientId,
      client_secret: oauth.clientSecret,
      code,
      redirect_uri: oauth.redirectUrl,
    });
    const response = await this.request(url.toString(), {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "agent-actions-console",
      },
      body: body.toString(),
    });
    return this.parseOAuthTokenResponse(response, "token exchange");
  }

  async refreshOAuthToken(refreshToken: string): Promise<GitHubOAuthTokens> {
    const oauth = this.ensureOAuth();
    const url = new URL("/login/oauth/access_token", `${oauth.baseUrl}/`);
    const body = new URLSearchParams({
      client_id: oauth.clientId,
      client_secret: oauth.clientSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    const response = await this.request(url.toString(), {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "agent-actions-console",
      },
      body: body.toString(),
    });
    return this.parseOAuthTokenResponse(response, "token refresh");
  }

  private apiHeaders(token: string): Record<string, string> {
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "agent-actions-console",
    };
  }

  async getAuthenticatedUser(accessToken: string): Promise<GitHubUser> {
    const apiBase = this.ensureOAuth().apiBaseUrl;
    const response = await this.request(`${apiBase}/user`, {
      method: "GET",
      headers: this.apiHeaders(accessToken),
    });
    if (!response.ok) {
      throw new GitHubApiError(`GitHub user lookup failed with HTTP ${response.status}`, response.status);
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new GitHubApiError("GitHub user lookup returned invalid JSON", response.status);
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new GitHubApiError("GitHub user lookup returned an invalid response", response.status);
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.id !== "number" || !Number.isSafeInteger(record.id) || record.id <= 0) {
      throw new GitHubApiError("GitHub user lookup returned no numeric user id", response.status);
    }
    if (typeof record.login !== "string" || !/^[A-Za-z0-9-]{1,100}$/.test(record.login)) {
      throw new GitHubApiError("GitHub user lookup returned no valid login", response.status);
    }
    return { id: record.id, login: record.login };
  }

  async getRepositoryAccess(
    accessToken: string,
    owner: string,
    name: string,
    login?: string,
  ): Promise<GitHubRepositoryAccess> {
    const apiBase = this.ensureOAuth().apiBaseUrl;
    const repoUrl = `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    const response = await this.request(repoUrl, {
      method: "GET",
      headers: this.apiHeaders(accessToken),
    });
    if (response.status === 404) return { permission: "none", repositoryId: null };
    if (!response.ok) {
      throw new GitHubApiError(`GitHub repository lookup failed with HTTP ${response.status}`, response.status);
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new GitHubApiError("GitHub repository lookup returned invalid JSON", response.status);
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new GitHubApiError("GitHub repository lookup returned an invalid response", response.status);
    }
    const record = parsed as Record<string, unknown>;
    const repositoryId =
      typeof record.id === "number" && Number.isSafeInteger(record.id) && record.id > 0
        ? record.id
        : null;
    let permission = permissionFromObject(record);
    if (typeof record.role_name === "string") {
      permission = permissionFromObject({ role_name: record.role_name });
    }
    if (permission === null && login !== undefined && login.length > 0) {
      const collaboratorUrl = `${repoUrl}/collaborators/${encodeURIComponent(login)}/permission`;
      const collaborator = await this.request(collaboratorUrl, {
        method: "GET",
        headers: this.apiHeaders(accessToken),
      });
      if (collaborator.status === 404) return { permission: "none", repositoryId };
      if (!collaborator.ok) {
        throw new GitHubApiError(
          `GitHub repository permission lookup failed with HTTP ${collaborator.status}`,
          collaborator.status,
        );
      }
      let collaboratorJson: unknown;
      try {
        collaboratorJson = await collaborator.json();
      } catch {
        throw new GitHubApiError("GitHub repository permission lookup returned invalid JSON", collaborator.status);
      }
      permission = permissionFromObject(collaboratorJson) ?? "none";
    }
    return { permission: permission ?? "none", repositoryId };
  }

  private createAppJwt(): string {
    const app = this.ensureApp();
    const nowSeconds = Math.floor(this.now() / 1000);
    const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = base64Url(
      JSON.stringify({
        iss: app.appId,
        iat: nowSeconds - 30,
        exp: nowSeconds + 540,
      }),
    );
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${payload}`);
    signer.end();
    const signature = signer.sign(app.privateKeyPem);
    return `${header}.${payload}.${base64Url(signature)}`;
  }

  private appRequest(feedback = false) {
    return feedback ? this.feedbackRequest.bind(this) : this.request.bind(this);
  }

  private async getInstallationToken(
    owner: string,
    name: string,
    options: {
      permissions: Record<string, "read" | "write">;
      repositoryNames?: string[];
      feedback?: boolean;
    } = { permissions: { actions: "write" } },
  ): Promise<{ token: string; expiresAtMs: number; installationId: number }> {
    const apiBase = this.ensureApp().apiBaseUrl;
    const appJwt = this.createAppJwt();
    const request = this.appRequest(options.feedback);
    const installationResponse = await request(
      `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`,
      {
        method: "GET",
        headers: this.apiHeaders(appJwt),
      },
    );
    if (!installationResponse.ok) {
      throw new GitHubApiError(
        `GitHub App installation lookup failed with HTTP ${installationResponse.status}`,
        installationResponse.status,
      );
    }
    const invalidInstallationStatus = options.feedback ? 502 : installationResponse.status;
    let installationJson: unknown;
    try {
      installationJson = await installationResponse.json();
    } catch {
      throw new GitHubApiError("GitHub App installation lookup returned invalid JSON", invalidInstallationStatus);
    }
    const installationId =
      typeof installationJson === "object" &&
      installationJson !== null &&
      typeof (installationJson as Record<string, unknown>).id === "number"
        ? ((installationJson as Record<string, unknown>).id as number)
        : null;
    if (installationId === null || !Number.isSafeInteger(installationId) || installationId <= 0) {
      throw new GitHubApiError("GitHub App installation lookup returned no installation id", invalidInstallationStatus);
    }
    const repositoryNames = options.repositoryNames === undefined
      ? []
      : [...new Set(options.repositoryNames.map((repo) => repo.toLowerCase()))].sort();
    // Feedback must not reuse a token obtained under the ordinary redirect policy.
    const scope = stableTokenRequestKey(options.permissions, repositoryNames);
    const cacheKey = `${options.feedback ? "feedback:" : ""}${installationId}:${scope}`;
    const cached = this.installationTokens.get(cacheKey);
    if (cached !== undefined && cached.expiresAtMs - 60_000 > this.now()) {
      return { token: cached.token, expiresAtMs: cached.expiresAtMs, installationId };
    }
    const tokenResponse = await request(
      `${apiBase}/app/installations/${installationId}/access_tokens`,
      {
        method: "POST",
        headers: {
          ...this.apiHeaders(this.createAppJwt()),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          // Never exceed the App's configured least-privilege permissions.
          permissions: options.permissions,
          ...(repositoryNames.length > 0 ? { repositories: options.repositoryNames } : {}),
        }),
      },
    );
    if (!tokenResponse.ok) {
      throw new GitHubApiError(
        `GitHub App installation token request failed with HTTP ${tokenResponse.status}`,
        tokenResponse.status,
      );
    }
    const invalidTokenStatus = options.feedback ? 502 : tokenResponse.status;
    let tokenJson: unknown;
    try {
      tokenJson = await tokenResponse.json();
    } catch {
      throw new GitHubApiError("GitHub App installation token response was invalid JSON", invalidTokenStatus);
    }
    if (typeof tokenJson !== "object" || tokenJson === null) {
      throw new GitHubApiError("GitHub App installation token response was invalid", invalidTokenStatus);
    }
    const record = tokenJson as Record<string, unknown>;
    if (typeof record.token !== "string" || record.token.length === 0) {
      throw new GitHubApiError("GitHub App installation token response had no token", invalidTokenStatus);
    }
    const expiresAt =
      typeof record.expires_at === "string" && !Number.isNaN(Date.parse(record.expires_at))
        ? Date.parse(record.expires_at)
        : this.now() + 50 * 60 * 1000;
    this.installationTokens.set(cacheKey, { token: record.token, expiresAtMs: expiresAt });
    return { token: record.token, expiresAtMs: expiresAt, installationId };
  }

  async createFeedbackReader(owner: string, name: string): Promise<(path: string) => Promise<unknown>> {
    const { token } = await this.getInstallationToken(owner, name, {
      permissions: { pull_requests: "read", checks: "read", actions: "read", metadata: "read" },
      repositoryNames: [name],
      feedback: true,
    });
    const base = `${this.ensureApp().apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    return async (path) => {
      if (!/^[a-zA-Z0-9_/?=&-]+$/.test(path)) throw new GitHubApiError("Invalid feedback path", 400);
      const response = await this.feedbackRequest(`${base}/${path}`, { method: "GET", headers: this.apiHeaders(token) });
      if (!response.ok) throw new GitHubApiError("GitHub feedback lookup failed", response.status);
      try {
        return await response.json();
      } catch {
        throw new GitHubApiError("Invalid GitHub feedback response", 502);
      }
    };
  }

  async createRepositoryCheckoutToken(repository: {
    owner: string;
    name: string;
    id: number;
  }): Promise<{ token: string; expiresAt: string; repository: { owner: string; name: string; id: number } }> {
    const { token, expiresAtMs } = await this.getInstallationToken(
      repository.owner,
      repository.name,
      {
        permissions: { contents: "read" },
        repositoryNames: [repository.name],
      },
    );
    return {
      token,
      expiresAt: new Date(expiresAtMs).toISOString(),
      repository: {
        owner: repository.owner,
        name: repository.name,
        id: repository.id,
      },
    };
  }

  async getRepositoryInfo(
    owner: string,
    name: string,
    { feedback = false }: { feedback?: boolean } = {},
  ): Promise<GitHubRepositoryInfo> {
    const { token } = await this.getInstallationToken(owner, name, {
      permissions: { contents: "read" },
      repositoryNames: [name],
      feedback,
    });
    const apiBase = this.ensureApp().apiBaseUrl;
    const request = this.appRequest(feedback);
    const response = await request(
      `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      { method: "GET", headers: this.apiHeaders(token) },
    );
    if (!response.ok) {
      throw new GitHubApiError(`GitHub repository lookup failed with HTTP ${response.status}`, response.status);
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new GitHubApiError("GitHub repository lookup returned invalid JSON", response.status);
    }
    if (typeof parsed !== "object" || parsed === null) {
      throw new GitHubApiError("GitHub repository lookup returned an invalid response", response.status);
    }
    const record = parsed as Record<string, unknown>;
    const repoOwner =
      typeof record.owner === "object" && record.owner !== null &&
      typeof (record.owner as Record<string, unknown>).login === "string"
        ? ((record.owner as Record<string, unknown>).login as string)
        : "";
    const repoName = typeof record.name === "string" ? record.name : "";
    const fullName = typeof record.full_name === "string" ? record.full_name : `${repoOwner}/${repoName}`;
    if (
      typeof record.id !== "number" ||
      !Number.isSafeInteger(record.id) ||
      record.id <= 0 ||
      repoOwner === "" ||
      repoName === ""
    ) {
      throw new GitHubApiError("GitHub repository lookup returned incomplete metadata", response.status);
    }
    return {
      id: record.id,
      owner: repoOwner,
      name: repoName,
      fullName,
      fork: record.fork === true,
    };
  }

  async dispatchWorkflow(
    owner: string,
    name: string,
    workflowRef: string,
    inputs: Record<string, string>,
    { feedback = false }: { feedback?: boolean } = {},
  ): Promise<void> {
    const workflowFile = this.config.githubOidc?.workflowFile ?? this.config.workflowFile;
    const workflowName = workflowFile.split("/").at(-1) ?? workflowFile;
    const { token } = await this.getInstallationToken(owner, name, {
      permissions: { actions: "write" },
      repositoryNames: [name],
      feedback,
    });
    const apiBase = this.ensureApp().apiBaseUrl;
    const branch = workflowRef.startsWith("refs/heads/")
      ? workflowRef.slice("refs/heads/".length)
      : workflowRef;
    const request = this.appRequest(feedback);
    const response = await request(
      `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/workflows/${encodeURIComponent(workflowName)}/dispatches`,
      {
        method: "POST",
        headers: { ...this.apiHeaders(token), "Content-Type": "application/json" },
        body: JSON.stringify({ ref: branch, inputs }),
      },
    );
    if (!response.ok) {
      throw new GitHubApiError(
        `GitHub workflow dispatch failed with HTTP ${response.status}`,
        response.status,
      );
    }
  }

  async cancelWorkflowRun(owner: string, name: string, githubRunId: number): Promise<void> {
    const { token } = await this.getInstallationToken(owner, name, {
      permissions: { actions: "write" },
      repositoryNames: [name],
    });
    const apiBase = this.ensureApp().apiBaseUrl;
    const response = await this.request(
      `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs/${githubRunId}/cancel`,
      {
        method: "POST",
        headers: this.apiHeaders(token),
      },
    );
    if (!response.ok) {
      throw new GitHubApiError(
        `GitHub workflow cancel failed with HTTP ${response.status}`,
        response.status,
      );
    }
  }
}
