import { resolve } from "node:path";
import {
  EXECUTION_MODES,
  RELAY_LIMITS,
  type ExecutionMode,
  type RunnerRegistration,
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
  repositoryOwner?: string;
  repositoryName?: string;
  repositoryId?: number;
  githubRunId?: number;
  githubRunAttempt?: number;
  ref?: string;
  sha?: string;
  target?: string;
  objective?: string;
  model?: string;
  executionMode?: ExecutionMode;
  inactivityTimeoutMs?: number;
  artifactDir?: string;
  finalAckTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  outboxMaxEvents?: number;
  outboxMaxBytes?: number;
  settleTimeoutMs?: number;
  finishPublishEnabled?: boolean;
}

export interface RemoteRunnerConfig {
  controlPlaneUrl: string;
  runnerSocketUrl: string;
  runnerToken: string;
  registration: RemoteRegistrationFields;
  heartbeatIntervalMs: number;
  reconnectBaseDelayMs: number;
  reconnectMaxDelayMs: number;
  outboxMaxEvents: number;
  outboxMaxBytes: number;
  inactivityTimeoutMs: number;
  artifactDir: string;
  finalAckTimeoutMs: number;
  settleTimeoutMs: number;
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
  finalAckTimeoutMs: 15_000,
  settleTimeoutMs: 15_000,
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

  const runnerToken = requireString(
    "CONTROL_PLANE_RUNNER_TOKEN",
    env.CONTROL_PLANE_RUNNER_TOKEN,
  );
  if (runnerToken.length < 16 || runnerToken.length > 512 || /[\s\0]/.test(runnerToken)) {
    throw new RemoteConfigError(
      "CONTROL_PLANE_RUNNER_TOKEN must be 16-512 characters without whitespace or control characters",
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

  const registration: RemoteRegistrationFields = {
    repository: { owner: repositoryOwner, name: repositoryName, id: repositoryId },
    githubRunId,
    githubRunAttempt,
    ref,
    sha,
    ...(target !== undefined ? { target } : {}),
    ...(objective !== undefined ? { objective } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(executionMode !== undefined ? { executionMode } : {}),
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
    runnerToken,
    registration,
    heartbeatIntervalMs,
    reconnectBaseDelayMs,
    reconnectMaxDelayMs,
    outboxMaxEvents,
    outboxMaxBytes,
    inactivityTimeoutMs,
    artifactDir,
    finalAckTimeoutMs,
    settleTimeoutMs,
    finishPublishEnabled,
  };
}

const REMOTE_FLAGS = new Map<string, keyof RemoteConfigInput>([
  ["--control-plane-url", "controlPlaneUrl"],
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
  ["--execution-mode", "executionMode"],
  ["--inactivity-timeout-ms", "inactivityTimeoutMs"],
  ["--artifact-dir", "artifactDir"],
  ["--final-ack-timeout-ms", "finalAckTimeoutMs"],
  ["--heartbeat-interval-ms", "heartbeatIntervalMs"],
  ["--reconnect-base-delay-ms", "reconnectBaseDelayMs"],
  ["--reconnect-max-delay-ms", "reconnectMaxDelayMs"],
  ["--outbox-max-events", "outboxMaxEvents"],
  ["--outbox-max-bytes", "outboxMaxBytes"],
  ["--settle-timeout-ms", "settleTimeoutMs"],
]);

const NUMERIC_REMOTE_FLAGS = new Set<keyof RemoteConfigInput>([
  "repositoryId",
  "githubRunId",
  "githubRunAttempt",
  "inactivityTimeoutMs",
  "finalAckTimeoutMs",
  "heartbeatIntervalMs",
  "reconnectBaseDelayMs",
  "reconnectMaxDelayMs",
  "outboxMaxEvents",
  "outboxMaxBytes",
  "settleTimeoutMs",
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
