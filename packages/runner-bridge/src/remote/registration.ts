import { resolve } from "node:path";
import {
  EXECUTION_MODES,
  RELAY_LIMITS,
  START_MODES,
  SUPERVISION_POLICIES,
  THINKING_LEVELS,
  isThinkingLevel,
  type ExecutionMode,
  type RunnerRegistration,
  type StartMode,
  type DispatchSupervisionPolicy,
  type ThinkingLevel,
} from "@agent-actions-console/protocol";

export class RemoteConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteConfigError";
  }
}

export type RemoteRegistrationFields = Omit<RunnerRegistration, "runId" | "lastAckedSequence">;

export interface RemoteConfigInput {
  controlPlaneUrl?: string;
  controlPlaneRunId?: string;
  repositoryOwner?: string;
  repositoryName?: string;
  repositoryId?: number;
  githubRunId?: number;
  githubRunAttempt?: number;
  ref?: string;
  sha?: string;
  workflowRef?: string;
  workflowSha?: string;
  target?: string;
  objective?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  executionMode?: ExecutionMode;
  startMode?: StartMode;
  supervisionPolicy?: DispatchSupervisionPolicy;
  inactivityTimeoutMs?: number;
  awaitingHumanTimeoutMs?: number;
  deadlineMs?: number;
  artifactDir?: string;
  finalAckTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  outboxMaxEvents?: number;
  outboxMaxBytes?: number;
  settleTimeoutMs?: number;
  publicationWaitTimeoutMs?: number;
  finishPublishEnabled?: boolean;
  oidcToken?: string;
  oidcAudience?: string;
  oidcRequestUrl?: string;
  oidcRequestToken?: string;
}

export interface RemoteRunnerConfig {
  controlPlaneUrl: string;
  runnerSocketUrl: string;
  runnerToken?: string;
  oidcToken?: string;
  oidcAudience?: string;
  oidcRequestUrl?: string;
  oidcRequestToken?: string;
  registration: RemoteRegistrationFields;
  heartbeatIntervalMs: number;
  reconnectBaseDelayMs: number;
  reconnectMaxDelayMs: number;
  outboxMaxEvents: number;
  outboxMaxBytes: number;
  inactivityTimeoutMs: number;
  awaitingHumanTimeoutMs: number;
  deadlineMs: number;
  artifactDir: string;
  finalAckTimeoutMs: number;
  settleTimeoutMs: number;
  publicationWaitTimeoutMs: number;
  finishPublishEnabled: boolean;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DEFAULTS = {
  heartbeatIntervalMs: 15_000,
  reconnectBaseDelayMs: 500,
  reconnectMaxDelayMs: 15_000,
  outboxMaxEvents: 10_000,
  outboxMaxBytes: 32 * 1024 * 1024,
  inactivityTimeoutMs: 30 * 60 * 1_000,
  awaitingHumanTimeoutMs: 30 * 60 * 1_000,
  deadlineMs: 325 * 60 * 1_000,
  finalAckTimeoutMs: 15_000,
  settleTimeoutMs: 15_000,
  publicationWaitTimeoutMs: 30_000,
  finishPublishEnabled: false,
} as const;

function requireString(name: string, value: string | undefined): string {
  if (value === undefined || value.length === 0) {
    throw new RemoteConfigError(`${name} is required`);
  }
  return value;
}

function requireInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RemoteConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseNonNegativeIntEnv(name: string, value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  if (!/^\d+$/.test(value)) {
    throw new RemoteConfigError(`${name} must be a non-negative integer`);
  }
  return Number(value);
}

function parsePositiveIntEnv(name: string, value: string | undefined): number | undefined {
  const parsed = parseNonNegativeIntEnv(name, value);
  if (parsed === undefined) return undefined;
  if (parsed < 1) throw new RemoteConfigError(`${name} must be a positive integer`);
  return parsed;
}

function parseBooleanEnv(name: string, value: string | undefined): boolean | undefined {
  if (value === undefined || value === "") return undefined;
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new RemoteConfigError(`${name} must be true or false`);
}

export function normalizeControlPlaneUrl(
  raw: string,
): { controlPlaneUrl: string; runnerSocketUrl: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new RemoteConfigError("CONTROL_PLANE_URL must be a valid URL");
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) {
    throw new RemoteConfigError("CONTROL_PLANE_URL must use http(s) or ws(s)");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new RemoteConfigError("CONTROL_PLANE_URL must not contain credentials");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new RemoteConfigError("CONTROL_PLANE_URL must not contain query parameters or fragments");
  }
  for (const forbidden of ["token", "access_token", "authorization", "runner_token"]) {
    if (parsed.searchParams.has(forbidden)) {
      throw new RemoteConfigError("Tokens must not be placed in URLs");
    }
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  const secure = parsed.protocol === "https:" || parsed.protocol === "wss:";
  if (!secure && !LOOPBACK_HOSTS.has(hostname)) {
    throw new RemoteConfigError(
      "TLS is required: non-loopback CONTROL_PLANE_URL must use https:// or wss://",
    );
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  if (path.includes("..")) {
    throw new RemoteConfigError("CONTROL_PLANE_URL must not contain path traversal");
  }
  const wsProtocol = secure ? "wss:" : "ws:";
  const socketUrl = new URL(parsed.toString());
  socketUrl.protocol = wsProtocol;
  socketUrl.pathname = `${path}/runner`.replace(/\/{2,}/g, "/");
  socketUrl.search = "";
  socketUrl.hash = "";
  const baseProtocol = secure ? "https:" : "http:";
  const baseUrl = new URL(parsed.toString());
  baseUrl.protocol = baseProtocol;
  baseUrl.pathname = path === "" ? "/" : path;
  return {
    controlPlaneUrl: baseUrl.toString().replace(/\/$/, ""),
    runnerSocketUrl: socketUrl.toString(),
  };
}

export function createRemoteConfig(
  input: RemoteConfigInput = {},
  env: NodeJS.ProcessEnv = process.env,
  baseDir: string = process.cwd(),
): RemoteRunnerConfig {
  const rawUrl = requireString(
    "CONTROL_PLANE_URL",
    input.controlPlaneUrl ?? (env.CONTROL_PLANE_URL || undefined),
  );
  const { controlPlaneUrl, runnerSocketUrl } = normalizeControlPlaneUrl(rawUrl);

  const rawRunnerToken = env.CONTROL_PLANE_RUNNER_TOKEN;
  let runnerToken: string | undefined;
  if (rawRunnerToken !== undefined && rawRunnerToken.length > 0) {
    if (rawRunnerToken.length < 16 || rawRunnerToken.length > 512 || /[\s\0]/.test(rawRunnerToken)) {
      throw new RemoteConfigError(
        "CONTROL_PLANE_RUNNER_TOKEN must be 16-512 characters without whitespace or control characters",
      );
    }
    runnerToken = rawRunnerToken;
  }

  const oidcToken =
    input.oidcToken ??
    (env.RUNNER_OIDC_TOKEN !== undefined && env.RUNNER_OIDC_TOKEN !== ""
      ? env.RUNNER_OIDC_TOKEN
      : undefined);
  if (oidcToken !== undefined && (oidcToken.length < 32 || oidcToken.length > 8_192 || /[\s\0]/.test(oidcToken))) {
    throw new RemoteConfigError("RUNNER_OIDC_TOKEN is invalid");
  }
  const oidcAudience =
    input.oidcAudience ??
    (env.CONTROL_PLANE_OIDC_AUDIENCE !== undefined && env.CONTROL_PLANE_OIDC_AUDIENCE !== ""
      ? env.CONTROL_PLANE_OIDC_AUDIENCE
      : undefined);
  if (
    oidcAudience !== undefined &&
    (oidcAudience.length > 256 || /[\s\0]/.test(oidcAudience))
  ) {
    throw new RemoteConfigError("CONTROL_PLANE_OIDC_AUDIENCE contains unsupported characters");
  }
  const oidcRequestUrl =
    input.oidcRequestUrl ??
    (env.ACTIONS_ID_TOKEN_REQUEST_URL !== undefined && env.ACTIONS_ID_TOKEN_REQUEST_URL !== ""
      ? env.ACTIONS_ID_TOKEN_REQUEST_URL
      : undefined);
  const oidcRequestToken =
    input.oidcRequestToken ??
    (env.ACTIONS_ID_TOKEN_REQUEST_TOKEN !== undefined && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN !== ""
      ? env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
      : undefined);
  if ((oidcRequestUrl === undefined) !== (oidcRequestToken === undefined)) {
    throw new RemoteConfigError(
      "ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN must be provided together",
    );
  }
  if (oidcRequestUrl !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(oidcRequestUrl);
    } catch {
      throw new RemoteConfigError("ACTIONS_ID_TOKEN_REQUEST_URL must be a valid URL");
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    const secure = parsed.protocol === "https:";
    if (!secure && !(parsed.protocol === "http:" && LOOPBACK_HOSTS.has(hostname))) {
      throw new RemoteConfigError("ACTIONS_ID_TOKEN_REQUEST_URL must use https://");
    }
    if (parsed.username !== "" || parsed.password !== "") {
      throw new RemoteConfigError("ACTIONS_ID_TOKEN_REQUEST_URL must not contain credentials");
    }
    if (oidcAudience === undefined || oidcAudience.length === 0) {
      throw new RemoteConfigError(
        "CONTROL_PLANE_OIDC_AUDIENCE is required when requesting a GitHub OIDC token",
      );
    }
  }
  if (runnerToken === undefined && oidcToken === undefined && oidcRequestUrl === undefined) {
    throw new RemoteConfigError(
      "CONTROL_PLANE_RUNNER_TOKEN or GitHub OIDC authentication (RUNNER_OIDC_TOKEN or ACTIONS_ID_TOKEN_REQUEST_URL/ACTIONS_ID_TOKEN_REQUEST_TOKEN with CONTROL_PLANE_OIDC_AUDIENCE) is required",
    );
  }

  const githubRepo = env.GITHUB_REPOSITORY;
  const [githubOwner, githubName] =
    typeof githubRepo === "string" && githubRepo.includes("/")
      ? githubRepo.split("/")
      : [undefined, undefined];

  const repositoryOwner = requireString(
    "repository owner",
    input.repositoryOwner ?? (env.RUN_REPOSITORY_OWNER || githubOwner || undefined),
  );
  const repositoryName = requireString(
    "repository name",
    input.repositoryName ?? (env.RUN_REPOSITORY_NAME || githubName || undefined),
  );
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(repositoryOwner)) {
    throw new RemoteConfigError("repository owner contains unsupported characters");
  }
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(repositoryName)) {
    throw new RemoteConfigError("repository name contains unsupported characters");
  }

  const repositoryId =
    input.repositoryId ?? parsePositiveIntEnv("RUN_REPOSITORY_ID", env.RUN_REPOSITORY_ID);
  if (repositoryId === undefined) throw new RemoteConfigError("RUN_REPOSITORY_ID is required");
  requireInteger("repository id", repositoryId, 1, Number.MAX_SAFE_INTEGER);

  const githubRunId =
    input.githubRunId ?? parsePositiveIntEnv("RUN_GITHUB_RUN_ID", env.RUN_GITHUB_RUN_ID);
  if (githubRunId === undefined) throw new RemoteConfigError("RUN_GITHUB_RUN_ID is required");
  requireInteger("GitHub run id", githubRunId, 1, Number.MAX_SAFE_INTEGER);

  const githubRunAttempt =
    input.githubRunAttempt ??
    parsePositiveIntEnv("RUN_GITHUB_RUN_ATTEMPT", env.RUN_GITHUB_RUN_ATTEMPT);
  if (githubRunAttempt === undefined) {
    throw new RemoteConfigError("RUN_GITHUB_RUN_ATTEMPT is required");
  }
  requireInteger("GitHub run attempt", githubRunAttempt, 1, 10_000);

  const ref = requireString("ref", input.ref ?? (env.RUN_REF || undefined));
  if (ref.length > RELAY_LIMITS.maxRefChars || !/^[A-Za-z0-9._/-]+$/.test(ref)) {
    throw new RemoteConfigError("RUN_REF contains unsupported characters or is too long");
  }
  const sha = requireString("sha", input.sha ?? (env.RUN_SHA || undefined));
  if (!/^[0-9a-f]{7,64}$/.test(sha)) {
    throw new RemoteConfigError("RUN_SHA must be a lowercase hex commit SHA");
  }

  const objective =
    input.objective ?? (env.RUN_OBJECTIVE !== undefined && env.RUN_OBJECTIVE !== "" ? env.RUN_OBJECTIVE : undefined);
  if (objective !== undefined && objective.length > RELAY_LIMITS.maxObjectiveChars) {
    throw new RemoteConfigError(
      `RUN_OBJECTIVE must be at most ${RELAY_LIMITS.maxObjectiveChars} characters`,
    );
  }
  const target = input.target ?? (env.RUN_TARGET || undefined);
  if (target !== undefined && (target.length > 512 || /[\0\r\n]/.test(target))) {
    throw new RemoteConfigError("RUN_TARGET must be a single-line value under 512 characters");
  }
  const model = input.model ?? (env.RUN_MODEL || undefined);
  if (model !== undefined && !/^[A-Za-z0-9._:/@+-]{1,128}$/.test(model)) {
    throw new RemoteConfigError("RUN_MODEL contains unsupported characters");
  }
  const rawThinkingLevel =
    input.thinkingLevel ??
    (env.RUN_THINKING_LEVEL !== undefined &&
    env.RUN_THINKING_LEVEL !== "" &&
    env.RUN_THINKING_LEVEL !== "default"
      ? env.RUN_THINKING_LEVEL
      : undefined);
  let thinkingLevel: ThinkingLevel | undefined;
  if (rawThinkingLevel !== undefined && rawThinkingLevel !== "" && rawThinkingLevel !== "default") {
    if (!isThinkingLevel(rawThinkingLevel)) {
      throw new RemoteConfigError(
        `RUN_THINKING_LEVEL must be one of: ${THINKING_LEVELS.join(", ")}`,
      );
    }
    thinkingLevel = rawThinkingLevel;
  }
  const rawExecutionMode =
    input.executionMode ??
    (env.RUN_EXECUTION_MODE !== undefined && env.RUN_EXECUTION_MODE !== ""
      ? env.RUN_EXECUTION_MODE
      : undefined);
  if (
    rawExecutionMode !== undefined &&
    !(EXECUTION_MODES as readonly string[]).includes(rawExecutionMode)
  ) {
    throw new RemoteConfigError(
      `RUN_EXECUTION_MODE must be one of: ${EXECUTION_MODES.join(", ")}`,
    );
  }
  const executionMode = rawExecutionMode as ExecutionMode | undefined;

  const rawStartMode =
    input.startMode ??
    (env.RUN_START_MODE !== undefined && env.RUN_START_MODE !== ""
      ? env.RUN_START_MODE
      : undefined);
  if (
    rawStartMode !== undefined &&
    !(START_MODES as readonly string[]).includes(rawStartMode)
  ) {
    throw new RemoteConfigError(`RUN_START_MODE must be one of: ${START_MODES.join(", ")}`);
  }
  const startMode = rawStartMode as StartMode | undefined;

  const rawSupervisionPolicy =
    input.supervisionPolicy ??
    (env.RUN_SUPERVISION_POLICY !== undefined && env.RUN_SUPERVISION_POLICY !== ""
      ? env.RUN_SUPERVISION_POLICY
      : undefined);
  if (
    rawSupervisionPolicy !== undefined &&
    !(SUPERVISION_POLICIES as readonly string[]).includes(rawSupervisionPolicy)
  ) {
    throw new RemoteConfigError(
      `RUN_SUPERVISION_POLICY must be one of: ${SUPERVISION_POLICIES.join(", ")}`,
    );
  }
  const supervisionPolicy = rawSupervisionPolicy as DispatchSupervisionPolicy | undefined;

  const controlPlaneRunId = input.controlPlaneRunId ??
    (env.RUN_CONTROL_PLANE_RUN_ID !== undefined && env.RUN_CONTROL_PLANE_RUN_ID !== ""
      ? env.RUN_CONTROL_PLANE_RUN_ID
      : undefined);
  if (controlPlaneRunId !== undefined) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(controlPlaneRunId)) {
      throw new RemoteConfigError("controlPlaneRunId must be a UUID");
    }
  }
  const workflowRef = input.workflowRef ??
    (env.RUN_WORKFLOW_REF !== undefined && env.RUN_WORKFLOW_REF !== ""
      ? env.RUN_WORKFLOW_REF
      : undefined);
  if (workflowRef !== undefined) {
    if (workflowRef.length > RELAY_LIMITS.maxRefChars || !/^[A-Za-z0-9._/-]+$/.test(workflowRef)) {
      throw new RemoteConfigError("RUN_WORKFLOW_REF contains unsupported characters or is too long");
    }
  }
  const workflowSha = input.workflowSha ??
    (env.RUN_WORKFLOW_SHA !== undefined && env.RUN_WORKFLOW_SHA !== ""
      ? env.RUN_WORKFLOW_SHA
      : undefined);
  if (workflowSha !== undefined) {
    if (!/^[0-9a-f]{7,64}$/.test(workflowSha)) {
      throw new RemoteConfigError("RUN_WORKFLOW_SHA must be a lowercase hex commit SHA");
    }
  }

  const registration: RemoteRegistrationFields = {
    repository: { owner: repositoryOwner, name: repositoryName, id: repositoryId },
    githubRunId,
    githubRunAttempt,
    ref,
    sha,
    ...(controlPlaneRunId !== undefined ? { controlPlaneRunId } : {}),
    ...(workflowRef !== undefined ? { workflowRef } : {}),
    ...(workflowSha !== undefined ? { workflowSha } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(objective !== undefined ? { objective } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    ...(executionMode !== undefined ? { executionMode } : {}),
    ...(startMode !== undefined ? { startMode } : {}),
    ...(supervisionPolicy !== undefined ? { supervisionPolicy } : {}),
  };

  const heartbeatIntervalMs = requireInteger(
    "heartbeatIntervalMs",
    input.heartbeatIntervalMs ??
      parseNonNegativeIntEnv("RUNNER_HEARTBEAT_INTERVAL_MS", env.RUNNER_HEARTBEAT_INTERVAL_MS) ??
      DEFAULTS.heartbeatIntervalMs,
    20,
    600_000,
  );
  const reconnectBaseDelayMs = requireInteger(
    "reconnectBaseDelayMs",
    input.reconnectBaseDelayMs ?? DEFAULTS.reconnectBaseDelayMs,
    10,
    60_000,
  );
  const reconnectMaxDelayMs = requireInteger(
    "reconnectMaxDelayMs",
    input.reconnectMaxDelayMs ?? DEFAULTS.reconnectMaxDelayMs,
    reconnectBaseDelayMs,
    300_000,
  );
  const outboxMaxEvents = requireInteger(
    "outboxMaxEvents",
    input.outboxMaxEvents ?? DEFAULTS.outboxMaxEvents,
    1,
    1_000_000,
  );
  const outboxMaxBytes = requireInteger(
    "outboxMaxBytes",
    input.outboxMaxBytes ?? DEFAULTS.outboxMaxBytes,
    1_024,
    512 * 1024 * 1024,
  );
  const inactivityTimeoutMs = requireInteger(
    "inactivityTimeoutMs",
    input.inactivityTimeoutMs ??
      parseNonNegativeIntEnv("RUN_INACTIVITY_TIMEOUT_MS", env.RUN_INACTIVITY_TIMEOUT_MS) ??
      DEFAULTS.inactivityTimeoutMs,
    0,
    6 * 60 * 60 * 1_000,
  );
  const awaitingHumanTimeoutMs = requireInteger(
    "awaitingHumanTimeoutMs",
    input.awaitingHumanTimeoutMs ??
      parseNonNegativeIntEnv("RUN_AWAITING_HUMAN_TIMEOUT_MS", env.RUN_AWAITING_HUMAN_TIMEOUT_MS) ??
      DEFAULTS.awaitingHumanTimeoutMs,
    0,
    6 * 60 * 60 * 1_000,
  );
  const deadlineMs = requireInteger(
    "deadlineMs",
    input.deadlineMs ??
      parseNonNegativeIntEnv("RUN_DEADLINE_MS", env.RUN_DEADLINE_MS) ??
      DEFAULTS.deadlineMs,
    0,
    6 * 60 * 60 * 1_000,
  );
  const finalAckTimeoutMs = requireInteger(
    "finalAckTimeoutMs",
    input.finalAckTimeoutMs ??
      parseNonNegativeIntEnv("RUN_FINAL_ACK_TIMEOUT_MS", env.RUN_FINAL_ACK_TIMEOUT_MS) ??
      DEFAULTS.finalAckTimeoutMs,
    100,
    120_000,
  );
  const settleTimeoutMs = requireInteger(
    "settleTimeoutMs",
    input.settleTimeoutMs ?? DEFAULTS.settleTimeoutMs,
    100,
    300_000,
  );
  const publicationWaitTimeoutMs = requireInteger(
    "publicationWaitTimeoutMs",
    input.publicationWaitTimeoutMs ??
      parseNonNegativeIntEnv(
        "RUN_PUBLICATION_WAIT_TIMEOUT_MS",
        env.RUN_PUBLICATION_WAIT_TIMEOUT_MS,
      ) ??
      DEFAULTS.publicationWaitTimeoutMs,
    100,
    600_000,
  );
  const artifactDirInput = input.artifactDir ?? (env.RUN_ARTIFACT_DIR || undefined);
  const artifactDir =
    artifactDirInput !== undefined && artifactDirInput.length > 0
      ? resolve(baseDir, artifactDirInput)
      : resolve(baseDir, ".agent-actions-console", "artifacts");

  const finishPublishEnabled =
    input.finishPublishEnabled ??
    parseBooleanEnv("RUN_FINISH_PUBLISH_ENABLED", env.RUN_FINISH_PUBLISH_ENABLED) ??
    DEFAULTS.finishPublishEnabled;

  return {
    controlPlaneUrl,
    runnerSocketUrl,
    ...(runnerToken !== undefined ? { runnerToken } : {}),
    ...(oidcToken !== undefined ? { oidcToken } : {}),
    ...(oidcAudience !== undefined ? { oidcAudience } : {}),
    ...(oidcRequestUrl !== undefined ? { oidcRequestUrl } : {}),
    ...(oidcRequestToken !== undefined ? { oidcRequestToken } : {}),
    registration,
    heartbeatIntervalMs,
    reconnectBaseDelayMs,
    reconnectMaxDelayMs,
    outboxMaxEvents,
    outboxMaxBytes,
    inactivityTimeoutMs,
    awaitingHumanTimeoutMs,
    deadlineMs,
    artifactDir,
    finalAckTimeoutMs,
    settleTimeoutMs,
    publicationWaitTimeoutMs,
    finishPublishEnabled,
  };
}

const REMOTE_FLAGS = new Map<string, keyof RemoteConfigInput>([
  ["--control-plane-url", "controlPlaneUrl"],
  ["--control-plane-run-id", "controlPlaneRunId"],
  ["--workflow-ref", "workflowRef"],
  ["--workflow-sha", "workflowSha"],
  ["--repository-owner", "repositoryOwner"],
  ["--repository-name", "repositoryName"],
  ["--repository-id", "repositoryId"],
  ["--github-run-id", "githubRunId"],
  ["--github-run-attempt", "githubRunAttempt"],
  ["--run-ref", "ref"],
  ["--run-sha", "sha"],
  ["--target", "target"],
  ["--objective", "objective"],
  ["--model", "model"],
  ["--thinking", "thinkingLevel"],
  ["--execution-mode", "executionMode"],
  ["--start-mode", "startMode"],
  ["--supervision-policy", "supervisionPolicy"],
  ["--inactivity-timeout-ms", "inactivityTimeoutMs"],
  ["--awaiting-human-timeout-ms", "awaitingHumanTimeoutMs"],
  ["--deadline-ms", "deadlineMs"],
  ["--artifact-dir", "artifactDir"],
  ["--final-ack-timeout-ms", "finalAckTimeoutMs"],
  ["--heartbeat-interval-ms", "heartbeatIntervalMs"],
  ["--reconnect-base-delay-ms", "reconnectBaseDelayMs"],
  ["--reconnect-max-delay-ms", "reconnectMaxDelayMs"],
  ["--outbox-max-events", "outboxMaxEvents"],
  ["--outbox-max-bytes", "outboxMaxBytes"],
  ["--settle-timeout-ms", "settleTimeoutMs"],
  ["--publication-wait-timeout-ms", "publicationWaitTimeoutMs"],
]);

const NUMERIC_REMOTE_FLAGS = new Set<keyof RemoteConfigInput>([
  "repositoryId",
  "githubRunId",
  "githubRunAttempt",
  "inactivityTimeoutMs",
  "awaitingHumanTimeoutMs",
  "deadlineMs",
  "finalAckTimeoutMs",
  "heartbeatIntervalMs",
  "reconnectBaseDelayMs",
  "reconnectMaxDelayMs",
  "outboxMaxEvents",
  "outboxMaxBytes",
  "settleTimeoutMs",
  "publicationWaitTimeoutMs",
]);

/** Removes `--remote` and remote-only flags, returning remaining bridge flags and parsed input. */
export function splitRemoteArgv(argv: string[]): {
  remaining: string[];
  input: RemoteConfigInput;
} {
  const remaining: string[] = [];
  const input: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--remote") continue;
    if (arg === "--allow-finish-publish") {
      input.finishPublishEnabled = true;
      continue;
    }
    let flag = arg;
    let inlineValue: string | undefined;
    const equals = arg.indexOf("=");
    if (arg.startsWith("--") && equals !== -1) {
      flag = arg.slice(0, equals);
      inlineValue = arg.slice(equals + 1);
    }
    const key = REMOTE_FLAGS.get(flag);
    if (key === undefined) {
      remaining.push(arg);
      continue;
    }
    let value = inlineValue;
    if (value === undefined) {
      i += 1;
      value = argv[i];
    }
    if (value === undefined) {
      throw new RemoteConfigError(`Option ${flag} requires a value`);
    }
    if (NUMERIC_REMOTE_FLAGS.has(key)) {
      if (!/^\d+$/.test(value)) {
        throw new RemoteConfigError(`${flag} must be a non-negative integer`);
      }
      input[key] = Number(value);
    } else {
      input[key] = value;
    }
  }
  return { remaining, input: input as RemoteConfigInput };
}
