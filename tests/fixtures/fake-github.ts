import { createHmac, createVerify, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export function sendGitHubFeedback(
  controlPlaneUrl: string,
  secret: string,
  event: string,
  payload: Record<string, unknown>,
): Promise<Response> {
  const body = JSON.stringify(payload);
  return fetch(`${controlPlaneUrl}/api/integrations/github/webhook`, {
    method: "POST", body,
    headers: {
      "content-type": "application/json",
      "x-github-delivery": randomUUID(),
      "x-github-event": event,
      "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
    },
  });
}

export interface FakeOAuthUser {
  id: number;
  login: string;
}

export interface FakeRepositoryPermission {
  repositoryId: number;
  permission: "admin" | "maintain" | "write" | "triage" | "read" | "none";
}

export interface FakeGitHubRecord {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface FakePullRequest {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  merged: boolean;
  html_url: string;
  repository: { id: number; full_name: string };
  base: {
    ref: string;
    sha: string;
    repo: { id: number; full_name: string; fork: boolean };
  };
  head: {
    ref: string;
    sha: string;
    repo: { id: number; full_name: string; fork: boolean };
  };
  owner: string;
  name: string;
}

export interface FakeGitHubOptions {
  jwks?: { keys: unknown[] };
  appPublicKeyPem?: string;
  publisherAppId?: string;
  publisherAppPublicKeyPem?: string;
  codes?: Record<string, { accessToken: string; user: FakeOAuthUser }>;
  installationId?: number;
}

type PermissionResolver = (
  accessToken: string,
  owner: string,
  name: string,
) => FakeRepositoryPermission | Promise<FakeRepositoryPermission>;

interface InstallationTokenRecord {
  repositories: string[];
  appId: string | null;
  permissions: Record<string, unknown> | null;
}

export class FakeGitHubServer {
  private readonly server;
  readonly records: FakeGitHubRecord[] = [];
  readonly dispatchRequests: Array<{
    owner: string;
    name: string;
    workflow: string;
    ref: string;
    inputs: Record<string, string>;
    authorization: string | undefined;
  }> = [];
  readonly cancelRequests: Array<{
    owner: string;
    name: string;
    runId: string;
    authorization: string | undefined;
  }> = [];
  readonly installationTokenRequests: Array<{
    installationId: string;
    authorization: string | undefined;
    appId?: string | null;
    permissions?: Record<string, unknown> | null;
    repositories?: string[];
    token?: string;
  }> = [];
  readonly appJwtChecks: Array<{ valid: boolean; header: Record<string, unknown>; appId?: string | null }> = [];
  readonly pulls: FakePullRequest[] = [];
  readonly pullCreateRequests: Array<{
    owner: string;
    name: string;
    title: string;
    head: string;
    base: string;
    body: string;
    authorization: string | undefined;
  }> = [];
  readonly pullListRequests: Array<{
    owner: string;
    name: string;
    query: string;
    authorization: string | undefined;
  }> = [];
  private oauthCodes = new Map<
    string,
    { accessToken: string; user: FakeOAuthUser; refreshToken?: string; expiresInSeconds?: number }
  >();
  private refreshTokens = new Map<
    string,
    {
      accessToken: string;
      user: FakeOAuthUser;
      nextRefreshToken?: string;
      expiresInSeconds?: number;
    }
  >();
  private userTokens = new Map<string, FakeOAuthUser>();
  private permissionResolver: PermissionResolver = () => ({
    repositoryId: 12345,
    permission: "read",
  });
  private feedbackResponses = new Map<string, { status: number; body: unknown }>();
  private repositoryInfo = new Map<string, { id: number; owner: string; name: string; fork: boolean }>();
  private branchHeads = new Map<string, string>();
  private gitRepos = new Map<string, string>();
  private installationTokens = new Map<string, InstallationTokenRecord>();
  private dispatchStatus = 204;
  private dispatchFailuresRemaining = 0;
  private dispatchFailureStatus = 503;
  private cancelStatus = 202;
  private nextInstallationToken = 1;
  private nextPullNumber = 1;
  private readonly appPublicKeyPem?: string;
  private readonly publisherAppId?: string;
  private readonly publisherAppPublicKeyPem?: string;
  private readonly jwks?: { keys: unknown[] };
  private readonly defaultInstallationId: number;
  private pullCreateFailuresRemaining = 0;
  private pullCreateFailureStatus = 500;
  private createThenFailPullCreates = 0;
  private createThenFailStatus = 500;
  private pullGetFailuresRemaining = 0;
  private pullGetFailureStatus = 500;
  private nextPullBodyDelayMs = 0;

  constructor(options: FakeGitHubOptions = {}) {
    this.jwks = options.jwks;
    this.appPublicKeyPem = options.appPublicKeyPem;
    this.publisherAppId = options.publisherAppId;
    this.publisherAppPublicKeyPem = options.publisherAppPublicKeyPem;
    this.defaultInstallationId = options.installationId ?? 77;
    for (const [code, entry] of Object.entries(options.codes ?? {})) {
      this.oauthCodes.set(code, entry);
      this.userTokens.set(entry.accessToken, entry.user);
    }
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch(() => {
        this.send(response, 500, { message: "fake github error" });
      });
    });
  }

  get url(): string {
    const address = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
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

  addOAuthCode(
    code: string,
    accessToken: string,
    user: FakeOAuthUser,
    options?: { refreshToken?: string; expiresInSeconds?: number },
  ): void {
    this.oauthCodes.set(code, {
      accessToken,
      user,
      ...(options?.refreshToken !== undefined ? { refreshToken: options.refreshToken } : {}),
      ...(options?.expiresInSeconds !== undefined
        ? { expiresInSeconds: options.expiresInSeconds }
        : {}),
    });
    this.userTokens.set(accessToken, user);
  }

  addRefreshToken(
    refreshToken: string,
    nextAccessToken: string,
    user: FakeOAuthUser,
    options?: { nextRefreshToken?: string; expiresInSeconds?: number },
  ): void {
    this.refreshTokens.set(refreshToken, {
      accessToken: nextAccessToken,
      user,
      ...(options?.nextRefreshToken !== undefined
        ? { nextRefreshToken: options.nextRefreshToken }
        : {}),
      ...(options?.expiresInSeconds !== undefined
        ? { expiresInSeconds: options.expiresInSeconds }
        : {}),
    });
  }

  revokeUserToken(accessToken: string): void {
    this.userTokens.delete(accessToken);
  }

  revokeRefreshToken(refreshToken: string): void {
    this.refreshTokens.delete(refreshToken);
  }

  addUserToken(accessToken: string, user: FakeOAuthUser): void {
    this.userTokens.set(accessToken, user);
  }

  setPermissionResolver(resolver: PermissionResolver): void {
    this.permissionResolver = resolver;
  }

  setRepositoryInfo(
    owner: string,
    name: string,
    info: { id: number; fork?: boolean; fullName?: string },
  ): void {
    this.repositoryInfo.set(`${owner}/${name}`.toLowerCase(), {
      id: info.id,
      owner,
      name,
      fork: info.fork ?? false,
    });
  }

  setFeedbackResponse(owner: string, name: string, path: string, body: unknown, status = 200): void {
    this.feedbackResponses.set(`/repos/${owner}/${name}/${path}`, { status, body });
  }

  setBranchHead(owner: string, name: string, branch: string, sha: string): void {
    this.branchHeads.set(`${owner}/${name}:${branch}`, sha);
  }

  setGitRepo(owner: string, name: string, bareRepoPath: string): void {
    this.gitRepos.set(`${owner}/${name}`.toLowerCase(), bareRepoPath);
  }

  setDispatchStatus(status: number): void {
    this.dispatchStatus = status;
  }

  failNextDispatches(count: number, status = 503): void {
    this.dispatchFailuresRemaining = count;
    this.dispatchFailureStatus = status;
  }

  setCancelStatus(status: number): void {
    this.cancelStatus = status;
  }

  failNextPullCreates(count: number, status = 500): void {
    this.pullCreateFailuresRemaining = count;
    this.pullCreateFailureStatus = status;
  }

  createThenFailNextPullCreates(count: number, status = 500): void {
    this.createThenFailPullCreates = count;
    this.createThenFailStatus = status;
  }

  delayNextPullBody(delayMs: number): void {
    this.nextPullBodyDelayMs = delayMs;
  }

  failNextPullGets(count: number, status = 500): void {
    this.pullGetFailuresRemaining = count;
    this.pullGetFailureStatus = status;
  }

  addPullRequest(input: {
    owner: string;
    name: string;
    number?: number;
    baseRef: string;
    baseSha: string;
    headRef: string;
    headSha: string;
    state?: "open" | "closed";
    merged?: boolean;
    url?: string;
    headRepoFullName?: string;
  }): FakePullRequest {
    const info = this.repositoryInfo.get(`${input.owner}/${input.name}`.toLowerCase());
    const repositoryId = info?.id ?? 1;
    const number = input.number ?? this.nextPullNumber++;
    this.nextPullNumber = Math.max(this.nextPullNumber, number + 1);
    const fullName = `${input.owner}/${input.name}`;
    const pr: FakePullRequest = {
      number,
      title: "Existing pull request",
      body: "Existing body",
      state: input.state ?? "open",
      merged: input.merged ?? false,
      html_url: input.url ?? `https://github.com/${fullName}/pull/${number}`,
      repository: { id: repositoryId, full_name: fullName },
      base: {
        ref: input.baseRef,
        sha: input.baseSha,
        repo: { id: repositoryId, full_name: fullName, fork: info?.fork ?? false },
      },
      head: {
        ref: input.headRef,
        sha: input.headSha,
        repo: {
          id: repositoryId,
          full_name: input.headRepoFullName ?? fullName,
          fork: info?.fork ?? false,
        },
      },
      owner: input.owner,
      name: input.name,
    };
    this.pulls.push(pr);
    return pr;
  }

  private send(response: ServerResponse, status: number, body?: unknown): void {
    response.statusCode = status;
    if (body === undefined) {
      response.end();
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(body));
  }

  private readBody(request: IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });
  }

  private bearer(request: IncomingMessage): string | undefined {
    const header = request.headers.authorization;
    if (!header?.startsWith("Bearer ")) return undefined;
    return header.slice("Bearer ".length);
  }

  private decodeJwtPayload(token: string): Record<string, unknown> | null {
    const parts = token.split(".");
    if (parts.length !== 3 || parts[1] === undefined) return null;
    try {
      return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private verifyAppJwt(token: string | undefined): { valid: boolean; appId: string | null } {
    if (token === undefined) return { valid: false, appId: null };
    const parts = token.split(".");
    if (parts.length !== 3) return { valid: false, appId: null };
    const [headerPart, payloadPart, signaturePart] = parts;
    if (!headerPart || !payloadPart || !signaturePart) return { valid: false, appId: null };
    let header: Record<string, unknown> = {};
    let payload: Record<string, unknown> = {};
    try {
      header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")) as Record<string, unknown>;
      payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as Record<string, unknown>;
      const iss = typeof payload.iss === "string" ? payload.iss : null;
      const isPublisher = this.publisherAppId !== undefined && iss === this.publisherAppId;
      const publicKey = isPublisher ? this.publisherAppPublicKeyPem : this.appPublicKeyPem;
      if (publicKey === undefined) {
        this.appJwtChecks.push({ valid: false, header, appId: iss });
        return { valid: false, appId: iss };
      }
      const verifier = createVerify("RSA-SHA256");
      verifier.update(`${headerPart}.${payloadPart}`);
      verifier.end();
      const valid = verifier.verify(publicKey, Buffer.from(signaturePart, "base64url"));
      this.appJwtChecks.push({ valid, header, appId: iss });
      return { valid, appId: iss };
    } catch {
      this.appJwtChecks.push({ valid: false, header, appId: null });
      return { valid: false, appId: null };
    }
  }

  private tokenRecord(request: IncomingMessage): InstallationTokenRecord | null {
    const token = this.bearer(request);
    if (token === undefined) return null;
    return this.installationTokens.get(token) ?? null;
  }

  private publisherTokenOk(request: IncomingMessage): boolean {
    const token = this.bearer(request);
    if (token === undefined) return false;
    const record = this.installationTokens.get(token);
    if (!record || record.permissions?.pull_requests === "read") return false;
    if (this.publisherAppId !== undefined) return record.appId === this.publisherAppId;
    return token.startsWith("inst-token-");
  }

  private dispatchTokenOk(request: IncomingMessage): boolean {
    const token = this.bearer(request);
    if (token === undefined) return false;
    const record = this.installationTokens.get(token);
    if (!record || record.permissions?.pull_requests === "read") return false;
    if (this.publisherAppId !== undefined && record.appId === this.publisherAppId) return false;
    return true;
  }

  private resolveBranchSha(owner: string, name: string, branch: string): string | null {
    const repoPath = this.gitRepos.get(`${owner}/${name}`.toLowerCase());
    if (repoPath !== undefined) {
      try {
        const sha = execFileSync(
          "git",
          ["--git-dir", repoPath, "rev-parse", "--verify", `refs/heads/${branch}`],
          { encoding: "utf8" },
        ).trim();
        if (/^[0-9a-f]{7,64}$/.test(sha)) return sha;
      } catch {
        // Fall back to explicitly configured branch heads.
      }
    }
    return this.branchHeads.get(`${owner}/${name}:${branch}`) ?? null;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const method = request.method ?? "GET";
    const path = url.pathname;
    const body = await this.readBody(request);
    const headers = request.headers;
    this.records.push({ method, path, headers, body });

    if (path === "/jwks" && method === "GET") {
      this.send(response, 200, this.jwks ?? { keys: [] });
      return;
    }
    if (path === "/login/oauth/access_token" && method === "POST") {
      const params = new URLSearchParams(body);
      const grantType = params.get("grant_type");
      if (grantType === "refresh_token") {
        const refreshToken = params.get("refresh_token") ?? "";
        const entry = this.refreshTokens.get(refreshToken);
        if (!entry) {
          this.send(response, 200, { error: "bad_refresh_token" });
          return;
        }
        this.userTokens.set(entry.accessToken, entry.user);
        this.send(response, 200, {
          access_token: entry.accessToken,
          token_type: "bearer",
          scope: "",
          ...(entry.nextRefreshToken !== undefined
            ? { refresh_token: entry.nextRefreshToken }
            : { refresh_token: refreshToken }),
          ...(entry.expiresInSeconds !== undefined ? { expires_in: entry.expiresInSeconds } : {}),
        });
        return;
      }
      const code = params.get("code") ?? "";
      const entry = this.oauthCodes.get(code);
      if (!entry) {
        this.send(response, 200, { error: "bad_verification_code" });
        return;
      }
      this.send(response, 200, {
        access_token: entry.accessToken,
        token_type: "bearer",
        scope: "",
        ...(entry.refreshToken !== undefined ? { refresh_token: entry.refreshToken } : {}),
        ...(entry.expiresInSeconds !== undefined ? { expires_in: entry.expiresInSeconds } : {}),
      });
      return;
    }
    if (path === "/user" && method === "GET") {
      const token = this.bearer(request);
      const user = token !== undefined ? this.userTokens.get(token) : undefined;
      if (!user) {
        this.send(response, 401, { message: "Bad credentials" });
        return;
      }
      this.send(response, 200, { id: user.id, login: user.login });
      return;
    }
    if (path === "/app/installations" && method === "GET") {
      const appJwt = this.verifyAppJwt(this.bearer(request));
      if (!appJwt.valid) {
        this.send(response, 401, { message: "Bad App JWT" });
        return;
      }
      this.send(response, 200, []);
      return;
    }
    let match = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (match && method === "POST") {
      const appJwt = this.verifyAppJwt(this.bearer(request));
      if (!appJwt.valid) {
        this.send(response, 401, { message: "Bad App JWT" });
        return;
      }
      let permissions: Record<string, unknown> | null = null;
      let repositories: string[] | undefined;
      try {
        const parsed = JSON.parse(body) as { permissions?: unknown; repositories?: unknown };
        if (typeof parsed.permissions === "object" && parsed.permissions !== null) {
          permissions = parsed.permissions as Record<string, unknown>;
        }
        if (
          Array.isArray(parsed.repositories) &&
          parsed.repositories.every((repo) => typeof repo === "string")
        ) {
          repositories = parsed.repositories as string[];
        }
      } catch {
        permissions = null;
      }
      const installationId = match[1] ?? "";
      const token = `inst-token-${this.nextInstallationToken++}`;
      this.installationTokenRequests.push({
        installationId,
        authorization: request.headers.authorization,
        appId: appJwt.appId,
        permissions,
        ...(repositories !== undefined ? { repositories } : {}),
        token,
      });
      this.installationTokens.set(token, { appId: appJwt.appId, permissions, repositories: repositories ?? [] });
      this.send(response, 201, {
        token,
        expires_at: new Date(Date.now() + 50 * 60 * 1000).toISOString(),
      });
      return;
    }
    match = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(path);
    if (match && method === "GET") {
      const appJwt = this.verifyAppJwt(this.bearer(request));
      if (!appJwt.valid) {
        this.send(response, 401, { message: "Bad App JWT" });
        return;
      }
      this.send(response, 200, {
        id: this.defaultInstallationId,
        account: { login: decodeURIComponent(match[1] ?? "") },
      });
      return;
    }
    match = /^\/repos\/([^/]+)\/([^/]+)\/actions\/workflows\/([^/]+)\/dispatches$/.exec(path);
    if (match && method === "POST") {
      const owner = decodeURIComponent(match[1] ?? "");
      const name = decodeURIComponent(match[2] ?? "");
      const workflow = decodeURIComponent(match[3] ?? "");
      let parsed: { ref?: unknown; inputs?: unknown } = {};
      try {
        parsed = JSON.parse(body) as { ref?: unknown; inputs?: unknown };
      } catch {
        // Invalid JSON handled by status below.
      }
      if (!this.dispatchTokenOk(request)) {
        this.send(response, 401, { message: "Bad installation token" });
        return;
      }
      this.dispatchRequests.push({
        owner,
        name,
        workflow,
        ref: typeof parsed.ref === "string" ? parsed.ref : "",
        inputs:
          typeof parsed.inputs === "object" && parsed.inputs !== null
            ? (parsed.inputs as Record<string, string>)
            : {},
        authorization: request.headers.authorization,
      });
      if (this.dispatchFailuresRemaining > 0) {
        this.dispatchFailuresRemaining -= 1;
        this.send(response, this.dispatchFailureStatus, { message: "simulated transient dispatch failure" });
        return;
      }
      this.send(response, this.dispatchStatus, this.dispatchStatus === 204 ? undefined : { message: "dispatch failed" });
      return;
    }
    match = /^\/repos\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)\/cancel$/.exec(path);
    if (match && method === "POST") {
      if (!this.dispatchTokenOk(request)) {
        this.send(response, 401, { message: "Bad installation token" });
        return;
      }
      this.cancelRequests.push({
        owner: decodeURIComponent(match[1] ?? ""),
        name: decodeURIComponent(match[2] ?? ""),
        runId: match[3] ?? "",
        authorization: request.headers.authorization,
      });
      this.send(response, this.cancelStatus, this.cancelStatus === 202 ? undefined : { message: "cancel failed" });
      return;
    }
    const tokenRecord = this.tokenRecord(request);
    const feedback = tokenRecord?.permissions?.pull_requests === "read";
    if (tokenRecord && feedback) {
      const target = /^\/repos\/([^/]+)\/([^/]+)\/(.+)$/.exec(path);
      if (method !== "GET" || !target || tokenRecord.appId === this.publisherAppId ||
          tokenRecord.repositories.length !== 1 || tokenRecord.repositories[0] !== target[2] ||
          tokenRecord.permissions?.checks !== "read" || tokenRecord.permissions.actions !== "read" ||
          tokenRecord.permissions.metadata !== "read" || Object.values(tokenRecord.permissions).some((v) => v !== "read")) {
        this.send(response, 403);
        return;
      }
      const fixture = this.feedbackResponses.get(path);
      if (fixture) {
        this.send(response, fixture.status, fixture.body);
        return;
      }
      if (target[3]?.endsWith("/check-runs")) {
        this.send(response, 200, { total_count: 0, check_runs: [] });
        return;
      }
      if (/^(pulls|issues)\/\d+\/(comments|reviews)$/.test(target[3] ?? "")) {
        this.send(response, 200, []);
        return;
      }
      if (!/^pulls\/\d+$/.test(target[3] ?? "")) {
        this.send(response, 404);
        return;
      }
    }
    match = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(path);
    if (match && method === "GET") {
      const owner = decodeURIComponent(match[1] ?? "");
      const name = decodeURIComponent(match[2] ?? "");
      this.pullListRequests.push({
        owner,
        name,
        query: url.search,
        authorization: request.headers.authorization,
      });
      if (!this.publisherTokenOk(request)) {
        this.send(response, 401, { message: "Bad publisher token" });
        return;
      }
      const state = url.searchParams.get("state") ?? "open";
      const head = url.searchParams.get("head");
      const [headOwner, headBranch] =
        head !== null && head.includes(":") ? head.split(":", 2) : [undefined, undefined];
      const result = this.pulls.filter((pr) => {
        if (pr.owner.toLowerCase() !== owner.toLowerCase() || pr.name.toLowerCase() !== name.toLowerCase()) {
          return false;
        }
        if (state !== "all" && pr.state !== state) return false;
        if (headBranch !== undefined && pr.head.ref !== headBranch) return false;
        if (
          headOwner !== undefined &&
          pr.head.repo.full_name.toLowerCase() !== `${headOwner}/${name}`.toLowerCase()
        ) {
          return false;
        }
        return true;
      });
      this.send(response, 200, result);
      return;
    }
    if (match && method === "POST") {
      const owner = decodeURIComponent(match[1] ?? "");
      const name = decodeURIComponent(match[2] ?? "");
      let parsed: { title?: unknown; head?: unknown; base?: unknown; body?: unknown } = {};
      try {
        parsed = JSON.parse(body) as { title?: unknown; head?: unknown; base?: unknown; body?: unknown };
      } catch {
        // Handled below.
      }
      const title = typeof parsed.title === "string" ? parsed.title : "";
      const head = typeof parsed.head === "string" ? parsed.head : "";
      const base = typeof parsed.base === "string" ? parsed.base : "";
      const prBody = typeof parsed.body === "string" ? parsed.body : "";
      this.pullCreateRequests.push({
        owner,
        name,
        title,
        head,
        base,
        body: prBody,
        authorization: request.headers.authorization,
      });
      if (!this.publisherTokenOk(request)) {
        this.send(response, 401, { message: "Bad publisher token" });
        return;
      }
      if (title.length === 0 || head.length === 0 || base.length === 0) {
        this.send(response, 422, { message: "Validation failed" });
        return;
      }
      if (this.pullCreateFailuresRemaining > 0) {
        this.pullCreateFailuresRemaining -= 1;
        this.send(response, this.pullCreateFailureStatus, { message: "simulated pull create failure" });
        return;
      }
      const info = this.repositoryInfo.get(`${owner}/${name}`.toLowerCase());
      const repoId = info?.id ?? 1;
      const fullName = `${owner}/${name}`;
      const headSha = this.resolveBranchSha(owner, name, head);
      const baseSha = this.resolveBranchSha(owner, name, base);
      if (headSha === null || baseSha === null) {
        this.send(response, 422, { message: "Unknown head or base branch" });
        return;
      }
      const duplicate = this.pulls.find(
        (pr) =>
          pr.owner.toLowerCase() === owner.toLowerCase() &&
          pr.name.toLowerCase() === name.toLowerCase() &&
          pr.state === "open" &&
          pr.head.ref === head &&
          pr.base.ref === base,
      );
      if (duplicate) {
        this.send(response, 422, { message: "A pull request already exists" });
        return;
      }
      const number = this.nextPullNumber++;
      const pr: FakePullRequest = {
        number,
        title,
        body: prBody,
        state: "open",
        merged: false,
        html_url: `https://github.com/${fullName}/pull/${number}`,
        repository: { id: repoId, full_name: fullName },
        base: { ref: base, sha: baseSha, repo: { id: repoId, full_name: fullName, fork: info?.fork ?? false } },
        head: { ref: head, sha: headSha, repo: { id: repoId, full_name: fullName, fork: info?.fork ?? false } },
        owner,
        name,
      };
      this.pulls.push(pr);
      if (this.createThenFailPullCreates > 0) {
        this.createThenFailPullCreates -= 1;
        this.send(response, this.createThenFailStatus, { message: "simulated uncertain pull create" });
        return;
      }
      this.send(response, 201, pr);
      return;
    }
    match = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(path);
    if (match && method === "GET") {
      const owner = decodeURIComponent(match[1] ?? "");
      const name = decodeURIComponent(match[2] ?? "");
      const number = Number(match[3] ?? "0");
      if (!feedback && !this.publisherTokenOk(request)) {
        this.send(response, 401, { message: "Bad publisher token" });
        return;
      }
      if (this.pullGetFailuresRemaining > 0) {
        this.pullGetFailuresRemaining -= 1;
        this.send(response, this.pullGetFailureStatus, { message: "simulated verification failure" });
        return;
      }
      const pr = this.pulls.find(
        (candidate) =>
          candidate.number === number &&
          candidate.owner.toLowerCase() === owner.toLowerCase() &&
          candidate.name.toLowerCase() === name.toLowerCase(),
      );
      if (!pr) {
        this.send(response, 404, { message: "Not Found" });
        return;
      }
      if (pr.state === "open" && pr.head.repo.full_name === pr.base.repo.full_name) {
        const live = this.resolveBranchSha(owner, name, pr.head.ref);
        if (live !== null) pr.head.sha = live;
        else if (this.gitRepos.has(`${owner}/${name}`.toLowerCase())) {
          this.send(response, 404, { message: "Missing head" });
          return;
        }
      }
      if (!feedback && this.nextPullBodyDelayMs > 0) {
        const delay = this.nextPullBodyDelayMs;
        this.nextPullBodyDelayMs = 0;
        response.writeHead(200, { "content-type": "application/json" });
        response.write(" "); // Flush headers before stalling the valid JSON body.
        const timer = setTimeout(() => response.end(JSON.stringify(pr)), delay);
        response.once("close", () => clearTimeout(timer));
        return;
      }
      this.send(response, 200, pr);
      return;
    }
    match = /^\/repos\/([^/]+)\/([^/]+)\/collaborators\/([^/]+)\/permission$/.exec(path);
    if (match && method === "GET") {
      const token = this.bearer(request);
      if (token === undefined) {
        this.send(response, 401, { message: "Bad credentials" });
        return;
      }
      const owner = decodeURIComponent(match[1] ?? "");
      const name = decodeURIComponent(match[2] ?? "");
      const result = await this.permissionResolver(token, owner, name);
      const roleName = result.permission === "none" ? "none" : result.permission;
      this.send(response, 200, {
        permission: result.permission === "write" ? "write" : result.permission,
        role_name: roleName,
      });
      return;
    }
    match = /^\/repos\/([^/]+)\/([^/]+)$/.exec(path);
    if (match && method === "GET") {
      const token = this.bearer(request);
      if (token === undefined) {
        this.send(response, 401, { message: "Bad credentials" });
        return;
      }
      const owner = decodeURIComponent(match[1] ?? "");
      const name = decodeURIComponent(match[2] ?? "");
      const tokenRecordValue = this.installationTokens.get(token);
      if (tokenRecordValue !== undefined) {
        const info = this.repositoryInfo.get(`${owner}/${name}`.toLowerCase());
        if (!info) {
          this.send(response, 404, { message: "Not Found" });
          return;
        }
        const resolvedInfo = info;
        this.send(response, 200, {
          id: resolvedInfo.id,
          name: resolvedInfo.name,
          full_name: `${resolvedInfo.owner}/${resolvedInfo.name}`,
          owner: { login: resolvedInfo.owner },
          fork: resolvedInfo.fork,
        });
        return;
      }
      if (this.userTokens.has(token)) {
        const result = await this.permissionResolver(token, owner, name);
        const roleName = result.permission;
        this.send(response, 200, {
          id: result.repositoryId,
          name,
          full_name: `${owner}/${name}`,
          owner: { login: owner },
          role_name: roleName,
          permissions: {
            admin: roleName === "admin",
            maintain: roleName === "admin" || roleName === "maintain",
            push: roleName === "admin" || roleName === "maintain" || roleName === "write",
            triage:
              roleName === "admin" ||
              roleName === "maintain" ||
              roleName === "write" ||
              roleName === "triage",
            pull: roleName !== "none",
          },
        });
        return;
      }
      this.send(response, 401, { message: "Bad credentials" });
      return;
    }
    this.send(response, 404, { message: "Not Found" });
  }
}
