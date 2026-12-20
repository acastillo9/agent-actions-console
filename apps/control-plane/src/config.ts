import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { RELAY_LIMITS } from "@agent-actions-console/protocol";

export class ControlPlaneConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ControlPlaneConfigError";
  }
}

export interface ControlPlaneConfig {
  host: string;
  port: number;
  databaseUrl: string;
  databaseSsl: boolean;
  operatorToken: string;
  runnerToken: string;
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
}

export interface ControlPlaneConfigInput {
  host?: string;
  port?: number;
  databaseUrl?: string;
  databaseSsl?: boolean;
  operatorToken?: string;
  runnerToken?: string;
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
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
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

export function createControlPlaneConfig(
  input: ControlPlaneConfigInput = {},
  baseDir: string = process.cwd(),
): ControlPlaneConfig {
  const host = input.host ?? DEFAULTS.host;
  if (host.length === 0 || /\s/.test(host) || /[\0\r\n]/.test(host)) {
    throw new ControlPlaneConfigError("HOST must be a non-empty host name or address");
  }
  const port = requireInteger("port", input.port ?? DEFAULTS.port, 0, 65_535);

  if (input.databaseUrl === undefined) {
    throw new ControlPlaneConfigError("DATABASE_URL is required");
  }
  const databaseUrl = validateDatabaseUrl(input.databaseUrl);

  const operatorToken = requireToken("CONTROL_PLANE_OPERATOR_TOKEN", input.operatorToken);
  const runnerToken = requireToken("CONTROL_PLANE_RUNNER_TOKEN", input.runnerToken);
  if (operatorToken === runnerToken) {
    throw new ControlPlaneConfigError(
      "CONTROL_PLANE_OPERATOR_TOKEN and CONTROL_PLANE_RUNNER_TOKEN must differ",
    );
  }

  const publicUrl = normalizePublicUrl(
    input.publicUrl ?? `http://${host === "::1" ? "[::1]" : host}:${port}`,
    host,
  );
  const webDir = resolveWebDir(baseDir, input.webDir);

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

  const config: ControlPlaneConfig = {
    host,
    port,
    databaseUrl,
    databaseSsl: input.databaseSsl ?? false,
    operatorToken,
    runnerToken,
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
  if (env.CONTROL_PLANE_OPERATOR_TOKEN !== undefined) {
    input.operatorToken = env.CONTROL_PLANE_OPERATOR_TOKEN;
  }
  if (env.CONTROL_PLANE_RUNNER_TOKEN !== undefined) {
    input.runnerToken = env.CONTROL_PLANE_RUNNER_TOKEN;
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
  return createControlPlaneConfig(input, baseDir);
}

/** Redacted summary safe for startup diagnostics (never includes tokens or database URL). */
export function describeConfig(config: ControlPlaneConfig): string {
  return [
    `host=${config.host}`,
    `port=${config.port}`,
    `publicUrl=${config.publicUrl}`,
    `heartbeatIntervalMs=${config.heartbeatIntervalMs}`,
    `runnerOfflineTimeoutMs=${config.runnerOfflineTimeoutMs}`,
  ].join(" ");
}
