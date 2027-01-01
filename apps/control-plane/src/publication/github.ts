import { createSign } from "node:crypto";
import type { GitHubAppConfig } from "../config.js";
import { PublicationError, isTransientHttpStatus, publicationError } from "./errors.js";

interface FetchResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<FetchResponseLike>;

export interface PublisherRepositoryInfo {
  id: number;
  owner: string;
  name: string;
  fullName: string;
  fork: boolean;
}

export interface PublisherPullRequest {
  number: number;
  url: string;
  state: "open" | "closed";
  merged: boolean;
  unmergedNonFork: boolean;
  repositoryId: number | null;
  repositoryFullName: string;
  baseRef: string;
  baseSha: string;
  baseRepositoryId: number | null;
  baseRepositoryFullName: string;
  headRef: string;
  headSha: string;
  headRepositoryId: number | null;
  headRepositoryFullName: string;
}

function base64Url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nestedRecord(value: unknown, key: string): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const nested = value[key];
  return isRecord(nested) ? nested : null;
}

function parseRepoRef(value: unknown): { id: number | null; fullName: string } {
  if (!isRecord(value)) return { id: null, fullName: "" };
  const id =
    typeof value.id === "number" && Number.isSafeInteger(value.id) && value.id > 0 ? value.id : null;
  const fullName = typeof value.full_name === "string" ? value.full_name : "";
  return { id, fullName };
}

export function parsePublisherPullRequest(raw: unknown): PublisherPullRequest | null {
  if (!isRecord(raw)) return null;
  const number = raw.number;
  const url = raw.html_url;
  const state = raw.state;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return null;
  if (typeof url !== "string" || !url.startsWith("https://")) return null;
  if (state !== "open" && state !== "closed") return null;
  const base = nestedRecord(raw, "base");
  const head = nestedRecord(raw, "head");
  if (base === null || head === null) return null;
  const baseRef = typeof base.ref === "string" ? base.ref : "";
  const baseSha = typeof base.sha === "string" ? base.sha : "";
  const headRef = typeof head.ref === "string" ? head.ref : "";
  const headSha = typeof head.sha === "string" ? head.sha : "";
  if (baseRef === "" || headRef === "" || !/^[0-9a-f]{7,64}$/.test(headSha)) return null;
  const baseRepo = parseRepoRef(base.repo);
  const headRepo = parseRepoRef(head.repo);
  const repository = nestedRecord(raw, "repository");
  const repoRef = parseRepoRef(repository);
  const repositoryFullName = repoRef.fullName || baseRepo.fullName || headRepo.fullName;
  const repositoryId = repoRef.id ?? baseRepo.id ?? headRepo.id;
  return {
    number,
    url,
    state,
    merged: raw.merged === true,
    unmergedNonFork: raw.merged === false && nestedRecord(base, "repo")?.fork === false &&
      nestedRecord(head, "repo")?.fork === false && (!repository || repository.fork !== true),
    repositoryId,
    repositoryFullName,
    baseRef,
    baseSha,
    baseRepositoryId: baseRepo.id,
    baseRepositoryFullName: baseRepo.fullName,
    headRef,
    headSha,
    headRepositoryId: headRepo.id,
    headRepositoryFullName: headRepo.fullName,
  };
}

export class PublisherGitHubClient {
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly installationTokens = new Map<string, { token: string; expiresAtMs: number }>();

  constructor(
    private readonly config: GitHubAppConfig,
    options: { fetchImpl?: FetchLike; now?: () => number } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch.bind(globalThis) as unknown as FetchLike);
    this.now = options.now ?? Date.now;
  }

  private apiHeaders(token: string): Record<string, string> {
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "agent-actions-console-publisher",
    };
  }

  private async request(
    url: string,
    init: RequestInit,
    timeoutMs: number = 15_000,
  ): Promise<FetchResponseLike> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      return await this.fetchImpl(url, { ...init, redirect: "error", signal: controller.signal });
    } catch {
      throw publicationError("remote_unavailable", "Publisher GitHub API request failed", true);
    } finally {
      clearTimeout(timer);
    }
  }

  private appJwt(): string {
    const nowSeconds = Math.floor(this.now() / 1000);
    const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = base64Url(
      JSON.stringify({
        iss: this.config.appId,
        iat: nowSeconds - 30,
        exp: nowSeconds + 540,
      }),
    );
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${payload}`);
    signer.end();
    const signature = signer.sign(this.config.privateKeyPem);
    return `${header}.${payload}.${base64Url(signature)}`;
  }

  private async installationToken(owner: string, name: string): Promise<string> {
    const apiBase = this.config.apiBaseUrl;
    const installationResponse = await this.request(
      `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`,
      { method: "GET", headers: this.apiHeaders(this.appJwt()) },
    );
    if (!installationResponse.ok) {
      throw publicationError(
        "remote_unavailable",
        `Publisher App installation lookup failed with HTTP ${installationResponse.status}`,
        isTransientHttpStatus(installationResponse.status),
      );
    }
    let installationJson: unknown;
    try {
      installationJson = await installationResponse.json();
    } catch {
      throw publicationError(
        "remote_unavailable",
        "Publisher installation lookup returned invalid JSON",
        true,
      );
    }
    const installationId =
      isRecord(installationJson) &&
      typeof installationJson.id === "number" &&
      Number.isSafeInteger(installationJson.id) &&
      installationJson.id > 0
        ? installationJson.id
        : null;
    if (installationId === null) {
      throw publicationError(
        "remote_unavailable",
        "Publisher installation lookup returned no valid id",
      );
    }
    const cacheKey = `${this.config.appId}:${installationId}`;
    const cached = this.installationTokens.get(cacheKey);
    if (cached !== undefined && cached.expiresAtMs - 60_000 > this.now()) return cached.token;

    const tokenResponse = await this.request(
      `${apiBase}/app/installations/${installationId}/access_tokens`,
      {
        method: "POST",
        headers: {
          ...this.apiHeaders(this.appJwt()),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          permissions: {
            contents: "write",
            pull_requests: "write",
          },
        }),
      },
    );
    if (!tokenResponse.ok) {
      throw publicationError(
        "remote_unavailable",
        `Publisher installation token request failed with HTTP ${tokenResponse.status}`,
        isTransientHttpStatus(tokenResponse.status),
      );
    }
    let tokenJson: unknown;
    try {
      tokenJson = await tokenResponse.json();
    } catch {
      throw publicationError(
        "remote_unavailable",
        "Publisher installation token response was invalid JSON",
        true,
      );
    }
    if (!isRecord(tokenJson) || typeof tokenJson.token !== "string" || tokenJson.token.length === 0) {
      throw publicationError("remote_unavailable", "Publisher installation token response had no token");
    }
    const expiresAt =
      typeof tokenJson.expires_at === "string" && !Number.isNaN(Date.parse(tokenJson.expires_at))
        ? Date.parse(tokenJson.expires_at)
        : this.now() + 50 * 60 * 1000;
    this.installationTokens.set(cacheKey, { token: tokenJson.token, expiresAtMs: expiresAt });
    return tokenJson.token;
  }

  async getRepositoryInfo(
    owner: string,
    name: string,
  ): Promise<{ token: string; info: PublisherRepositoryInfo }> {
    const token = await this.installationToken(owner, name);
    const response = await this.request(
      `${this.config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      { method: "GET", headers: this.apiHeaders(token) },
    );
    if (!response.ok) {
      throw publicationError(
        "remote_unavailable",
        `Publisher repository lookup failed with HTTP ${response.status}`,
        isTransientHttpStatus(response.status),
      );
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw publicationError("remote_unavailable", "Publisher repository lookup returned invalid JSON", true);
    }
    if (!isRecord(parsed)) {
      throw publicationError("remote_unavailable", "Publisher repository lookup was invalid");
    }
    const ownerLogin =
      isRecord(parsed.owner) && typeof parsed.owner.login === "string" ? parsed.owner.login : "";
    const repoName = typeof parsed.name === "string" ? parsed.name : "";
    const id =
      typeof parsed.id === "number" && Number.isSafeInteger(parsed.id) && parsed.id > 0
        ? parsed.id
        : null;
    if (id === null || ownerLogin === "" || repoName === "") {
      throw publicationError("remote_unavailable", "Publisher repository metadata was incomplete");
    }
    return {
      token,
      info: {
        id,
        owner: ownerLogin,
        name: repoName,
        fullName: typeof parsed.full_name === "string" ? parsed.full_name : `${ownerLogin}/${repoName}`,
        fork: parsed.fork === true,
      },
    };
  }

  async listPullRequests(
    owner: string,
    name: string,
    branch: string,
  ): Promise<PublisherPullRequest[]> {
    const token = await this.installationToken(owner, name);
    const params = new URLSearchParams({
      state: "all",
      head: `${owner}:${branch}`,
      per_page: "100",
    });
    const response = await this.request(
      `${this.config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?${params.toString()}`,
      { method: "GET", headers: this.apiHeaders(token) },
    );
    if (!response.ok) {
      throw publicationError(
        "remote_unavailable",
        `Publisher pull request lookup failed with HTTP ${response.status}`,
        isTransientHttpStatus(response.status),
      );
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw publicationError("remote_unavailable", "Publisher pull request lookup returned invalid JSON", true);
    }
    if (!Array.isArray(parsed) || parsed.length > 100) {
      throw publicationError("remote_unavailable", "Publisher pull request lookup returned an invalid list");
    }
    const result: PublisherPullRequest[] = [];
    for (const entry of parsed) {
      const pr = parsePublisherPullRequest(entry);
      if (pr === null) {
        throw publicationError("pr_conflict", "Existing pull request metadata is invalid or ambiguous");
      }
      result.push(pr);
    }
    return result;
  }

  async createPullRequest(
    owner: string,
    name: string,
    input: { title: string; head: string; base: string; body: string },
  ): Promise<PublisherPullRequest> {
    const token = await this.installationToken(owner, name);
    const response = await this.request(
      `${this.config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`,
      {
        method: "POST",
        headers: { ...this.apiHeaders(token), "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
    );
    if (!response.ok) {
      if (response.status === 422 || response.status === 409) {
        throw publicationError(
          "pr_conflict",
          `Publisher pull request creation conflicted (HTTP ${response.status})`,
        );
      }
      throw publicationError(
        "pr_create_failed",
        `Publisher pull request creation failed with HTTP ${response.status}`,
        isTransientHttpStatus(response.status),
      );
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw publicationError("pr_create_failed", "Publisher pull request creation returned invalid JSON", true);
    }
    const pr = parsePublisherPullRequest(parsed);
    if (pr === null) {
      throw publicationError("pr_create_failed", "Publisher pull request creation returned invalid metadata", true);
    }
    return pr;
  }

  async getPullRequest(owner: string, name: string, number: number): Promise<PublisherPullRequest> {
    const token = await this.installationToken(owner, name);
    const response = await this.request(
      `${this.config.apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}`,
      { method: "GET", headers: this.apiHeaders(token) },
    );
    if (!response.ok) {
      throw publicationError(
        "pr_verification_failed",
        `Publisher pull request verification lookup failed with HTTP ${response.status}`,
        isTransientHttpStatus(response.status),
      );
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw publicationError(
        "pr_verification_failed",
        "Publisher pull request verification returned invalid JSON",
        true,
      );
    }
    const pr = parsePublisherPullRequest(parsed);
    if (pr === null) {
      throw publicationError("pr_verification_failed", "Publisher pull request verification metadata was invalid");
    }
    return pr;
  }
}

export function classifyPublisherError(error: unknown): PublicationError {
  if (error instanceof PublicationError) return error;
  return publicationError("internal_error", error instanceof Error ? error.message : "Publisher error", false);
}
