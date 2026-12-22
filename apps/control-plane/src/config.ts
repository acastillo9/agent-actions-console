import { createPrivateKey } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { RELAY_LIMITS } from "@agent-actions-console/protocol";

export class ControlPlaneConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ControlPlaneConfigError";
  }
}

export interface AllowedRepository {
  owner: string;
  name: string;
  /** Immutable GitHub numeric repository id. Required in production. */
  id?: number;
}

export interface GitHubOAuthConfig {
  clientId: string;
  clientSecret: string;
  baseUrl: string;
  apiBaseUrl: string;
  scope: string;
  redirectUrl: string;
}

export interface GitHubOidcConfig {
  audience: string;
  issuer: string;
  jwksUrl: string;
  allowedWorkflowRefs: string[];
  workflowFile: string;
}

export interface GitHubAppConfig {
  appId: string;
  privateKeyPem: string;
  apiBaseUrl: string;
}

export interface ControlPlaneConfig {
  host: string;
  port: number;
  databaseUrl: string;
  databaseSsl: boolean;
  production: boolean;
  /** Phase 2 shared operator token; non-production local development only. */
  operatorToken?: string;
  /** Phase 2 shared runner token; non-production local development only. */
  runnerToken?: string;
  sessionSecret: string;
  publicUrl: string;
  webDir?: string;
  heartbeatIntervalMs: number;
  runnerOfflineTimeoutMs: number;
  maxEventBytes: number;
  defaultPageLimit: number;
  maxPageLimit: number;
  maxOperatorBufferBytes: number;
  maxBufferedOperatorEvents: number;
  cookieSecure: boolean;
  githubOAuth?: GitHubOAuthConfig;
  githubOidc?: GitHubOidcConfig;
  githubApp?: GitHubAppConfig;
  /** Secure hosted publication is disabled by default. */
  publishingEnabled: boolean;
  /** Separate least-privilege Publisher App (contents/pull-requests write). */
  githubPublisher?: GitHubAppConfig;
  publisherConcurrency: number;
  publisherLeaseMs: number;
  publisherTimeoutMs: number;
  publisherMaxAttempts: number;
  publisherTempDir?: string;
  allowedRepositories: AllowedRepository[];
  allowedWorkflowRefs: string[];
  workflowFile: string;
  allowedModels: string[];
  approverLogins: string[];
  adminLogins: string[];
  artifactStoreDir?: string;
  artifactEncryptionKeys: Buffer[];
  runRetentionDays: number;
  auditRetentionDays: number;
  permissionCacheTtlMs: number;
  sessionTtlMs: number;
  oauthStateTtlMs: number;
  runnerSessionTtlMs: number;
  runnerSessionReconnectGraceMs: number;
  dispatchTimeoutMs: number;
  maxRunsPerRepository: number;
  maxDispatchesPerUserPerHour: number;
  maxOperatorMessagesPerWindow: number;
  maxRunnerFramesPerWindow: number;
  rateLimitWindowMs: number;
  maxEventsPerRun: number;
}

export interface ControlPlaneConfigInput {
  host?: string;
  port?: number;
  databaseUrl?: string;
  databaseSsl?: boolean;
  production?: boolean;
  operatorToken?: string;
  runnerToken?: string;
  sessionSecret?: string;
  publicUrl?: string;
  webDir?: string;
  heartbeatIntervalMs?: number;
  runnerOfflineTimeoutMs?: number;
  maxEventBytes?: number;
  defaultPageLimit?: number;
  maxPageLimit?: number;
  maxOperatorBufferBytes?: number;
  maxBufferedOperatorEvents?: number;
  cookieSecure?: boolean;
  githubOAuth?: Partial<GitHubOAuthConfig> | null;
  githubOidc?: Partial<GitHubOidcConfig> | null;
  githubApp?: Partial<GitHubAppConfig> | null;
  publishingEnabled?: boolean;
  githubPublisher?: Partial<GitHubAppConfig> | null;
  publisherConcurrency?: number;
  publisherLeaseMs?: number;
  publisherTimeoutMs?: number;
  publisherMaxAttempts?: number;
  publisherTempDir?: string;
  allowedRepositories?: Array<string | AllowedRepository>;
  allowedWorkflowRefs?: string[];
  workflowFile?: string;
  allowedModels?: string[];
  approverLogins?: string[];
  adminLogins?: string[];
  artifactStoreDir?: string;
  artifactEncryptionKey?: string;
  artifactEncryptionPreviousKeys?: string[];
  runRetentionDays?: number;
  auditRetentionDays?: number;
  permissionCacheTtlMs?: number;
  sessionTtlMs?: number;
  oauthStateTtlMs?: number;
  runnerSessionTtlMs?: number;
  runnerSessionReconnectGraceMs?: number;
  dispatchTimeoutMs?: number;
  maxRunsPerRepository?: number;
  maxDispatchesPerUserPerHour?: number;
  maxOperatorMessagesPerWindow?: number;
  maxRunnerFramesPerWindow?: number;
  rateLimitWindowMs?: number;
  maxEventsPerRun?: number;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const DEFAULT_WORKFLOW_FILE = ".github/workflows/superpowers-agent.yml";
const DEFAULT_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const DEFAULT_OIDC_JWKS_URL =
  "https://token.actions.githubusercontent.com/.well-known/jwks";
const DEV_SESSION_SECRET = "dev-session-secret-not-for-production-0123456789";
const DEFAULTS = {
  port: 4320,
  host: "127.0.0.1",
  heartbeatIntervalMs: 15_000,
  runnerOfflineTimeoutMs: 300_000,
  maxEventBytes: RELAY_LIMITS.maxFrameBytes,
  defaultPageLimit: 200,
  maxPageLimit: 500,
  maxOperatorBufferBytes: 8 * 1024 * 1024,
  maxBufferedOperatorEvents: 5_000,
  runRetentionDays: 30,
  auditRetentionDays: 365,
  permissionCacheTtlMs: 60_000,
  sessionTtlMs: 12 * 60 * 60 * 1_000,
  oauthStateTtlMs: 10 * 60 * 1_000,
  runnerSessionTtlMs: 15 * 60 * 1_000,
  runnerSessionReconnectGraceMs: 60_000,
  dispatchTimeoutMs: 120_000,
  publisherConcurrency: 1,
  publisherLeaseMs: 60_000,
  publisherTimeoutMs: 60_000,
  publisherMaxAttempts: 5,
  maxRunsPerRepository: 3,
  maxDispatchesPerUserPerHour: 10,
  maxOperatorMessagesPerWindow: 120,
  maxRunnerFramesPerWindow: 300,
  rateLimitWindowMs: 1_000,
  maxEventsPerRun: 100_000,
} as const;

function requireInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ControlPlaneConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseBoolean(name: string, value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  throw new ControlPlaneConfigError(`${name} must be true or false`);
}

function parseIntegerEnv(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  if (!/^\d+$/.test(value)) {
    throw new ControlPlaneConfigError(`${name} must be a non-negative integer`);
  }
  return Number(value);
}

function parseListEnv(value: string | undefined): string[] | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function requireToken(name: string, value: string | undefined): string {
  if (value === undefined || value.length === 0) {
    throw new ControlPlaneConfigError(`${name} is required`);
  }
  if (value.length < 16 || value.length > 512 || /[\s\0]/.test(value)) {
    throw new ControlPlaneConfigError(
      `${name} must be 16-512 characters with no whitespace or control characters`,
    );
  }
  return value;
}

function validateDatabaseUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ControlPlaneConfigError("DATABASE_URL must be a valid PostgreSQL URL");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new ControlPlaneConfigError("DATABASE_URL must use postgres:// or postgresql://");
  }
  return value;
}

function normalizePublicUrl(value: string, host: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ControlPlaneConfigError("PUBLIC_URL must be a valid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ControlPlaneConfigError("PUBLIC_URL must use http:// or https://");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ControlPlaneConfigError("PUBLIC_URL must not contain credentials");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new ControlPlaneConfigError("PUBLIC_URL must not contain query parameters or a fragment");
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(hostname)) {
    throw new ControlPlaneConfigError("TLS is required: non-loopback PUBLIC_URL must use https://");
  }
  if (!LOOPBACK_HOSTS.has(host) && parsed.protocol !== "https:") {
    throw new ControlPlaneConfigError(
      "TLS is required: non-loopback listeners require an https:// PUBLIC_URL",
    );
  }
  // Keep any path prefix (for example a reverse-proxy mount) without a trailing slash.
  return parsed.toString().replace(/\/$/, "");
}

function resolveWebDir(baseDir: string, inputPath: string | undefined): string | undefined {
  if (inputPath === undefined || inputPath.length === 0) return undefined;
  const resolved = isAbsolute(inputPath) ? inputPath : resolve(baseDir, inputPath);
  if (!existsSync(resolved)) {
    throw new ControlPlaneConfigError(`WEB_DIR does not exist: ${resolved}`);
  }
  if (!statSync(resolved).isDirectory()) {
    throw new ControlPlaneConfigError(`WEB_DIR must be a directory: ${resolved}`);
  }
  return resolved;
}

function validateHttpBaseUrl(name: string, value: string, allowLoopbackHttp: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ControlPlaneConfigError(`${name} must be a valid URL`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ControlPlaneConfigError(`${name} must not contain credentials`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new ControlPlaneConfigError(`${name} must not contain query parameters or a fragment`);
  }
  if (parsed.protocol !== "https:") {
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    if (!(allowLoopbackHttp && parsed.protocol === "http:" && LOOPBACK_HOSTS.has(hostname))) {
      throw new ControlPlaneConfigError(`${name} must use https://`);
    }
  }
  return parsed.toString().replace(/\/$/, "");
}

function validateRedirectUrl(name: string, value: string, publicUrl: string): string {
  const normalized = validateHttpBaseUrl(name, value, true);
  const redirect = new URL(normalized);
  const publicOrigin = new URL(publicUrl).origin;
  if (redirect.origin !== publicOrigin) {
    throw new ControlPlaneConfigError(`${name} must use the same origin as PUBLIC_URL`);
  }
  return normalized;
}

function parseEncryptionKey(name: string, value: string): Buffer {
  const trimmed = value.trim();
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    key = Buffer.from(trimmed, "hex");
  } else {
    try {
      key = Buffer.from(trimmed, "base64");
    } catch {
      throw new ControlPlaneConfigError(`${name} must be a 32-byte base64 or 64-hex key`);
    }
  }
  if (key.length !== 32) {
    throw new ControlPlaneConfigError(`${name} must decode to exactly 32 bytes`);
  }
  return key;
}

export function parseAllowedRepositoryEntry(
  entry: string | AllowedRepository,
  requireId: boolean,
): AllowedRepository {
  if (typeof entry !== "string") {
    const owner = entry.owner;
    const name = entry.name;
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(owner) || !/^[A-Za-z0-9_.-]{1,100}$/.test(name)) {
      throw new ControlPlaneConfigError("Allowed repository owner/name contains invalid characters");
    }
    if (entry.id !== undefined && (!Number.isInteger(entry.id) || entry.id < 1)) {
      throw new ControlPlaneConfigError("Allowed repository id must be a positive integer");
    }
    if (requireId && entry.id === undefined) {
      throw new ControlPlaneConfigError("Allowed repositories must include immutable numeric ids");
    }
    return { owner, name, ...(entry.id !== undefined ? { id: entry.id } : {}) };
  }
  const raw = entry.trim();
  if (raw === "*" || raw.includes("*") || raw.includes("?")) {
    throw new ControlPlaneConfigError("Allowed repositories must be exact owner/name entries, not wildcards");
  }
  const [repoPart, idPart, extra] = raw.split("=");
  if (repoPart === undefined || extra !== undefined) {
    throw new ControlPlaneConfigError("Allowed repository entry must be owner/name or owner/name=id");
  }
  const parts = repoPart.split("/");
  if (parts.length !== 2) {
    throw new ControlPlaneConfigError("Allowed repository entry must be owner/name or owner/name=id");
  }
  const [owner, name] = parts;
  if (
    owner === undefined ||
    name === undefined ||
    !/^[A-Za-z0-9_.-]{1,100}$/.test(owner) ||
    !/^[A-Za-z0-9_.-]{1,100}$/.test(name)
  ) {
    throw new ControlPlaneConfigError("Allowed repository owner/name contains invalid characters");
  }
  let id: number | undefined;
  if (idPart !== undefined && idPart !== "") {
    if (!/^\d+$/.test(idPart)) {
      throw new ControlPlaneConfigError("Allowed repository id must be a positive integer");
    }
    id = Number(idPart);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new ControlPlaneConfigError("Allowed repository id must be a positive integer");
    }
  }
  if (requireId && id === undefined) {
    throw new ControlPlaneConfigError("Allowed repositories must include immutable numeric ids (owner/name=id)");
  }
  return { owner, name, ...(id !== undefined ? { id } : {}) };
}

function allowedRepositoriesInputMissing(
  entries: Array<string | AllowedRepository> | undefined,
): boolean {
  return entries === undefined || entries.length === 0;
}

function normalizeAllowedRepositories(
  entries: Array<string | AllowedRepository> | undefined,
  requireId: boolean,
): AllowedRepository[] {
  if (entries === undefined) return [];
  const seen = new Set<string>();
  const result: AllowedRepository[] = [];
  for (const entry of entries) {
    const repo = parseAllowedRepositoryEntry(entry, requireId);
    const key = `${repo.owner.toLowerCase()}/${repo.name.toLowerCase()}`;
    if (seen.has(key)) throw new ControlPlaneConfigError("Allowed repositories must not contain duplicates");
    seen.add(key);
    result.push(repo);
  }
  return result;
}

function normalizeWorkflowRefs(refs: string[] | undefined, requireNonEmpty: boolean): string[] {
  if (refs === undefined) {
    if (requireNonEmpty) {
      throw new ControlPlaneConfigError("ALLOWED_WORKFLOW_REFS is required in production");
    }
    return ["refs/heads/main"];
  }
  if (refs.length === 0) {
    if (requireNonEmpty) {
      throw new ControlPlaneConfigError("ALLOWED_WORKFLOW_REFS must not be empty in production");
    }
    return [];
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of refs) {
    const ref = raw.trim();
    if (
      !/^refs\/heads\/[A-Za-z0-9._/-]{1,200}$/.test(ref) ||
      ref.includes("..") ||
      ref.includes("//") ||
      ref.startsWith("/") ||
      ref.endsWith("/") ||
      ref.includes("*")
    ) {
      throw new ControlPlaneConfigError(
        "ALLOWED_WORKFLOW_REFS entries must be exact refs/heads/<branch> values without wildcards",
      );
    }
    if (seen.has(ref)) continue;
    seen.add(ref);
    result.push(ref);
  }
  return result;
}

function normalizeLogins(logins: string[] | undefined, name: string): string[] {
  if (logins === undefined) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of logins) {
    const login = raw.trim();
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) {
      throw new ControlPlaneConfigError(`${name} contains an invalid GitHub login`);
    }
    const key = login.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(login);
  }
  return result;
}

function normalizeAllowedModels(models: string[] | undefined): string[] {
  const list = models ?? ["kimi-k3.1-pro"];
  if (list.length === 0) {
    throw new ControlPlaneConfigError("ALLOWED_MODELS must contain at least one model in production");
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const model = raw.trim();
    if (!/^[A-Za-z0-9._:/@+-]{1,128}$/.test(model)) {
      throw new ControlPlaneConfigError("ALLOWED_MODELS contains an invalid model identifier");
    }
    if (seen.has(model)) continue;
    seen.add(model);
    result.push(model);
  }
  return result;
}

function validatePrivateKeyPem(
  value: string,
  name: string = "GITHUB_APP_PRIVATE_KEY",
): string {
  const normalized = value.replace(/\\n/g, "\n");
  if (!/-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(normalized)) {
    throw new ControlPlaneConfigError(`${name} must be a PEM private key`);
  }
  try {
    createPrivateKey(normalized);
  } catch {
    throw new ControlPlaneConfigError(`${name} is not a valid private key`);
  }
  return normalized;
}

export function createControlPlaneConfig(
  input: ControlPlaneConfigInput = {},
  baseDir: string = process.cwd(),
): ControlPlaneConfig {
  const production = input.production === true;
  const host = input.host ?? DEFAULTS.host;
  if (host.length === 0 || /\s/.test(host) || /[\0\r\n]/.test(host)) {
    throw new ControlPlaneConfigError("HOST must be a non-empty host name or address");
  }
  const port = requireInteger("port", input.port ?? DEFAULTS.port, 0, 65_535);

  if (input.databaseUrl === undefined) {
    throw new ControlPlaneConfigError("DATABASE_URL is required");
  }
  const databaseUrl = validateDatabaseUrl(input.databaseUrl);

  let operatorToken: string | undefined;
  let runnerToken: string | undefined;
  if (production) {
    if (
      (input.operatorToken !== undefined && input.operatorToken.length > 0) ||
      (input.runnerToken !== undefined && input.runnerToken.length > 0)
    ) {
      throw new ControlPlaneConfigError(
        "Shared CONTROL_PLANE_OPERATOR_TOKEN/CONTROL_PLANE_RUNNER_TOKEN are forbidden in production",
      );
    }
  } else {
    operatorToken = requireToken("CONTROL_PLANE_OPERATOR_TOKEN", input.operatorToken);
    runnerToken = requireToken("CONTROL_PLANE_RUNNER_TOKEN", input.runnerToken);
    if (operatorToken === runnerToken) {
      throw new ControlPlaneConfigError(
        "CONTROL_PLANE_OPERATOR_TOKEN and CONTROL_PLANE_RUNNER_TOKEN must differ",
      );
    }
  }

  let sessionSecret = input.sessionSecret;
  if (production) {
    if (sessionSecret === undefined || sessionSecret.length < 32 || sessionSecret.length > 512) {
      throw new ControlPlaneConfigError("SESSION_SECRET must be 32-512 characters in production");
    }
  } else if (sessionSecret === undefined) {
    sessionSecret = DEV_SESSION_SECRET;
  }

  const publicUrl = normalizePublicUrl(
    input.publicUrl ?? `http://${host === "::1" ? "[::1]" : host}:${port}`,
    host,
  );
  if (production && !publicUrl.startsWith("https://")) {
    throw new ControlPlaneConfigError("TLS is required in production: PUBLIC_URL must use https://");
  }
  const webDir = resolveWebDir(baseDir, input.webDir);

  let githubOAuth: GitHubOAuthConfig | undefined;
  if (input.githubOAuth !== undefined && input.githubOAuth !== null) {
    const oauth = input.githubOAuth;
    if (!oauth.clientId || !oauth.clientSecret) {
      throw new ControlPlaneConfigError("GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET are required");
    }
    const baseUrl = validateHttpBaseUrl(
      "GITHUB_OAUTH_BASE_URL",
      oauth.baseUrl ?? "https://github.com",
      true,
    );
    const apiBaseUrl = validateHttpBaseUrl(
      "GITHUB_API_BASE_URL",
      oauth.apiBaseUrl ?? "https://api.github.com",
      true,
    );
    const scope = oauth.scope ?? "";
    if (scope.length > 256 || /[\0\r\n]/.test(scope)) {
      throw new ControlPlaneConfigError("GITHUB_OAUTH_SCOPE is invalid");
    }
    const redirectUrl = validateRedirectUrl(
      "GITHUB_OAUTH_REDIRECT_URL",
      oauth.redirectUrl ?? `${publicUrl}/api/auth/github/callback`,
      publicUrl,
    );
    githubOAuth = {
      clientId: oauth.clientId,
      clientSecret: oauth.clientSecret,
      baseUrl,
      apiBaseUrl,
      scope,
      redirectUrl,
    };
  } else if (production) {
    throw new ControlPlaneConfigError(
      "GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET are required in production",
    );
  }

  const allowedWorkflowRefs = normalizeWorkflowRefs(input.allowedWorkflowRefs, production);
  let githubOidc: GitHubOidcConfig | undefined;
  if (input.githubOidc !== undefined && input.githubOidc !== null) {
    const oidc = input.githubOidc;
    if (!oidc.audience || oidc.audience.length > 256 || /[\s\0]/.test(oidc.audience)) {
      throw new ControlPlaneConfigError("GITHUB_OIDC_AUDIENCE must be a non-empty value without whitespace");
    }
    const issuer = validateHttpBaseUrl(
      "GITHUB_OIDC_ISSUER",
      oidc.issuer ?? DEFAULT_OIDC_ISSUER,
      true,
    );
    const jwksUrl = validateHttpBaseUrl(
      "GITHUB_OIDC_JWKS_URL",
      oidc.jwksUrl ?? (oidc.issuer !== undefined ? `${issuer}/.well-known/jwks` : DEFAULT_OIDC_JWKS_URL),
      true,
    );
    const workflowFile = oidc.workflowFile ?? input.workflowFile ?? DEFAULT_WORKFLOW_FILE;
    if (workflowFile !== DEFAULT_WORKFLOW_FILE) {
      throw new ControlPlaneConfigError(`Only the reviewed workflow ${DEFAULT_WORKFLOW_FILE} is allowed`);
    }
    githubOidc = {
      audience: oidc.audience,
      issuer,
      jwksUrl,
      allowedWorkflowRefs: normalizeWorkflowRefs(oidc.allowedWorkflowRefs ?? allowedWorkflowRefs, production),
      workflowFile,
    };
  } else if (production) {
    throw new ControlPlaneConfigError("GITHUB_OIDC_AUDIENCE is required in production");
  }
  if (input.workflowFile !== undefined && input.workflowFile !== DEFAULT_WORKFLOW_FILE) {
    throw new ControlPlaneConfigError(`Only the reviewed workflow ${DEFAULT_WORKFLOW_FILE} is allowed`);
  }

  let githubApp: GitHubAppConfig | undefined;
  if (input.githubApp !== undefined && input.githubApp !== null) {
    const app = input.githubApp;
    if (!app.appId || !/^\d{1,32}$/.test(app.appId)) {
      throw new ControlPlaneConfigError("GITHUB_APP_ID must be a numeric GitHub App id");
    }
    if (!app.privateKeyPem) {
      throw new ControlPlaneConfigError("GITHUB_APP_PRIVATE_KEY is required");
    }
    const apiBaseUrl = validateHttpBaseUrl(
      "GITHUB_API_BASE_URL",
      app.apiBaseUrl ?? githubOAuth?.apiBaseUrl ?? "https://api.github.com",
      true,
    );
    githubApp = {
      appId: app.appId,
      privateKeyPem: validatePrivateKeyPem(app.privateKeyPem),
      apiBaseUrl,
    };
  } else if (production) {
    throw new ControlPlaneConfigError(
      "GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY are required in production",
    );
  }

  const publishingEnabled = input.publishingEnabled === true;
  let githubPublisher: GitHubAppConfig | undefined;
  if (input.githubPublisher !== undefined && input.githubPublisher !== null) {
    const publisher = input.githubPublisher;
    if (!publisher.appId || !/^\d{1,32}$/.test(publisher.appId)) {
      throw new ControlPlaneConfigError(
        "GITHUB_PUBLISHER_APP_ID must be a numeric GitHub App id",
      );
    }
    if (!publisher.privateKeyPem) {
      throw new ControlPlaneConfigError("GITHUB_PUBLISHER_APP_PRIVATE_KEY is required");
    }
    if (githubApp !== undefined && githubApp.appId === publisher.appId) {
      throw new ControlPlaneConfigError(
        "GITHUB_PUBLISHER_APP_ID must be a separate GitHub App from GITHUB_APP_ID",
      );
    }
    const apiBaseUrl = validateHttpBaseUrl(
      "GITHUB_PUBLISHER_API_BASE_URL",
      publisher.apiBaseUrl ??
        (input.githubOAuth?.apiBaseUrl ?? githubApp?.apiBaseUrl ?? "https://api.github.com"),
      true,
    );
    githubPublisher = {
      appId: publisher.appId,
      privateKeyPem: validatePrivateKeyPem(
        publisher.privateKeyPem,
        "GITHUB_PUBLISHER_APP_PRIVATE_KEY",
      ),
      apiBaseUrl,
    };
  } else if (publishingEnabled) {
    throw new ControlPlaneConfigError(
      "GITHUB_PUBLISHER_APP_ID and GITHUB_PUBLISHER_APP_PRIVATE_KEY are required when publishing is enabled",
    );
  }

  if (publishingEnabled) {
    if (allowedRepositoriesInputMissing(input.allowedRepositories)) {
      throw new ControlPlaneConfigError(
        "ALLOWED_REPOSITORIES must be configured before publishing can be enabled",
      );
    }
    if (production && (input.artifactStoreDir === undefined || input.artifactEncryptionKey === undefined)) {
      throw new ControlPlaneConfigError(
        "ARTIFACT_STORE_DIR and ARTIFACT_ENCRYPTION_KEY are required when publishing is enabled in production",
      );
    }
  }

  const publisherConcurrency = requireInteger(
    "publisherConcurrency",
    input.publisherConcurrency ?? DEFAULTS.publisherConcurrency,
    1,
    4,
  );
  const publisherLeaseMs = requireInteger(
    "publisherLeaseMs",
    input.publisherLeaseMs ?? DEFAULTS.publisherLeaseMs,
    100,
    600_000,
  );
  const publisherTimeoutMs = requireInteger(
    "publisherTimeoutMs",
    input.publisherTimeoutMs ?? DEFAULTS.publisherTimeoutMs,
    100,
    600_000,
  );
  const publisherMaxAttempts = requireInteger(
    "publisherMaxAttempts",
    input.publisherMaxAttempts ?? DEFAULTS.publisherMaxAttempts,
    1,
    20,
  );
  let publisherTempDir: string | undefined;
  if (input.publisherTempDir !== undefined && input.publisherTempDir.length > 0) {
    const resolved = isAbsolute(input.publisherTempDir)
      ? input.publisherTempDir
      : resolve(baseDir, input.publisherTempDir);
    if (resolved.length > 4_096 || /[\0\r\n]/.test(resolved)) {
      throw new ControlPlaneConfigError("PUBLISHER_TEMP_DIR must be a valid path");
    }
    publisherTempDir = resolved;
  }

  const allowedRepositories = normalizeAllowedRepositories(input.allowedRepositories, production);
  if (production && allowedRepositories.length === 0) {
    throw new ControlPlaneConfigError("ALLOWED_REPOSITORIES must contain at least one repository in production");
  }

  const approverLogins = normalizeLogins(input.approverLogins, "APPROVER_GITHUB_LOGINS");
  const adminLogins = normalizeLogins(input.adminLogins, "ADMIN_GITHUB_LOGINS");

  let artifactStoreDir: string | undefined;
  if (input.artifactStoreDir !== undefined && input.artifactStoreDir.length > 0) {
    const resolved = isAbsolute(input.artifactStoreDir)
      ? input.artifactStoreDir
      : resolve(baseDir, input.artifactStoreDir);
    if (resolved.length > 4_096 || /[\0\r\n]/.test(resolved)) {
      throw new ControlPlaneConfigError("ARTIFACT_STORE_DIR must be a valid path");
    }
    artifactStoreDir = resolved;
  } else if (production) {
    throw new ControlPlaneConfigError("ARTIFACT_STORE_DIR is required in production");
  } else {
    artifactStoreDir = resolve(baseDir, ".agent-actions-console", "artifacts-store");
  }

  const artifactEncryptionKeys: Buffer[] = [];
  if (input.artifactEncryptionKey !== undefined && input.artifactEncryptionKey.length > 0) {
    artifactEncryptionKeys.push(parseEncryptionKey("ARTIFACT_ENCRYPTION_KEY", input.artifactEncryptionKey));
  }
  for (const previous of input.artifactEncryptionPreviousKeys ?? []) {
    if (previous.trim().length > 0) {
      artifactEncryptionKeys.push(parseEncryptionKey("ARTIFACT_ENCRYPTION_PREVIOUS_KEYS", previous));
    }
  }
  if (production && artifactEncryptionKeys.length === 0) {
    throw new ControlPlaneConfigError("ARTIFACT_ENCRYPTION_KEY is required in production");
  }

  const heartbeatIntervalMs = requireInteger(
    "heartbeatIntervalMs",
    input.heartbeatIntervalMs ?? DEFAULTS.heartbeatIntervalMs,
    20,
    600_000,
  );
  const runnerOfflineTimeoutMs = requireInteger(
    "runnerOfflineTimeoutMs",
    input.runnerOfflineTimeoutMs ?? DEFAULTS.runnerOfflineTimeoutMs,
    20,
    86_400_000,
  );
  const maxEventBytes = requireInteger(
    "maxEventBytes",
    input.maxEventBytes ?? DEFAULTS.maxEventBytes,
    1_024,
    16 * 1024 * 1024,
  );
  const maxPageLimit = requireInteger(
    "maxPageLimit",
    input.maxPageLimit ?? DEFAULTS.maxPageLimit,
    1,
    2_000,
  );
  const defaultPageLimit = requireInteger(
    "defaultPageLimit",
    input.defaultPageLimit ?? DEFAULTS.defaultPageLimit,
    1,
    maxPageLimit,
  );
  const maxOperatorBufferBytes = requireInteger(
    "maxOperatorBufferBytes",
    input.maxOperatorBufferBytes ?? DEFAULTS.maxOperatorBufferBytes,
    1_024,
    64 * 1024 * 1024,
  );
  const maxBufferedOperatorEvents = requireInteger(
    "maxBufferedOperatorEvents",
    input.maxBufferedOperatorEvents ?? DEFAULTS.maxBufferedOperatorEvents,
    1,
    100_000,
  );

  const cookieSecure =
    input.cookieSecure ?? (publicUrl.startsWith("https://") ? true : false);
  if (production && !cookieSecure) {
    throw new ControlPlaneConfigError("COOKIE_SECURE must be enabled in production");
  }

  const config: ControlPlaneConfig = {
    host,
    port,
    databaseUrl,
    databaseSsl: input.databaseSsl ?? false,
    production,
    ...(operatorToken !== undefined ? { operatorToken } : {}),
    ...(runnerToken !== undefined ? { runnerToken } : {}),
    sessionSecret,
    publicUrl,
    ...(webDir !== undefined ? { webDir } : {}),
    heartbeatIntervalMs,
    runnerOfflineTimeoutMs,
    maxEventBytes,
    defaultPageLimit,
    maxPageLimit,
    maxOperatorBufferBytes,
    maxBufferedOperatorEvents,
    cookieSecure,
    ...(githubOAuth !== undefined ? { githubOAuth } : {}),
    ...(githubOidc !== undefined ? { githubOidc } : {}),
    ...(githubApp !== undefined ? { githubApp } : {}),
    publishingEnabled,
    ...(githubPublisher !== undefined ? { githubPublisher } : {}),
    publisherConcurrency,
    publisherLeaseMs,
    publisherTimeoutMs,
    publisherMaxAttempts,
    ...(publisherTempDir !== undefined ? { publisherTempDir } : {}),
    allowedRepositories,
    allowedWorkflowRefs,
    workflowFile: DEFAULT_WORKFLOW_FILE,
    allowedModels: normalizeAllowedModels(input.allowedModels),
    approverLogins,
    adminLogins,
    ...(artifactStoreDir !== undefined ? { artifactStoreDir } : {}),
    artifactEncryptionKeys,
    runRetentionDays: requireInteger(
      "runRetentionDays",
      input.runRetentionDays ?? DEFAULTS.runRetentionDays,
      1,
      3_650,
    ),
    auditRetentionDays: requireInteger(
      "auditRetentionDays",
      input.auditRetentionDays ?? DEFAULTS.auditRetentionDays,
      1,
      3_650,
    ),
    permissionCacheTtlMs: requireInteger(
      "permissionCacheTtlMs",
      input.permissionCacheTtlMs ?? DEFAULTS.permissionCacheTtlMs,
      100,
      300_000,
    ),
    sessionTtlMs: requireInteger(
      "sessionTtlMs",
      input.sessionTtlMs ?? DEFAULTS.sessionTtlMs,
      60_000,
      7 * 24 * 60 * 60 * 1_000,
    ),
    oauthStateTtlMs: requireInteger(
      "oauthStateTtlMs",
      input.oauthStateTtlMs ?? DEFAULTS.oauthStateTtlMs,
      10_000,
      60 * 60 * 1_000,
    ),
    runnerSessionTtlMs: requireInteger(
      "runnerSessionTtlMs",
      input.runnerSessionTtlMs ?? DEFAULTS.runnerSessionTtlMs,
      30_000,
      24 * 60 * 60 * 1_000,
    ),
    runnerSessionReconnectGraceMs: requireInteger(
      "runnerSessionReconnectGraceMs",
      input.runnerSessionReconnectGraceMs ?? DEFAULTS.runnerSessionReconnectGraceMs,
      0,
      60 * 60 * 1_000,
    ),
    dispatchTimeoutMs: requireInteger(
      "dispatchTimeoutMs",
      input.dispatchTimeoutMs ?? DEFAULTS.dispatchTimeoutMs,
      100,
      15 * 60 * 1_000,
    ),
    maxRunsPerRepository: requireInteger(
      "maxRunsPerRepository",
      input.maxRunsPerRepository ?? DEFAULTS.maxRunsPerRepository,
      1,
      100,
    ),
    maxDispatchesPerUserPerHour: requireInteger(
      "maxDispatchesPerUserPerHour",
      input.maxDispatchesPerUserPerHour ?? DEFAULTS.maxDispatchesPerUserPerHour,
      1,
      1_000,
    ),
    maxOperatorMessagesPerWindow: requireInteger(
      "maxOperatorMessagesPerWindow",
      input.maxOperatorMessagesPerWindow ?? DEFAULTS.maxOperatorMessagesPerWindow,
      1,
      10_000,
    ),
    maxRunnerFramesPerWindow: requireInteger(
      "maxRunnerFramesPerWindow",
      input.maxRunnerFramesPerWindow ?? DEFAULTS.maxRunnerFramesPerWindow,
      1,
      100_000,
    ),
    rateLimitWindowMs: requireInteger(
      "rateLimitWindowMs",
      input.rateLimitWindowMs ?? DEFAULTS.rateLimitWindowMs,
      50,
      60_000,
    ),
    maxEventsPerRun: requireInteger(
      "maxEventsPerRun",
      input.maxEventsPerRun ?? DEFAULTS.maxEventsPerRun,
      1,
      10_000_000,
    ),
  };
  return config;
}

export function loadControlPlaneConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  baseDir: string = process.cwd(),
): ControlPlaneConfig {
  const input: ControlPlaneConfigInput = {};
  if (env.HOST !== undefined && env.HOST !== "") input.host = env.HOST;
  if (env.PORT !== undefined && env.PORT !== "") {
    input.port = parseIntegerEnv("PORT", env.PORT, DEFAULTS.port);
  }
  if (env.DATABASE_URL !== undefined && env.DATABASE_URL !== "") {
    input.databaseUrl = env.DATABASE_URL;
  }
  const production =
    env.NODE_ENV === "production" || env.CONTROL_PLANE_ENV === "production";
  if (production) input.production = true;
  if (env.CONTROL_PLANE_OPERATOR_TOKEN !== undefined && env.CONTROL_PLANE_OPERATOR_TOKEN !== "") {
    input.operatorToken = env.CONTROL_PLANE_OPERATOR_TOKEN;
  }
  if (env.CONTROL_PLANE_RUNNER_TOKEN !== undefined && env.CONTROL_PLANE_RUNNER_TOKEN !== "") {
    input.runnerToken = env.CONTROL_PLANE_RUNNER_TOKEN;
  }
  if (env.SESSION_SECRET !== undefined && env.SESSION_SECRET !== "") {
    input.sessionSecret = env.SESSION_SECRET;
  }
  if (env.PUBLIC_URL !== undefined && env.PUBLIC_URL !== "") {
    input.publicUrl = env.PUBLIC_URL;
  }
  if (env.WEB_DIR !== undefined && env.WEB_DIR !== "") input.webDir = env.WEB_DIR;
  if (env.DATABASE_SSL !== undefined && env.DATABASE_SSL !== "") {
    input.databaseSsl = parseBoolean("DATABASE_SSL", env.DATABASE_SSL, false);
  }
  input.heartbeatIntervalMs = parseIntegerEnv(
    "HEARTBEAT_INTERVAL_MS",
    env.HEARTBEAT_INTERVAL_MS,
    DEFAULTS.heartbeatIntervalMs,
  );
  input.runnerOfflineTimeoutMs = parseIntegerEnv(
    "RUNNER_OFFLINE_TIMEOUT_MS",
    env.RUNNER_OFFLINE_TIMEOUT_MS,
    DEFAULTS.runnerOfflineTimeoutMs,
  );
  input.maxEventBytes = parseIntegerEnv(
    "MAX_EVENT_BYTES",
    env.MAX_EVENT_BYTES,
    DEFAULTS.maxEventBytes,
  );
  input.defaultPageLimit = parseIntegerEnv(
    "DEFAULT_PAGE_LIMIT",
    env.DEFAULT_PAGE_LIMIT,
    DEFAULTS.defaultPageLimit,
  );
  input.maxPageLimit = parseIntegerEnv(
    "MAX_PAGE_LIMIT",
    env.MAX_PAGE_LIMIT,
    DEFAULTS.maxPageLimit,
  );
  input.maxOperatorBufferBytes = parseIntegerEnv(
    "MAX_OPERATOR_BUFFER_BYTES",
    env.MAX_OPERATOR_BUFFER_BYTES,
    DEFAULTS.maxOperatorBufferBytes,
  );
  input.maxBufferedOperatorEvents = parseIntegerEnv(
    "MAX_BUFFERED_OPERATOR_EVENTS",
    env.MAX_BUFFERED_OPERATOR_EVENTS,
    DEFAULTS.maxBufferedOperatorEvents,
  );
  if (env.COOKIE_SECURE !== undefined && env.COOKIE_SECURE !== "") {
    input.cookieSecure = parseBoolean("COOKIE_SECURE", env.COOKIE_SECURE, false);
  }

  if (env.GITHUB_OAUTH_CLIENT_ID !== undefined) {
    input.githubOAuth = {
      ...(input.githubOAuth ?? {}),
      clientId: env.GITHUB_OAUTH_CLIENT_ID,
      clientSecret: env.GITHUB_OAUTH_CLIENT_SECRET ?? "",
      ...(env.GITHUB_OAUTH_SCOPE !== undefined ? { scope: env.GITHUB_OAUTH_SCOPE } : {}),
      ...(env.GITHUB_OAUTH_BASE_URL !== undefined ? { baseUrl: env.GITHUB_OAUTH_BASE_URL } : {}),
      ...(env.GITHUB_API_BASE_URL !== undefined ? { apiBaseUrl: env.GITHUB_API_BASE_URL } : {}),
      ...(env.GITHUB_OAUTH_REDIRECT_URL !== undefined
        ? { redirectUrl: env.GITHUB_OAUTH_REDIRECT_URL }
        : {}),
    };
  }
  if (env.GITHUB_OIDC_AUDIENCE !== undefined && env.GITHUB_OIDC_AUDIENCE !== "") {
    input.githubOidc = {
      audience: env.GITHUB_OIDC_AUDIENCE,
      ...(env.GITHUB_OIDC_ISSUER !== undefined ? { issuer: env.GITHUB_OIDC_ISSUER } : {}),
      ...(env.GITHUB_OIDC_JWKS_URL !== undefined ? { jwksUrl: env.GITHUB_OIDC_JWKS_URL } : {}),
      ...(parseListEnv(env.ALLOWED_WORKFLOW_REFS) !== undefined
        ? { allowedWorkflowRefs: parseListEnv(env.ALLOWED_WORKFLOW_REFS) }
        : {}),
    };
  }
  const allowedWorkflowRefsEnv = parseListEnv(env.ALLOWED_WORKFLOW_REFS);
  if (allowedWorkflowRefsEnv !== undefined) input.allowedWorkflowRefs = allowedWorkflowRefsEnv;
  const allowedReposEnv = parseListEnv(env.ALLOWED_REPOSITORIES);
  if (allowedReposEnv !== undefined) input.allowedRepositories = allowedReposEnv;
  if (env.ALLOWED_MODELS !== undefined && env.ALLOWED_MODELS.trim() !== "") {
    input.allowedModels = parseListEnv(env.ALLOWED_MODELS) ?? [];
  }
  const approvers = parseListEnv(env.APPROVER_GITHUB_LOGINS);
  if (approvers !== undefined) input.approverLogins = approvers;
  const admins = parseListEnv(env.ADMIN_GITHUB_LOGINS);
  if (admins !== undefined) input.adminLogins = admins;
  if (
    env.GITHUB_APP_ID !== undefined ||
    env.GITHUB_APP_PRIVATE_KEY !== undefined
  ) {
    input.githubApp = {
      appId: env.GITHUB_APP_ID ?? "",
      privateKeyPem: env.GITHUB_APP_PRIVATE_KEY ?? "",
      ...(env.GITHUB_API_BASE_URL !== undefined ? { apiBaseUrl: env.GITHUB_API_BASE_URL } : {}),
    };
  }
  if (env.PUBLISHING_ENABLED !== undefined && env.PUBLISHING_ENABLED !== "") {
    input.publishingEnabled = parseBoolean("PUBLISHING_ENABLED", env.PUBLISHING_ENABLED, false);
  }
  if (
    env.GITHUB_PUBLISHER_APP_ID !== undefined ||
    env.GITHUB_PUBLISHER_APP_PRIVATE_KEY !== undefined
  ) {
    input.githubPublisher = {
      appId: env.GITHUB_PUBLISHER_APP_ID ?? "",
      privateKeyPem: env.GITHUB_PUBLISHER_APP_PRIVATE_KEY ?? "",
      ...(env.GITHUB_PUBLISHER_API_BASE_URL !== undefined
        ? { apiBaseUrl: env.GITHUB_PUBLISHER_API_BASE_URL }
        : env.GITHUB_API_BASE_URL !== undefined
          ? { apiBaseUrl: env.GITHUB_API_BASE_URL }
          : {}),
    };
  }
  input.publisherConcurrency = parseIntegerEnv(
    "PUBLISHER_CONCURRENCY",
    env.PUBLISHER_CONCURRENCY,
    DEFAULTS.publisherConcurrency,
  );
  input.publisherLeaseMs = parseIntegerEnv(
    "PUBLISHER_LEASE_MS",
    env.PUBLISHER_LEASE_MS,
    DEFAULTS.publisherLeaseMs,
  );
  input.publisherTimeoutMs = parseIntegerEnv(
    "PUBLISHER_TIMEOUT_MS",
    env.PUBLISHER_TIMEOUT_MS,
    DEFAULTS.publisherTimeoutMs,
  );
  input.publisherMaxAttempts = parseIntegerEnv(
    "PUBLISHER_MAX_ATTEMPTS",
    env.PUBLISHER_MAX_ATTEMPTS,
    DEFAULTS.publisherMaxAttempts,
  );
  if (env.PUBLISHER_TEMP_DIR !== undefined && env.PUBLISHER_TEMP_DIR !== "") {
    input.publisherTempDir = env.PUBLISHER_TEMP_DIR;
  }
  if (env.ARTIFACT_STORE_DIR !== undefined && env.ARTIFACT_STORE_DIR !== "") {
    input.artifactStoreDir = env.ARTIFACT_STORE_DIR;
  }
  if (env.ARTIFACT_ENCRYPTION_KEY !== undefined && env.ARTIFACT_ENCRYPTION_KEY !== "") {
    input.artifactEncryptionKey = env.ARTIFACT_ENCRYPTION_KEY;
  }
  const previousKeys = parseListEnv(env.ARTIFACT_ENCRYPTION_PREVIOUS_KEYS);
  if (previousKeys !== undefined) input.artifactEncryptionPreviousKeys = previousKeys;
  input.runRetentionDays = parseIntegerEnv(
    "RUN_RETENTION_DAYS",
    env.RUN_RETENTION_DAYS,
    DEFAULTS.runRetentionDays,
  );
  input.auditRetentionDays = parseIntegerEnv(
    "AUDIT_RETENTION_DAYS",
    env.AUDIT_RETENTION_DAYS,
    DEFAULTS.auditRetentionDays,
  );
  input.permissionCacheTtlMs = parseIntegerEnv(
    "PERMISSION_CACHE_TTL_MS",
    env.PERMISSION_CACHE_TTL_MS,
    DEFAULTS.permissionCacheTtlMs,
  );
  input.sessionTtlMs = parseIntegerEnv("SESSION_TTL_MS", env.SESSION_TTL_MS, DEFAULTS.sessionTtlMs);
  input.oauthStateTtlMs = parseIntegerEnv(
    "OAUTH_STATE_TTL_MS",
    env.OAUTH_STATE_TTL_MS,
    DEFAULTS.oauthStateTtlMs,
  );
  input.runnerSessionTtlMs = parseIntegerEnv(
    "RUNNER_SESSION_TTL_MS",
    env.RUNNER_SESSION_TTL_MS,
    DEFAULTS.runnerSessionTtlMs,
  );
  input.runnerSessionReconnectGraceMs = parseIntegerEnv(
    "RUNNER_SESSION_RECONNECT_GRACE_MS",
    env.RUNNER_SESSION_RECONNECT_GRACE_MS,
    DEFAULTS.runnerSessionReconnectGraceMs,
  );
  input.dispatchTimeoutMs = parseIntegerEnv(
    "DISPATCH_TIMEOUT_MS",
    env.DISPATCH_TIMEOUT_MS,
    DEFAULTS.dispatchTimeoutMs,
  );
  input.maxRunsPerRepository = parseIntegerEnv(
    "MAX_RUNS_PER_REPOSITORY",
    env.MAX_RUNS_PER_REPOSITORY,
    DEFAULTS.maxRunsPerRepository,
  );
  input.maxDispatchesPerUserPerHour = parseIntegerEnv(
    "MAX_DISPATCHES_PER_USER_PER_HOUR",
    env.MAX_DISPATCHES_PER_USER_PER_HOUR,
    DEFAULTS.maxDispatchesPerUserPerHour,
  );
  input.maxOperatorMessagesPerWindow = parseIntegerEnv(
    "MAX_OPERATOR_MESSAGES_PER_WINDOW",
    env.MAX_OPERATOR_MESSAGES_PER_WINDOW,
    DEFAULTS.maxOperatorMessagesPerWindow,
  );
  input.maxRunnerFramesPerWindow = parseIntegerEnv(
    "MAX_RUNNER_FRAMES_PER_WINDOW",
    env.MAX_RUNNER_FRAMES_PER_WINDOW,
    DEFAULTS.maxRunnerFramesPerWindow,
  );
  input.rateLimitWindowMs = parseIntegerEnv(
    "RATE_LIMIT_WINDOW_MS",
    env.RATE_LIMIT_WINDOW_MS,
    DEFAULTS.rateLimitWindowMs,
  );
  input.maxEventsPerRun = parseIntegerEnv(
    "MAX_EVENTS_PER_RUN",
    env.MAX_EVENTS_PER_RUN,
    DEFAULTS.maxEventsPerRun,
  );
  return createControlPlaneConfig(input, baseDir);
}

/** Redacted summary safe for startup diagnostics (never includes tokens, keys, or database URL). */
export function describeConfig(config: ControlPlaneConfig): string {
  return [
    `host=${config.host}`,
    `port=${config.port}`,
    `production=${config.production}`,
    `publicUrl=${config.publicUrl}`,
    `auth=${config.production ? "github-oidc-oauth" : "dev-token"}`,
    `allowedRepositories=${config.allowedRepositories.length}`,
    `publishingEnabled=${config.publishingEnabled}`,
    `heartbeatIntervalMs=${config.heartbeatIntervalMs}`,
    `runnerOfflineTimeoutMs=${config.runnerOfflineTimeoutMs}`,
    `runRetentionDays=${config.runRetentionDays}`,
    `auditRetentionDays=${config.auditRetentionDays}`,
  ].join(" ");
}
