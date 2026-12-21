import { createVerify } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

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

export interface FakeGitHubOptions {
  jwks?: { keys: unknown[] };
  appPublicKeyPem?: string;
  codes?: Record<string, { accessToken: string; user: FakeOAuthUser }>;
  installationId?: number;
}

type PermissionResolver = (
  accessToken: string,
  owner: string,
  name: string,
) => FakeRepositoryPermission | Promise<FakeRepositoryPermission>;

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
  readonly installationTokenRequests: Array<{ installationId: string; authorization: string | undefined }> = [];
  readonly appJwtChecks: Array<{ valid: boolean; header: Record<string, unknown> }> = [];
  private oauthCodes = new Map<string, { accessToken: string; user: FakeOAuthUser }>();
  private userTokens = new Map<string, FakeOAuthUser>();
  private permissionResolver: PermissionResolver = () => ({
    repositoryId: 12345,
    permission: "read",
  });
  private repositoryInfo = new Map<string, { id: number; owner: string; name: string; fork: boolean }>();
  private dispatchStatus = 204;
  private cancelStatus = 202;
  private nextInstallationToken = 1;
  private readonly appPublicKeyPem?: string;
  private readonly jwks?: { keys: unknown[] };
  private readonly defaultInstallationId: number;

  constructor(options: FakeGitHubOptions = {}) {
    this.jwks = options.jwks;
    this.appPublicKeyPem = options.appPublicKeyPem;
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
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  addOAuthCode(code: string, accessToken: string, user: FakeOAuthUser): void {
    this.oauthCodes.set(code, { accessToken, user });
    this.userTokens.set(accessToken, user);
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

  setDispatchStatus(status: number): void {
    this.dispatchStatus = status;
  }

  setCancelStatus(status: number): void {
    this.cancelStatus = status;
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

  private verifyAppJwt(token: string | undefined): boolean {
    if (token === undefined || this.appPublicKeyPem === undefined) return false;
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [headerPart, payloadPart, signaturePart] = parts;
    if (!headerPart || !payloadPart || !signaturePart) return false;
    let header: Record<string, unknown> = {};
    try {
      header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")) as Record<string, unknown>;
      const verifier = createVerify("RSA-SHA256");
      verifier.update(`${headerPart}.${payloadPart}`);
      verifier.end();
      const valid = verifier.verify(this.appPublicKeyPem, Buffer.from(signaturePart, "base64url"));
      this.appJwtChecks.push({ valid, header });
      return valid;
    } catch {
      this.appJwtChecks.push({ valid: false, header });
      return false;
    }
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
      const appJwt = this.bearer(request);
      if (!this.verifyAppJwt(appJwt)) {
        this.send(response, 401, { message: "Bad App JWT" });
        return;
      }
      this.send(response, 200, []);
      return;
    }
    let match = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);
    if (match && method === "POST") {
      const appJwt = this.bearer(request);
      if (!this.verifyAppJwt(appJwt)) {
        this.send(response, 401, { message: "Bad App JWT" });
        return;
      }
      const installationId = match[1] ?? "";
      this.installationTokenRequests.push({ installationId, authorization: request.headers.authorization });
      const token = `inst-token-${this.nextInstallationToken++}`;
      this.send(response, 201, {
        token,
        expires_at: new Date(Date.now() + 50 * 60 * 1000).toISOString(),
      });
      return;
    }
    match = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(path);
    if (match && method === "GET") {
      const appJwt = this.bearer(request);
      if (!this.verifyAppJwt(appJwt)) {
        this.send(response, 401, { message: "Bad App JWT" });
        return;
      }
      this.send(response, 200, {
        id: this.defaultInstallationId,
        account: { login: match[1] },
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
      const auth = this.bearer(request);
      if (auth !== "inst-token-1" && !auth?.startsWith("inst-token-")) {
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
      this.send(response, this.dispatchStatus, this.dispatchStatus === 204 ? undefined : { message: "dispatch failed" });
      return;
    }
    match = /^\/repos\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)\/cancel$/.exec(path);
    if (match && method === "POST") {
      this.cancelRequests.push({
        owner: decodeURIComponent(match[1] ?? ""),
        name: decodeURIComponent(match[2] ?? ""),
        runId: match[3] ?? "",
        authorization: request.headers.authorization,
      });
      this.send(response, this.cancelStatus, this.cancelStatus === 202 ? undefined : { message: "cancel failed" });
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
      if (token.startsWith("inst-token-")) {
        const info = this.repositoryInfo.get(`${owner}/${name}`.toLowerCase());
        if (!info) {
          this.send(response, 404, { message: "Not Found" });
          return;
        }
        const resolvedInfo = info;
        const ownerInfo = { login: resolvedInfo.owner };
        this.send(response, 200, {
          id: resolvedInfo.id,
          name: resolvedInfo.name,
          full_name: `${resolvedInfo.owner}/${resolvedInfo.name}`,
          owner: ownerInfo,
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
