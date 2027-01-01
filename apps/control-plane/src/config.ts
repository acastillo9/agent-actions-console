import { createPrivateKey } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  JIRA_SYNC_CATEGORIES,
  RELAY_LIMITS,
  type JiraSyncCategory,
  type JiraSyncTarget,
} from "@agent-actions-console/protocol";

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

export interface GitHubFeedbackConfig {
  repositories: Array<AllowedRepository & { id: number }>;
  webhookSecret: string;
  mention: string;
  ciRepositories: Array<AllowedRepository & { id: number }>;
  ciAppId?: number;
}

interface GitHubFeedbackInput {
  repositories?: Array<string | AllowedRepository>;
  webhookSecret?: string;
  mention?: string;
  ciRepositories?: Array<string | AllowedRepository>;
  ciAppId?: number;
}

export interface JiraSiteConfig {
  key: string;
  baseUrl: string;
}

export interface JiraServiceAccountConfig {
  email: string;
  apiToken: string;
  accountId?: string;
}

export interface JiraReadyStatusConfig {
  name: string;
  id?: string;
}

export type JiraSyncMode = "disabled" | "dry_run" | "enabled";
export type JiraSyncTargetMap = Partial<Record<JiraSyncCategory, JiraSyncTarget>>;

export interface JiraProjectMapping {
  projectKey: string;
  repository: AllowedRepository & { id: number };
  baseRef: string;
  model: string;
  executionMode: "inline" | "subagent";
  acceptanceCriteriaFieldId: string;
  modelFieldId?: string;
  effortFieldId?: string;
  syncTargets?: JiraSyncTargetMap;
}

export interface JiraConfig {
  site: JiraSiteConfig;
  webhookSecret: string;
  serviceAccount: JiraServiceAccountConfig;
  readyStatus: JiraReadyStatusConfig;
  allowedIssueTypes: string[];
  allowedReadyActorAccountIds: string[];
  projectMappings: JiraProjectMapping[];
  modelFieldId?: string;
  effortFieldId?: string;
  /** Validation-only intake mode; performs no GitHub dispatch or Jira writes. */
  dryRun: boolean;
  syncMode: JiraSyncMode;
  syncTargets: JiraSyncTargetMap;
  maxWebhookBytes: number;
  requestTimeoutMs: number;
  maxResponseBytes: number;
  maxSummaryChars: number;
  maxDescriptionChars: number;
  maxAcceptanceCriteriaChars: number;
  /** Opt-in inclusion of recent human Jira comments in the untrusted objective template. */
  includeComments: boolean;
  /** Opt-in inclusion of parent Epic key and summary in the untrusted objective template. */
  includeParentEpic: boolean;
  maxCommentsCount: number;
  maxCommentChars: number;
  maxTotalCommentsChars: number;
  maxParentSummaryChars: number;
  maxQueueDepth: number;
  maxQueuedPerProject: number;
  maxQueuedPerRepository: number;
  maxDispatchesPerHour: number;
  schedulerConcurrency: number;
  schedulerLeaseMs: number;
  schedulerIntervalMs: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  maxDispatchAttempts: number;
  maxIntakeAttempts: number;
  reconcileIntervalMs: number;
  reconcileLimit: number;
  syncConcurrency: number;
  syncLeaseMs: number;
  syncIntervalMs: number;
  syncMaxAttempts: number;
  syncRetryBaseDelayMs: number;
  syncRetryMaxDelayMs: number;
}

export interface JiraProjectMappingInput {
  projectKey: string;
  repository: string | { owner: string; name: string };
  baseRef: string;
  model: string;
  executionMode: "inline" | "subagent";
  acceptanceCriteriaFieldId?: string;
  modelFieldId?: string;
  effortFieldId?: string;
  syncTargets?: JiraSyncTargetMap;
}

export interface JiraConfigInput {
  enabled?: boolean;
  siteKey?: string;
  siteUrl?: string;
  webhookSecret?: string;
  serviceAccountEmail?: string;
  apiToken?: string;
  serviceAccountAccountId?: string;
  readyStatusName?: string;
  readyStatusId?: string;
  readyStatus?: { name?: string; id?: string };
  acceptanceCriteriaFieldId?: string;
  modelFieldId?: string;
  effortFieldId?: string;
  allowedIssueTypes?: string[];
  allowedReadyActorAccountIds?: string[];
  projectMappings?: Array<string | JiraProjectMappingInput>;
  maxWebhookBytes?: number;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  maxSummaryChars?: number;
  maxDescriptionChars?: number;
  maxAcceptanceCriteriaChars?: number;
  includeComments?: boolean;
  includeParentEpic?: boolean;
  maxCommentsCount?: number;
  maxCommentChars?: number;
  maxTotalCommentsChars?: number;
  maxParentSummaryChars?: number;
  maxQueueDepth?: number;
  maxQueuedPerProject?: number;
  maxQueuedPerRepository?: number;
  maxDispatchesPerHour?: number;
  schedulerConcurrency?: number;
  schedulerLeaseMs?: number;
  schedulerIntervalMs?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  maxDispatchAttempts?: number;
  maxIntakeAttempts?: number;
  reconcileIntervalMs?: number;
  reconcileLimit?: number;
  dryRun?: boolean;
  syncMode?: JiraSyncMode;
  syncTargets?: JiraSyncTargetMap;
  syncConcurrency?: number;
  syncLeaseMs?: number;
  syncIntervalMs?: number;
  syncMaxAttempts?: number;
  syncRetryBaseDelayMs?: number;
  syncRetryMaxDelayMs?: number;
}

export interface ControlPlaneConfig {
  /** Trusted repository that hosts the reviewed workflow and runner source. */
  githubWorkflowRepository?: AllowedRepository & { id: number };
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
  githubFeedback?: GitHubFeedbackConfig;
  /** Secure hosted publication is disabled by default. */
  publishingEnabled: boolean;
  /** Separate least-privilege Publisher App (contents/pull-requests write). */
  githubPublisher?: GitHubAppConfig;
  publisherConcurrency: number;
  publisherLeaseMs: number;
  publisherTimeoutMs: number;
  publisherMaxAttempts: number;
  publisherTempDir?: string;
  /** Jira intake is disabled by default; absent when disabled. */
  jira?: JiraConfig;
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
  workItemRetentionDays: number;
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
  runProjectionCompactionEnabled: boolean;
}

export interface ControlPlaneConfigInput {
  githubWorkflowRepository?: string | (AllowedRepository & { id?: number }) | null;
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
  githubFeedback?: GitHubFeedbackInput;
  publishingEnabled?: boolean;
  githubPublisher?: Partial<GitHubAppConfig> | null;
  publisherConcurrency?: number;
  publisherLeaseMs?: number;
  publisherTimeoutMs?: number;
  publisherMaxAttempts?: number;
  publisherTempDir?: string;
  jira?: Partial<JiraConfigInput> | null;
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
  workItemRetentionDays?: number;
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
  runProjectionCompactionEnabled?: boolean;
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
  workItemRetentionDays: 365,
  permissionCacheTtlMs: 60_000,
  sessionTtlMs: 12 * 60 * 60 * 1_000,
  oauthStateTtlMs: 10 * 60 * 1_000,
  runnerSessionTtlMs: 15 * 60 * 1_000,
  runnerSessionReconnectGraceMs: 60_000,
  dispatchTimeoutMs: 600_000,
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
  jira: {
    maxWebhookBytes: 256 * 1024,
    requestTimeoutMs: 10_000,
    maxResponseBytes: 1024 * 1024,
    maxSummaryChars: 2_000,
    maxDescriptionChars: 6_000,
    maxAcceptanceCriteriaChars: 4_000,
    includeComments: false,
    includeParentEpic: false,
    maxCommentsCount: 5,
    maxCommentChars: 600,
    maxTotalCommentsChars: 2_000,
    maxParentSummaryChars: 300,
    maxQueueDepth: 100,
    maxQueuedPerProject: 25,
    maxQueuedPerRepository: 25,
    maxDispatchesPerHour: 20,
    schedulerConcurrency: 2,
    schedulerLeaseMs: 30_000,
    schedulerIntervalMs: 1_000,
    retryBaseDelayMs: 1_000,
    retryMaxDelayMs: 300_000,
    maxDispatchAttempts: 20,
    maxIntakeAttempts: 5,
    reconcileIntervalMs: 60_000,
    reconcileLimit: 25,
    syncConcurrency: 2,
    syncLeaseMs: 30_000,
    syncIntervalMs: 500,
    syncMaxAttempts: 8,
    syncRetryBaseDelayMs: 1_000,
    syncRetryMaxDelayMs: 300_000,
  },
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

function normalizeGitHubFeedback(
  input: GitHubFeedbackInput,
  config: ControlPlaneConfig,
): GitHubFeedbackConfig {
  if (!config.publishingEnabled || !config.githubPublisher || !config.githubApp ||
      !config.githubWorkflowRepository || !config.allowedWorkflowRefs.length) {
    throw new ControlPlaneConfigError("PR follow-ups require publishing and GitHub workflow dispatch");
  }
  const subset = (entries: GitHubFeedbackInput["repositories"], allowed: AllowedRepository[]) => {
    const ids = new Set<number>();
    return normalizeAllowedRepositories(entries, true).map(({ owner, name, id }) => {
      if (id === undefined || !Number.isSafeInteger(id) || ids.has(id) ||
          [owner, name].some((part) => part === "." || part === "..") ||
          !allowed.some((repo) => repo.owner === owner && repo.name === name && repo.id === id)) {
        throw new ControlPlaneConfigError("PR repositories must be exact, unique allowlisted owner/name=id entries");
      }
      ids.add(id);
      return { owner, name, id };
    });
  };
  const repositories = subset(input.repositories, config.allowedRepositories);
  if (!repositories.length) throw new ControlPlaneConfigError("GITHUB_PR_FOLLOWUP_REPOSITORIES is required");
  const webhookSecret = requireToken("GITHUB_PR_WEBHOOK_SECRET", input.webhookSecret);
  const otherSecrets = [
    config.sessionSecret, config.operatorToken, config.runnerToken, config.githubOAuth?.clientSecret,
    config.jira?.webhookSecret, config.jira?.serviceAccount.apiToken,
  ];
  // Compare decoded bytes so case and padding cannot disguise reuse of a rotation key.
  const keyBytes = Buffer.from(webhookSecret, /^[0-9a-f]{64}$/i.test(webhookSecret) ? "hex" : "base64");
  if (webhookSecret.length < 32 || otherSecrets.includes(webhookSecret) ||
      config.artifactEncryptionKeys.some((key) => key.equals(keyBytes))) {
    throw new ControlPlaneConfigError("GITHUB_PR_WEBHOOK_SECRET must be a dedicated secret of at least 32 characters");
  }
  const mention = input.mention ?? "@agent-actions-console";
  if (!/^@[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(mention)) {
    throw new ControlPlaneConfigError("GITHUB_PR_MENTION must be an exact @login");
  }
  const ciRepositories = subset(input.ciRepositories, repositories);
  const { ciAppId } = input;
  if ((ciAppId === undefined) !== (ciRepositories.length === 0) ||
      (ciAppId !== undefined && (!Number.isSafeInteger(ciAppId) || ciAppId < 1))) {
    throw new ControlPlaneConfigError("GITHUB_PR_CI_REPOSITORIES and a positive GITHUB_PR_CI_APP_ID must be configured together");
  }
  return { repositories, mention, webhookSecret, ciRepositories, ...(ciAppId !== undefined ? { ciAppId } : {}) };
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

function normalizeJiraIssueTypes(types: string[] | undefined): string[] {
  const list = types === undefined || types.length === 0 ? ["Task", "Story", "Bug"] : types;
  const result: string[] = [];
  const seen = new Set<string>();
  if (list.length > 50) {
    throw new ControlPlaneConfigError("JIRA_ALLOWED_ISSUE_TYPES must contain at most 50 entries");
  }
  for (const raw of list) {
    const name = raw.trim();
    if (name.length < 1 || name.length > 80 || /[\0\r\n]/.test(name)) {
      throw new ControlPlaneConfigError("JIRA_ALLOWED_ISSUE_TYPES contains an invalid issue type name");
    }
    if (seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  if (result.length === 0) {
    throw new ControlPlaneConfigError("JIRA_ALLOWED_ISSUE_TYPES must not be empty when Jira is enabled");
  }
  return result;
}

function normalizeJiraActorIds(ids: string[] | undefined): string[] {
  if (ids === undefined) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  if (ids.length > 100) {
    throw new ControlPlaneConfigError("JIRA_ALLOWED_READY_ACTOR_ACCOUNT_IDS must contain at most 100 entries");
  }
  for (const raw of ids) {
    const id = raw.trim();
    if (!/^[A-Za-z0-9:_.@-]{1,128}$/.test(id)) {
      throw new ControlPlaneConfigError(
        "JIRA_ALLOWED_READY_ACTOR_ACCOUNT_IDS contains an invalid account id",
      );
    }
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function parseJiraMappingString(
  value: string,
  fallbackAcceptanceFieldId?: string,
): JiraProjectMappingInput {
  const raw = value.trim();
  if (raw.includes("*") || raw.includes("?")) {
    throw new ControlPlaneConfigError("JIRA_PROJECT_MAPPINGS must use exact entries, not wildcards");
  }
  const eqIndex = raw.indexOf("=");
  if (eqIndex <= 0) {
    throw new ControlPlaneConfigError(
      "JIRA_PROJECT_MAPPINGS entry must be PROJECT=owner/name|baseRef|model|executionMode|acceptanceFieldId",
    );
  }
  const projectKey = raw.slice(0, eqIndex).trim();
  const fields = raw.slice(eqIndex + 1).split("|");
  const effectiveFields = fields.length === 4 && fallbackAcceptanceFieldId ? [...fields, fallbackAcceptanceFieldId] : fields;
  if (effectiveFields.length !== 5) {
    throw new ControlPlaneConfigError(
      "JIRA_PROJECT_MAPPINGS entry must be PROJECT=owner/name|baseRef|model|executionMode|acceptanceFieldId",
    );
  }
  const [repository, baseRef, model, executionMode, acceptanceCriteriaFieldId] = effectiveFields;
  if (
    repository === undefined ||
    baseRef === undefined ||
    model === undefined ||
    executionMode === undefined ||
    acceptanceCriteriaFieldId === undefined
  ) {
    throw new ControlPlaneConfigError("JIRA_PROJECT_MAPPINGS entry is incomplete");
  }
  if (executionMode !== "inline" && executionMode !== "subagent") {
    throw new ControlPlaneConfigError("JIRA_PROJECT_MAPPINGS executionMode must be inline or subagent");
  }
  return {
    projectKey,
    repository: repository.trim(),
    baseRef: baseRef.trim(),
    model: model.trim(),
    executionMode,
    acceptanceCriteriaFieldId: acceptanceCriteriaFieldId.trim(),
  };
}

function normalizeJiraSyncTargetMap(
  name: string,
  value: unknown,
): JiraSyncTargetMap {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new ControlPlaneConfigError(`${name} must be an object keyed by sync category`);
  }
  const result: JiraSyncTargetMap = {};
  for (const [category, rawTarget] of Object.entries(value as Record<string, unknown>)) {
    if (!JIRA_SYNC_CATEGORIES.includes(category as JiraSyncCategory)) {
      throw new ControlPlaneConfigError(`${name} contains an unknown sync category`);
    }
    if (typeof rawTarget !== "object" || rawTarget === null || Array.isArray(rawTarget)) {
      throw new ControlPlaneConfigError(`${name}.${category} must be a status target object`);
    }
    const target = rawTarget as Record<string, unknown>;
    const statusName = typeof target.statusName === "string" ? target.statusName.trim() : "";
    if (
      statusName.length < 1 ||
      statusName.length > 100 ||
      /[\0\r\n]/.test(statusName)
    ) {
      throw new ControlPlaneConfigError(
        `${name}.${category}.statusName must be a non-empty exact Jira status name`,
      );
    }
    let statusId: string | undefined;
    if (target.statusId !== undefined && target.statusId !== "") {
      if (typeof target.statusId !== "string" || !/^\d{1,32}$/.test(target.statusId.trim())) {
        throw new ControlPlaneConfigError(`${name}.${category}.statusId must be a numeric Jira status id`);
      }
      statusId = target.statusId.trim();
    }
    let transitionId: string | undefined;
    if (target.transitionId !== undefined && target.transitionId !== "") {
      if (
        typeof target.transitionId !== "string" ||
        !/^\d{1,32}$/.test(target.transitionId.trim())
      ) {
        throw new ControlPlaneConfigError(
          `${name}.${category}.transitionId must be a numeric Jira transition id`,
        );
      }
      transitionId = target.transitionId.trim();
    }
    result[category as JiraSyncCategory] = {
      statusName,
      ...(statusId !== undefined ? { statusId } : {}),
      ...(transitionId !== undefined ? { transitionId } : {}),
    };
  }
  return result;
}

function parseJiraSyncTargetsEnv(value: string | undefined): JiraSyncTargetMap | undefined {
  const entries = parseListEnv(value);
  if (entries === undefined) return undefined;
  const raw: Record<string, { statusName: string; statusId?: string; transitionId?: string }> = {};
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq <= 0) {
      throw new ControlPlaneConfigError(
        "JIRA_SYNC_TARGETS entries must use category=StatusName[#statusId][@transitionId]",
      );
    }
    const category = entry.slice(0, eq).trim();
    const rest = entry.slice(eq + 1).trim();
    if (!JIRA_SYNC_CATEGORIES.includes(category as JiraSyncCategory)) {
      throw new ControlPlaneConfigError("JIRA_SYNC_TARGETS contains an unknown sync category");
    }
    if (Object.prototype.hasOwnProperty.call(raw, category)) {
      throw new ControlPlaneConfigError("JIRA_SYNC_TARGETS must not contain duplicate categories");
    }
    const match = /^(.+?)(?:#(\d{1,32}))?(?:@(\d{1,32}))?$/.exec(rest);
    if (!match || !match[1]) {
      throw new ControlPlaneConfigError(
        "JIRA_SYNC_TARGETS entries must use category=StatusName[#statusId][@transitionId]",
      );
    }
    raw[category] = {
      statusName: match[1].trim(),
      ...(match[2] !== undefined ? { statusId: match[2] } : {}),
      ...(match[3] !== undefined ? { transitionId: match[3] } : {}),
    };
  }
  return normalizeJiraSyncTargetMap("JIRA_SYNC_TARGETS", raw);
}

function normalizeJiraConfig(
  inputJira: Partial<JiraConfigInput> | null | undefined,
  allowedRepositories: AllowedRepository[],
  allowedModels: string[],
  production: boolean,
): JiraConfig | undefined {
  if (inputJira === undefined || inputJira === null || inputJira.enabled !== true) {
    return undefined;
  }
  if (production) {
    // The remaining checks below enforce the full fail-closed Jira configuration.
    void production;
  }
  const siteKey = (inputJira.siteKey ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(siteKey)) {
    throw new ControlPlaneConfigError(
      "JIRA_SITE_KEY must be 1-64 characters of letters, digits, dot, underscore or dash",
    );
  }
  if (!inputJira.siteUrl) {
    throw new ControlPlaneConfigError("JIRA_SITE_URL is required when Jira is enabled");
  }
  const siteUrl = validateHttpBaseUrl("JIRA_SITE_URL", inputJira.siteUrl, true);
  const webhookSecret = requireToken("JIRA_WEBHOOK_SECRET", inputJira.webhookSecret);
  const serviceAccountEmail = (inputJira.serviceAccountEmail ?? "").trim();
  if (
    serviceAccountEmail.length < 3 ||
    serviceAccountEmail.length > 320 ||
    !/^[^\s@]+@[^\s@]+$/.test(serviceAccountEmail) ||
    /[\0\r\n]/.test(serviceAccountEmail)
  ) {
    throw new ControlPlaneConfigError(
      "JIRA_SERVICE_ACCOUNT_EMAIL must be a valid email address when Jira is enabled",
    );
  }
  const apiToken = inputJira.apiToken ?? "";
  if (
    apiToken.length < 8 ||
    apiToken.length > 4096 ||
    /[\s\0\r\n]/.test(apiToken)
  ) {
    throw new ControlPlaneConfigError(
      "JIRA_API_TOKEN must be 8-4096 non-whitespace characters when Jira is enabled",
    );
  }
  const readyStatusName = (
    inputJira.readyStatusName ??
    inputJira.readyStatus?.name ??
    ""
  ).trim();
  if (
    readyStatusName.length < 1 ||
    readyStatusName.length > 100 ||
    /[\0\r\n]/.test(readyStatusName)
  ) {
    throw new ControlPlaneConfigError(
      "JIRA_READY_STATUS must be a non-empty exact status name when Jira is enabled",
    );
  }
  let readyStatusId: string | undefined;
  const rawReadyStatusId = inputJira.readyStatusId ?? inputJira.readyStatus?.id;
  if (rawReadyStatusId !== undefined && rawReadyStatusId !== "") {
    const trimmed = rawReadyStatusId.trim();
    if (!/^\d{1,32}$/.test(trimmed)) {
      throw new ControlPlaneConfigError("JIRA_READY_STATUS_ID must be a numeric Jira status id");
    }
    readyStatusId = trimmed;
  }
  let serviceAccountAccountId: string | undefined;
  if (inputJira.serviceAccountAccountId !== undefined && inputJira.serviceAccountAccountId !== "") {
    const trimmed = inputJira.serviceAccountAccountId.trim();
    if (!/^[A-Za-z0-9:_.@-]{1,128}$/.test(trimmed)) {
      throw new ControlPlaneConfigError(
        "JIRA_SERVICE_ACCOUNT_ACCOUNT_ID contains an invalid account id",
      );
    }
    serviceAccountAccountId = trimmed;
  }
  const allowedIssueTypes = normalizeJiraIssueTypes(inputJira.allowedIssueTypes);
  const allowedReadyActorAccountIds = normalizeJiraActorIds(
    inputJira.allowedReadyActorAccountIds,
  );
  const rawMappings = inputJira.projectMappings ?? [];
  if (rawMappings.length === 0) {
    throw new ControlPlaneConfigError(
      "JIRA_PROJECT_MAPPINGS must contain at least one exact project mapping when Jira is enabled",
    );
  }
  if (rawMappings.length > 200) {
    throw new ControlPlaneConfigError("JIRA_PROJECT_MAPPINGS must contain at most 200 mappings");
  }
  const projectMappings: JiraProjectMapping[] = [];
  const seenProjects = new Set<string>();
  const seenRepos = new Set<string>();
  for (const rawMapping of rawMappings) {
    const mapping =
      typeof rawMapping === "string"
        ? parseJiraMappingString(rawMapping, inputJira.acceptanceCriteriaFieldId)
        : rawMapping;
    const projectKey = typeof mapping.projectKey === "string" ? mapping.projectKey.trim() : "";
    if (!/^[A-Z][A-Z0-9_]{0,49}$/.test(projectKey)) {
      throw new ControlPlaneConfigError("JIRA_PROJECT_MAPPINGS projectKey is invalid");
    }
    if (seenProjects.has(projectKey)) {
      throw new ControlPlaneConfigError("JIRA_PROJECT_MAPPINGS must not contain duplicate projects");
    }
    seenProjects.add(projectKey);
    const repositoryRaw =
      typeof mapping.repository === "string"
        ? mapping.repository.trim()
        : typeof mapping.repository === "object" && mapping.repository !== null
          ? `${mapping.repository.owner}/${mapping.repository.name}`
          : "";
    if (repositoryRaw.includes("*") || repositoryRaw.includes("?")) {
      throw new ControlPlaneConfigError("JIRA_PROJECT_MAPPINGS repositories must be exact, not wildcards");
    }
    const [owner, name, extra] = repositoryRaw.split("/");
    if (owner === undefined || name === undefined || extra !== undefined) {
      throw new ControlPlaneConfigError("JIRA_PROJECT_MAPPINGS repository must be owner/name");
    }
    const allowedRepository = allowedRepositories.find(
      (repo) =>
        repo.owner.toLowerCase() === owner.toLowerCase() &&
        repo.name.toLowerCase() === name.toLowerCase(),
    );
    if (allowedRepository === undefined) {
      throw new ControlPlaneConfigError(
        "JIRA_PROJECT_MAPPINGS repository must match an exact allowlisted repository",
      );
    }
    if (allowedRepository.id === undefined) {
      throw new ControlPlaneConfigError(
        "JIRA_PROJECT_MAPPINGS requires allowlisted repositories with immutable numeric ids",
      );
    }
    const repoKey = `${allowedRepository.owner.toLowerCase()}/${allowedRepository.name.toLowerCase()}`;
    if (seenRepos.has(repoKey)) {
      throw new ControlPlaneConfigError("JIRA_PROJECT_MAPPINGS must not map duplicate repositories");
    }
    seenRepos.add(repoKey);
    const baseRef = typeof mapping.baseRef === "string" ? mapping.baseRef.trim() : "";
    if (
      !/^[A-Za-z0-9._/-]{1,200}$/.test(baseRef) ||
      baseRef.includes("*") ||
      baseRef.includes("?") ||
      baseRef.startsWith("/") ||
      baseRef.endsWith("/") ||
      baseRef.includes("..") ||
      baseRef.includes("//")
    ) {
      throw new ControlPlaneConfigError(
        "JIRA_PROJECT_MAPPINGS baseRef must be an exact target branch, tag, or commit ref",
      );
    }
    const model = typeof mapping.model === "string" ? mapping.model.trim() : "";
    if (!allowedModels.includes(model)) {
      throw new ControlPlaneConfigError(
        "JIRA_PROJECT_MAPPINGS model must be an exact configured ALLOWED_MODELS entry",
      );
    }
    const executionMode = mapping.executionMode;
    if (executionMode !== "inline" && executionMode !== "subagent") {
      throw new ControlPlaneConfigError("JIRA_PROJECT_MAPPINGS executionMode must be inline or subagent");
    }
    const acceptanceCriteriaFieldId = (
      typeof mapping.acceptanceCriteriaFieldId === "string" && mapping.acceptanceCriteriaFieldId.trim().length > 0
        ? mapping.acceptanceCriteriaFieldId.trim()
        : (inputJira.acceptanceCriteriaFieldId ?? "").trim()
    );
    if (!/^(?:customfield_\d{1,10}|[A-Za-z][A-Za-z0-9_]{1,99})$/.test(acceptanceCriteriaFieldId)) {
      throw new ControlPlaneConfigError(
        "JIRA_PROJECT_MAPPINGS acceptanceCriteriaFieldId must be a Jira field id",
      );
    }
    const rawMappingModelFieldId =
      typeof mapping.modelFieldId === "string" && mapping.modelFieldId.trim().length > 0
        ? mapping.modelFieldId.trim()
        : undefined;
    if (
      rawMappingModelFieldId !== undefined &&
      !/^(?:customfield_\d{1,10}|[A-Za-z][A-Za-z0-9_]{1,99})$/.test(rawMappingModelFieldId)
    ) {
      throw new ControlPlaneConfigError(
        "JIRA_PROJECT_MAPPINGS modelFieldId must be a Jira field id",
      );
    }
    const rawMappingEffortFieldId =
      typeof mapping.effortFieldId === "string" && mapping.effortFieldId.trim().length > 0
        ? mapping.effortFieldId.trim()
        : undefined;
    if (
      rawMappingEffortFieldId !== undefined &&
      !/^(?:customfield_\d{1,10}|[A-Za-z][A-Za-z0-9_]{1,99})$/.test(rawMappingEffortFieldId)
    ) {
      throw new ControlPlaneConfigError(
        "JIRA_PROJECT_MAPPINGS effortFieldId must be a Jira field id",
      );
    }
    const mappingSyncTargets =
      mapping.syncTargets !== undefined
        ? normalizeJiraSyncTargetMap("JIRA_PROJECT_MAPPINGS syncTargets", mapping.syncTargets)
        : undefined;
    projectMappings.push({
      projectKey,
      repository: { owner: allowedRepository.owner, name: allowedRepository.name, id: allowedRepository.id },
      baseRef,
      model,
      executionMode,
      acceptanceCriteriaFieldId,
      ...(rawMappingModelFieldId !== undefined ? { modelFieldId: rawMappingModelFieldId } : {}),
      ...(rawMappingEffortFieldId !== undefined ? { effortFieldId: rawMappingEffortFieldId } : {}),
      ...(mappingSyncTargets !== undefined ? { syncTargets: mappingSyncTargets } : {}),
    });
  }

  const jiraDefaults = DEFAULTS.jira;
  const maxWebhookBytes = requireInteger(
    "jira.maxWebhookBytes",
    inputJira.maxWebhookBytes ?? jiraDefaults.maxWebhookBytes,
    1_024,
    1_048_576,
  );
  const requestTimeoutMs = requireInteger(
    "jira.requestTimeoutMs",
    inputJira.requestTimeoutMs ?? jiraDefaults.requestTimeoutMs,
    100,
    60_000,
  );
  const maxResponseBytes = requireInteger(
    "jira.maxResponseBytes",
    inputJira.maxResponseBytes ?? jiraDefaults.maxResponseBytes,
    1_024,
    8 * 1024 * 1024,
  );
  const maxSummaryChars = requireInteger(
    "jira.maxSummaryChars",
    inputJira.maxSummaryChars ?? jiraDefaults.maxSummaryChars,
    1,
    4_000,
  );
  const maxDescriptionChars = requireInteger(
    "jira.maxDescriptionChars",
    inputJira.maxDescriptionChars ?? jiraDefaults.maxDescriptionChars,
    100,
    16_000,
  );
  const maxAcceptanceCriteriaChars = requireInteger(
    "jira.maxAcceptanceCriteriaChars",
    inputJira.maxAcceptanceCriteriaChars ?? jiraDefaults.maxAcceptanceCriteriaChars,
    100,
    8_000,
  );
  const includeComments = inputJira.includeComments === true;
  const includeParentEpic = inputJira.includeParentEpic === true;
  const maxCommentsCount = requireInteger(
    "jira.maxCommentsCount",
    inputJira.maxCommentsCount ?? jiraDefaults.maxCommentsCount,
    1,
    20,
  );
  const maxCommentChars = requireInteger(
    "jira.maxCommentChars",
    inputJira.maxCommentChars ?? jiraDefaults.maxCommentChars,
    50,
    4_000,
  );
  const maxTotalCommentsChars = requireInteger(
    "jira.maxTotalCommentsChars",
    inputJira.maxTotalCommentsChars ?? jiraDefaults.maxTotalCommentsChars,
    100,
    8_000,
  );
  const maxParentSummaryChars = requireInteger(
    "jira.maxParentSummaryChars",
    inputJira.maxParentSummaryChars ?? jiraDefaults.maxParentSummaryChars,
    50,
    1_000,
  );
  const maxQueueDepth = requireInteger(
    "jira.maxQueueDepth",
    inputJira.maxQueueDepth ?? jiraDefaults.maxQueueDepth,
    1,
    10_000,
  );
  const maxQueuedPerProject = requireInteger(
    "jira.maxQueuedPerProject",
    inputJira.maxQueuedPerProject ?? jiraDefaults.maxQueuedPerProject,
    1,
    1_000,
  );
  const maxQueuedPerRepository = requireInteger(
    "jira.maxQueuedPerRepository",
    inputJira.maxQueuedPerRepository ?? jiraDefaults.maxQueuedPerRepository,
    1,
    1_000,
  );
  const maxDispatchesPerHour = requireInteger(
    "jira.maxDispatchesPerHour",
    inputJira.maxDispatchesPerHour ?? jiraDefaults.maxDispatchesPerHour,
    1,
    1_000,
  );
  const schedulerConcurrency = requireInteger(
    "jira.schedulerConcurrency",
    inputJira.schedulerConcurrency ?? jiraDefaults.schedulerConcurrency,
    1,
    10,
  );
  const schedulerLeaseMs = requireInteger(
    "jira.schedulerLeaseMs",
    inputJira.schedulerLeaseMs ?? jiraDefaults.schedulerLeaseMs,
    100,
    600_000,
  );
  const schedulerIntervalMs = requireInteger(
    "jira.schedulerIntervalMs",
    inputJira.schedulerIntervalMs ?? jiraDefaults.schedulerIntervalMs,
    50,
    60_000,
  );
  const retryBaseDelayMs = requireInteger(
    "jira.retryBaseDelayMs",
    inputJira.retryBaseDelayMs ?? jiraDefaults.retryBaseDelayMs,
    50,
    60_000,
  );
  const retryMaxDelayMs = requireInteger(
    "jira.retryMaxDelayMs",
    inputJira.retryMaxDelayMs ?? jiraDefaults.retryMaxDelayMs,
    50,
    3_600_000,
  );
  if (retryMaxDelayMs < retryBaseDelayMs) {
    throw new ControlPlaneConfigError("jira.retryMaxDelayMs must be at least jira.retryBaseDelayMs");
  }
  const maxDispatchAttempts = requireInteger(
    "jira.maxDispatchAttempts",
    inputJira.maxDispatchAttempts ?? jiraDefaults.maxDispatchAttempts,
    1,
    100,
  );
  const maxIntakeAttempts = requireInteger(
    "jira.maxIntakeAttempts",
    inputJira.maxIntakeAttempts ?? jiraDefaults.maxIntakeAttempts,
    1,
    50,
  );
  const reconcileIntervalMs = requireInteger(
    "jira.reconcileIntervalMs",
    inputJira.reconcileIntervalMs ?? jiraDefaults.reconcileIntervalMs,
    50,
    3_600_000,
  );
  const reconcileLimit = requireInteger(
    "jira.reconcileLimit",
    inputJira.reconcileLimit ?? jiraDefaults.reconcileLimit,
    1,
    100,
  );
  const dryRun = inputJira.dryRun === true;
  const requestedSyncMode = inputJira.syncMode ?? "disabled";
  if (
    requestedSyncMode !== "disabled" &&
    requestedSyncMode !== "dry_run" &&
    requestedSyncMode !== "enabled"
  ) {
    throw new ControlPlaneConfigError("jira.syncMode must be disabled, dry_run, or enabled");
  }
  const syncMode: JiraSyncMode = dryRun ? "dry_run" : requestedSyncMode;
  const syncTargets = normalizeJiraSyncTargetMap("jira.syncTargets", inputJira.syncTargets);
  if (syncMode === "enabled") {
    for (const mapping of projectMappings) {
      for (const category of JIRA_SYNC_CATEGORIES) {
        const target = mapping.syncTargets?.[category] ?? syncTargets[category];
        if (target === undefined) {
          throw new ControlPlaneConfigError(
            `jira.syncTargets must configure every Jira sync category when sync is enabled (missing ${category})`,
          );
        }
      }
    }
  }
  const syncConcurrency = requireInteger(
    "jira.syncConcurrency",
    inputJira.syncConcurrency ?? jiraDefaults.syncConcurrency,
    1,
    10,
  );
  const syncLeaseMs = requireInteger(
    "jira.syncLeaseMs",
    inputJira.syncLeaseMs ?? jiraDefaults.syncLeaseMs,
    100,
    600_000,
  );
  const syncIntervalMs = requireInteger(
    "jira.syncIntervalMs",
    inputJira.syncIntervalMs ?? jiraDefaults.syncIntervalMs,
    50,
    60_000,
  );
  const syncMaxAttempts = requireInteger(
    "jira.syncMaxAttempts",
    inputJira.syncMaxAttempts ?? jiraDefaults.syncMaxAttempts,
    1,
    50,
  );
  const syncRetryBaseDelayMs = requireInteger(
    "jira.syncRetryBaseDelayMs",
    inputJira.syncRetryBaseDelayMs ?? jiraDefaults.syncRetryBaseDelayMs,
    50,
    60_000,
  );
  const syncRetryMaxDelayMs = requireInteger(
    "jira.syncRetryMaxDelayMs",
    inputJira.syncRetryMaxDelayMs ?? jiraDefaults.syncRetryMaxDelayMs,
    50,
    3_600_000,
  );
  if (syncRetryMaxDelayMs < syncRetryBaseDelayMs) {
    throw new ControlPlaneConfigError(
      "jira.syncRetryMaxDelayMs must be at least jira.syncRetryBaseDelayMs",
    );
  }

  const modelFieldId =
    typeof inputJira.modelFieldId === "string" && inputJira.modelFieldId.trim().length > 0
      ? inputJira.modelFieldId.trim()
      : undefined;
  if (
    modelFieldId !== undefined &&
    !/^(?:customfield_\d{1,10}|[A-Za-z][A-Za-z0-9_]{1,99})$/.test(modelFieldId)
  ) {
    throw new ControlPlaneConfigError("JIRA_MODEL_FIELD_ID must be a Jira field id");
  }
  const effortFieldId =
    typeof inputJira.effortFieldId === "string" && inputJira.effortFieldId.trim().length > 0
      ? inputJira.effortFieldId.trim()
      : undefined;
  if (
    effortFieldId !== undefined &&
    !/^(?:customfield_\d{1,10}|[A-Za-z][A-Za-z0-9_]{1,99})$/.test(effortFieldId)
  ) {
    throw new ControlPlaneConfigError("JIRA_EFFORT_FIELD_ID must be a Jira field id");
  }

  return {
    site: { key: siteKey, baseUrl: siteUrl },
    webhookSecret,
    serviceAccount: {
      email: serviceAccountEmail,
      apiToken,
      ...(serviceAccountAccountId !== undefined ? { accountId: serviceAccountAccountId } : {}),
    },
    readyStatus: { name: readyStatusName, ...(readyStatusId !== undefined ? { id: readyStatusId } : {}) },
    allowedIssueTypes,
    allowedReadyActorAccountIds,
    projectMappings,
    ...(modelFieldId !== undefined ? { modelFieldId } : {}),
    ...(effortFieldId !== undefined ? { effortFieldId } : {}),
    maxWebhookBytes,
    requestTimeoutMs,
    maxResponseBytes,
    maxSummaryChars,
    maxDescriptionChars,
    maxAcceptanceCriteriaChars,
    includeComments,
    includeParentEpic,
    maxCommentsCount,
    maxCommentChars,
    maxTotalCommentsChars,
    maxParentSummaryChars,
    maxQueueDepth,
    maxQueuedPerProject,
    maxQueuedPerRepository,
    maxDispatchesPerHour,
    schedulerConcurrency,
    schedulerLeaseMs,
    schedulerIntervalMs,
    retryBaseDelayMs,
    retryMaxDelayMs,
    maxDispatchAttempts,
    maxIntakeAttempts,
    reconcileIntervalMs,
    reconcileLimit,
    dryRun,
    syncMode,
    syncTargets,
    syncConcurrency,
    syncLeaseMs,
    syncIntervalMs,
    syncMaxAttempts,
    syncRetryBaseDelayMs,
    syncRetryMaxDelayMs,
  };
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
  let githubWorkflowRepository: (AllowedRepository & { id: number }) | undefined;
  if (input.githubWorkflowRepository !== undefined && input.githubWorkflowRepository !== null) {
    const parsed = parseAllowedRepositoryEntry(input.githubWorkflowRepository, production);
    if (parsed.id === undefined) {
      const fallback = allowedRepositories.find(
        (repo) =>
          repo.owner.toLowerCase() === parsed.owner.toLowerCase() &&
          repo.name.toLowerCase() === parsed.name.toLowerCase() &&
          repo.id !== undefined,
      );
      if (fallback?.id === undefined) {
        throw new ControlPlaneConfigError(
          "GITHUB_WORKFLOW_REPOSITORY must include an immutable numeric id",
        );
      }
      githubWorkflowRepository = { owner: parsed.owner, name: parsed.name, id: fallback.id };
    } else {
      githubWorkflowRepository = { owner: parsed.owner, name: parsed.name, id: parsed.id };
    }
  } else if (!production) {
    const fallback = allowedRepositories.find((repo) => repo.id !== undefined);
    if (fallback?.id !== undefined) {
      githubWorkflowRepository = { owner: fallback.owner, name: fallback.name, id: fallback.id };
    }
  } else {
    throw new ControlPlaneConfigError(
      "GITHUB_WORKFLOW_REPOSITORY=owner/name=numeric_id is required in production",
    );
  }
  const allowedModels = normalizeAllowedModels(input.allowedModels);
  const jira = normalizeJiraConfig(
    input.jira,
    allowedRepositories,
    allowedModels,
    production,
  );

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
  if (input.githubFeedback !== undefined && artifactEncryptionKeys.length === 0) {
    throw new ControlPlaneConfigError("ARTIFACT_ENCRYPTION_KEY is required for PR follow-ups");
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
    ...(githubWorkflowRepository !== undefined ? { githubWorkflowRepository } : {}),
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
    ...(jira !== undefined ? { jira } : {}),
    allowedRepositories,
    allowedWorkflowRefs,
    workflowFile: DEFAULT_WORKFLOW_FILE,
    allowedModels,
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
    workItemRetentionDays: requireInteger(
      "workItemRetentionDays",
      input.workItemRetentionDays ?? DEFAULTS.workItemRetentionDays,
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
    runProjectionCompactionEnabled: input.runProjectionCompactionEnabled ?? !production,
    maxEventsPerRun: requireInteger(
      "maxEventsPerRun",
      input.maxEventsPerRun ?? DEFAULTS.maxEventsPerRun,
      1,
      10_000_000,
    ),
  };
  if (input.githubFeedback !== undefined) {
    config.githubFeedback = normalizeGitHubFeedback(input.githubFeedback, config);
  }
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
  if (env.GITHUB_WORKFLOW_REPOSITORY !== undefined && env.GITHUB_WORKFLOW_REPOSITORY.trim() !== "") {
    input.githubWorkflowRepository = env.GITHUB_WORKFLOW_REPOSITORY.trim();
  }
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
  const repositories = parseListEnv(env.GITHUB_PR_FOLLOWUP_REPOSITORIES);
  const ciRepositories = parseListEnv(env.GITHUB_PR_CI_REPOSITORIES);
  const ciAppId = env.GITHUB_PR_CI_APP_ID;
  if (repositories || ciRepositories || ciAppId || env.GITHUB_PR_WEBHOOK_SECRET || env.GITHUB_PR_MENTION) {
    if (ciAppId && !/^[1-9]\d*$/.test(ciAppId)) {
      throw new ControlPlaneConfigError("GITHUB_PR_CI_APP_ID must be a positive integer");
    }
    input.githubFeedback = {
      repositories: repositories ?? [],
      webhookSecret: env.GITHUB_PR_WEBHOOK_SECRET ?? "",
      ...(env.GITHUB_PR_MENTION !== undefined ? { mention: env.GITHUB_PR_MENTION } : {}),
      ciRepositories: ciRepositories ?? [],
      ...(ciAppId ? { ciAppId: Number(ciAppId) } : {}),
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
  input.workItemRetentionDays = parseIntegerEnv(
    "WORK_ITEM_RETENTION_DAYS",
    env.WORK_ITEM_RETENTION_DAYS,
    DEFAULTS.workItemRetentionDays,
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
  input.runProjectionCompactionEnabled = parseBoolean(
    "RUN_PROJECTION_COMPACTION_ENABLED",
    env.RUN_PROJECTION_COMPACTION_ENABLED,
    !production,
  );
  input.maxEventsPerRun = parseIntegerEnv(
    "MAX_EVENTS_PER_RUN",
    env.MAX_EVENTS_PER_RUN,
    DEFAULTS.maxEventsPerRun,
  );
  if (env.JIRA_ENABLED !== undefined && env.JIRA_ENABLED !== "") {
    const jiraEnabled = parseBoolean("JIRA_ENABLED", env.JIRA_ENABLED, false);
    if (jiraEnabled) {
      const jiraDefaults = DEFAULTS.jira;
      const rawMappings = parseListEnv(env.JIRA_PROJECT_MAPPINGS);
      input.jira = {
        enabled: true,
        ...(env.JIRA_SITE_KEY !== undefined ? { siteKey: env.JIRA_SITE_KEY } : {}),
        ...(env.JIRA_SITE_URL !== undefined ? { siteUrl: env.JIRA_SITE_URL } : {}),
        ...(env.JIRA_WEBHOOK_SECRET !== undefined ? { webhookSecret: env.JIRA_WEBHOOK_SECRET } : {}),
        ...(env.JIRA_SERVICE_ACCOUNT_EMAIL !== undefined
          ? { serviceAccountEmail: env.JIRA_SERVICE_ACCOUNT_EMAIL }
          : {}),
        ...(env.JIRA_API_TOKEN !== undefined ? { apiToken: env.JIRA_API_TOKEN } : {}),
        ...(env.JIRA_SERVICE_ACCOUNT_ACCOUNT_ID !== undefined
          ? { serviceAccountAccountId: env.JIRA_SERVICE_ACCOUNT_ACCOUNT_ID }
          : {}),
        ...(env.JIRA_ACCEPTANCE_CRITERIA_FIELD !== undefined
          ? { acceptanceCriteriaFieldId: env.JIRA_ACCEPTANCE_CRITERIA_FIELD }
          : {}),
        ...(env.JIRA_MODEL_FIELD_ID !== undefined && env.JIRA_MODEL_FIELD_ID !== ""
          ? { modelFieldId: env.JIRA_MODEL_FIELD_ID }
          : {}),
        ...(env.JIRA_EFFORT_FIELD_ID !== undefined && env.JIRA_EFFORT_FIELD_ID !== ""
          ? { effortFieldId: env.JIRA_EFFORT_FIELD_ID }
          : {}),
        ...(env.JIRA_READY_STATUS !== undefined ? { readyStatusName: env.JIRA_READY_STATUS } : {}),
        ...(env.JIRA_READY_STATUS_ID !== undefined
          ? { readyStatusId: env.JIRA_READY_STATUS_ID }
          : {}),
        ...(parseListEnv(env.JIRA_ALLOWED_ISSUE_TYPES) !== undefined
          ? { allowedIssueTypes: parseListEnv(env.JIRA_ALLOWED_ISSUE_TYPES) }
          : {}),
        ...(parseListEnv(env.JIRA_ALLOWED_READY_ACTOR_ACCOUNT_IDS) !== undefined
          ? { allowedReadyActorAccountIds: parseListEnv(env.JIRA_ALLOWED_READY_ACTOR_ACCOUNT_IDS) }
          : {}),
        ...(rawMappings !== undefined ? { projectMappings: rawMappings } : {}),
        ...(env.JIRA_DRY_RUN !== undefined && env.JIRA_DRY_RUN !== ""
          ? { dryRun: parseBoolean("JIRA_DRY_RUN", env.JIRA_DRY_RUN, false) }
          : {}),
        ...(env.JIRA_SYNC_MODE !== undefined && env.JIRA_SYNC_MODE !== ""
          ? { syncMode: env.JIRA_SYNC_MODE as JiraSyncMode }
          : {}),
        ...(parseJiraSyncTargetsEnv(env.JIRA_SYNC_TARGETS) !== undefined
          ? { syncTargets: parseJiraSyncTargetsEnv(env.JIRA_SYNC_TARGETS) }
          : {}),
        maxWebhookBytes: parseIntegerEnv(
          "JIRA_MAX_WEBHOOK_BYTES",
          env.JIRA_MAX_WEBHOOK_BYTES,
          jiraDefaults.maxWebhookBytes,
        ),
        requestTimeoutMs: parseIntegerEnv(
          "JIRA_REQUEST_TIMEOUT_MS",
          env.JIRA_REQUEST_TIMEOUT_MS,
          jiraDefaults.requestTimeoutMs,
        ),
        maxResponseBytes: parseIntegerEnv(
          "JIRA_MAX_RESPONSE_BYTES",
          env.JIRA_MAX_RESPONSE_BYTES,
          jiraDefaults.maxResponseBytes,
        ),
        maxSummaryChars: parseIntegerEnv(
          "JIRA_MAX_SUMMARY_CHARS",
          env.JIRA_MAX_SUMMARY_CHARS,
          jiraDefaults.maxSummaryChars,
        ),
        maxDescriptionChars: parseIntegerEnv(
          "JIRA_MAX_DESCRIPTION_CHARS",
          env.JIRA_MAX_DESCRIPTION_CHARS,
          jiraDefaults.maxDescriptionChars,
        ),
        maxAcceptanceCriteriaChars: parseIntegerEnv(
          "JIRA_MAX_ACCEPTANCE_CRITERIA_CHARS",
          env.JIRA_MAX_ACCEPTANCE_CRITERIA_CHARS,
          jiraDefaults.maxAcceptanceCriteriaChars,
        ),
        ...(env.JIRA_INCLUDE_COMMENTS !== undefined && env.JIRA_INCLUDE_COMMENTS !== ""
          ? { includeComments: parseBoolean("JIRA_INCLUDE_COMMENTS", env.JIRA_INCLUDE_COMMENTS, false) }
          : {}),
        ...(env.JIRA_INCLUDE_PARENT_EPIC !== undefined && env.JIRA_INCLUDE_PARENT_EPIC !== ""
          ? { includeParentEpic: parseBoolean("JIRA_INCLUDE_PARENT_EPIC", env.JIRA_INCLUDE_PARENT_EPIC, false) }
          : {}),
        maxCommentsCount: parseIntegerEnv(
          "JIRA_MAX_COMMENTS_COUNT",
          env.JIRA_MAX_COMMENTS_COUNT,
          jiraDefaults.maxCommentsCount,
        ),
        maxCommentChars: parseIntegerEnv(
          "JIRA_MAX_COMMENT_CHARS",
          env.JIRA_MAX_COMMENT_CHARS,
          jiraDefaults.maxCommentChars,
        ),
        maxTotalCommentsChars: parseIntegerEnv(
          "JIRA_MAX_TOTAL_COMMENTS_CHARS",
          env.JIRA_MAX_TOTAL_COMMENTS_CHARS,
          jiraDefaults.maxTotalCommentsChars,
        ),
        maxParentSummaryChars: parseIntegerEnv(
          "JIRA_MAX_PARENT_SUMMARY_CHARS",
          env.JIRA_MAX_PARENT_SUMMARY_CHARS,
          jiraDefaults.maxParentSummaryChars,
        ),
        maxQueueDepth: parseIntegerEnv(
          "JIRA_MAX_QUEUE_DEPTH",
          env.JIRA_MAX_QUEUE_DEPTH,
          jiraDefaults.maxQueueDepth,
        ),
        maxQueuedPerProject: parseIntegerEnv(
          "JIRA_MAX_QUEUED_PER_PROJECT",
          env.JIRA_MAX_QUEUED_PER_PROJECT,
          jiraDefaults.maxQueuedPerProject,
        ),
        maxQueuedPerRepository: parseIntegerEnv(
          "JIRA_MAX_QUEUED_PER_REPOSITORY",
          env.JIRA_MAX_QUEUED_PER_REPOSITORY,
          jiraDefaults.maxQueuedPerRepository,
        ),
        maxDispatchesPerHour: parseIntegerEnv(
          "JIRA_MAX_DISPATCHES_PER_HOUR",
          env.JIRA_MAX_DISPATCHES_PER_HOUR,
          jiraDefaults.maxDispatchesPerHour,
        ),
        schedulerConcurrency: parseIntegerEnv(
          "JIRA_SCHEDULER_CONCURRENCY",
          env.JIRA_SCHEDULER_CONCURRENCY,
          jiraDefaults.schedulerConcurrency,
        ),
        schedulerLeaseMs: parseIntegerEnv(
          "JIRA_SCHEDULER_LEASE_MS",
          env.JIRA_SCHEDULER_LEASE_MS,
          jiraDefaults.schedulerLeaseMs,
        ),
        schedulerIntervalMs: parseIntegerEnv(
          "JIRA_SCHEDULER_INTERVAL_MS",
          env.JIRA_SCHEDULER_INTERVAL_MS,
          jiraDefaults.schedulerIntervalMs,
        ),
        retryBaseDelayMs: parseIntegerEnv(
          "JIRA_RETRY_BASE_DELAY_MS",
          env.JIRA_RETRY_BASE_DELAY_MS,
          jiraDefaults.retryBaseDelayMs,
        ),
        retryMaxDelayMs: parseIntegerEnv(
          "JIRA_RETRY_MAX_DELAY_MS",
          env.JIRA_RETRY_MAX_DELAY_MS,
          jiraDefaults.retryMaxDelayMs,
        ),
        maxDispatchAttempts: parseIntegerEnv(
          "JIRA_MAX_DISPATCH_ATTEMPTS",
          env.JIRA_MAX_DISPATCH_ATTEMPTS,
          jiraDefaults.maxDispatchAttempts,
        ),
        maxIntakeAttempts: parseIntegerEnv(
          "JIRA_MAX_INTAKE_ATTEMPTS",
          env.JIRA_MAX_INTAKE_ATTEMPTS,
          jiraDefaults.maxIntakeAttempts,
        ),
        reconcileIntervalMs: parseIntegerEnv(
          "JIRA_RECONCILE_INTERVAL_MS",
          env.JIRA_RECONCILE_INTERVAL_MS,
          jiraDefaults.reconcileIntervalMs,
        ),
        reconcileLimit: parseIntegerEnv(
          "JIRA_RECONCILE_LIMIT",
          env.JIRA_RECONCILE_LIMIT,
          jiraDefaults.reconcileLimit,
        ),
        syncConcurrency: parseIntegerEnv(
          "JIRA_SYNC_CONCURRENCY",
          env.JIRA_SYNC_CONCURRENCY,
          jiraDefaults.syncConcurrency,
        ),
        syncLeaseMs: parseIntegerEnv(
          "JIRA_SYNC_LEASE_MS",
          env.JIRA_SYNC_LEASE_MS,
          jiraDefaults.syncLeaseMs,
        ),
        syncIntervalMs: parseIntegerEnv(
          "JIRA_SYNC_INTERVAL_MS",
          env.JIRA_SYNC_INTERVAL_MS,
          jiraDefaults.syncIntervalMs,
        ),
        syncMaxAttempts: parseIntegerEnv(
          "JIRA_SYNC_MAX_ATTEMPTS",
          env.JIRA_SYNC_MAX_ATTEMPTS,
          jiraDefaults.syncMaxAttempts,
        ),
        syncRetryBaseDelayMs: parseIntegerEnv(
          "JIRA_SYNC_RETRY_BASE_DELAY_MS",
          env.JIRA_SYNC_RETRY_BASE_DELAY_MS,
          jiraDefaults.syncRetryBaseDelayMs,
        ),
        syncRetryMaxDelayMs: parseIntegerEnv(
          "JIRA_SYNC_RETRY_MAX_DELAY_MS",
          env.JIRA_SYNC_RETRY_MAX_DELAY_MS,
          jiraDefaults.syncRetryMaxDelayMs,
        ),
      };
    }
  }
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
    `workflowRepository=${config.githubWorkflowRepository ? `${config.githubWorkflowRepository.owner}/${config.githubWorkflowRepository.name}` : "unconfigured"}`,
    `allowedRepositories=${config.allowedRepositories.length}`,
    `publishingEnabled=${config.publishingEnabled}`,
    `jiraEnabled=${config.jira !== undefined}`,
    `jiraDryRun=${config.jira?.dryRun === true}`,
    `jiraSyncMode=${config.jira?.syncMode ?? "disabled"}`,
    `heartbeatIntervalMs=${config.heartbeatIntervalMs}`,
    `runnerOfflineTimeoutMs=${config.runnerOfflineTimeoutMs}`,
    `runRetentionDays=${config.runRetentionDays}`,
    `auditRetentionDays=${config.auditRetentionDays}`,
  ].join(" ");
}
