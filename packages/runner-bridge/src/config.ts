import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  EVENT_LIMITS,
  EXECUTION_MODES,
  LIMITS,
  THINKING_LEVELS,
  isThinkingLevel,
  type ExecutionMode,
  type ThinkingLevel,
} from "@agent-actions-console/protocol";
import type { PiSandbox } from "./sandbox/launch.js";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const LOOPBACK_HOST = "127.0.0.1" as const;

export interface BridgeConfig {
  host: typeof LOOPBACK_HOST;
  port: number;
  cwd: string;
  piBin: string;
  sandbox?: PiSandbox;
  sessionDir: string;
  extensions: string[];
  skills: string[];
  provider?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  sessionName?: string;
  webDir?: string;
  shutdownGraceMs: number;
  shutdownTermMs: number;
  shutdownKillMs: number;
  requestTimeoutMs: number;
  startupTimeoutMs: number;
  replayBufferEvents: number;
  replayBufferBytes: number;
  executionMode: ExecutionMode;
  finishPublishEnabled: boolean;
  companionExtensionConfigured: boolean;
  checkpointSettleTimeoutMs: number;
}

export interface BridgeConfigInput {
  host?: string;
  port?: number;
  cwd?: string;
  piBin?: string;
  sessionDir?: string;
  extensions?: string[];
  skills?: string[];
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  sessionName?: string;
  webDir?: string;
  shutdownGraceMs?: number;
  shutdownTermMs?: number;
  shutdownKillMs?: number;
  requestTimeoutMs?: number;
  startupTimeoutMs?: number;
  replayBufferEvents?: number;
  replayBufferBytes?: number;
  executionMode?: string;
  finishPublishEnabled?: boolean;
  companionExtensionConfigured?: boolean;
  checkpointSettleTimeoutMs?: number;
}

const DEFAULTS = {
  port: 4310,
  shutdownGraceMs: 3_000,
  shutdownTermMs: 1_000,
  shutdownKillMs: 1_000,
  requestTimeoutMs: 15_000,
  startupTimeoutMs: 10_000,
  replayBufferEvents: EVENT_LIMITS.maxReplayEvents,
  replayBufferBytes: EVENT_LIMITS.maxReplayBytes,
  executionMode: "inline" as ExecutionMode,
  finishPublishEnabled: false,
  checkpointSettleTimeoutMs: 15_000,
} as const;

/** Detects whether the configured extensions include our companion package. */
export function detectCompanionExtension(extensions: string[]): boolean {
  return extensions.some((extension) =>
    /(?:^|[\\/])pi-extension(?:[\\/]|$)|packages[\\/]pi-extension/i.test(extension),
  );
}

function requireInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function optionalToken(name: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (!/^[A-Za-z0-9._:/@+=-]{1,160}$/.test(value)) {
    throw new ConfigError(`${name} contains unsupported characters`);
  }
  return value;
}

function optionalSessionName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value.length === 0 || value.length > 120 || /[\0\r\n]/.test(value)) {
    throw new ConfigError("sessionName must be 1-120 characters without control characters");
  }
  return value;
}

function resolveExisting(baseDir: string, label: string, inputPath: string, wantDir = false): string {
  const resolved = isAbsolute(inputPath) ? inputPath : resolve(baseDir, inputPath);
  if (!existsSync(resolved)) {
    throw new ConfigError(`${label} does not exist: ${resolved}`);
  }
  const stats = statSync(resolved);
  if (wantDir && !stats.isDirectory()) {
    throw new ConfigError(`${label} must be a directory: ${resolved}`);
  }
  if (!wantDir && !stats.isDirectory() && !stats.isFile()) {
    throw new ConfigError(`${label} must be a file or directory: ${resolved}`);
  }
  return resolved;
}

function resolveExtension(baseDir: string, spec: string): string {
  if (spec.length === 0 || spec.length > 512 || /[\0\r\n]/.test(spec)) {
    throw new ConfigError("Extension spec must be a non-empty single-line string under 512 chars");
  }
  if (/^(npm:|git:|https?:\/\/)/.test(spec)) {
    return spec;
  }
  if (spec.startsWith("git:")) return spec;
  return resolveExisting(baseDir, "Extension path", spec);
}

function resolveSkill(baseDir: string, spec: string): string {
  if (spec.length === 0 || spec.length > 512 || /[\0\r\n]/.test(spec)) {
    throw new ConfigError("Skill path must be a non-empty single-line string under 512 chars");
  }
  return resolveExisting(baseDir, "Skill path", spec);
}

export function createBridgeConfig(
  input: BridgeConfigInput = {},
  baseDir: string = process.cwd(),
): BridgeConfig {
  const hostInput = input.host ?? LOOPBACK_HOST;
  if (hostInput !== LOOPBACK_HOST) {
    throw new ConfigError(
      `The Phase 1 bridge only binds to ${LOOPBACK_HOST}; refusing host ${JSON.stringify(hostInput)}`,
    );
  }

  const port = requireInteger("port", input.port ?? DEFAULTS.port, 0, 65_535);

  const cwdInput = input.cwd ?? baseDir;
  const cwd = resolveExisting(baseDir, "cwd", cwdInput, true);

  const rawPiBin = input.piBin ?? process.env.PI_BIN ?? "pi";
  if (rawPiBin.length === 0 || /[\0\r\n]/.test(rawPiBin)) {
    throw new ConfigError("piBin must be a non-empty command or path");
  }
  let piBin = rawPiBin;
  if (rawPiBin.includes("/")) {
    piBin = resolveExisting(baseDir, "piBin", rawPiBin);
  }

  const sessionDirInput = input.sessionDir ?? resolve(baseDir, ".agent-actions-console", "sessions");
  const sessionDir = isAbsolute(sessionDirInput)
    ? sessionDirInput
    : resolve(baseDir, sessionDirInput);
  if (sessionDir.length > 4_096 || /[\0\r\n]/.test(sessionDir)) {
    throw new ConfigError("sessionDir must be a valid path under 4096 characters");
  }

  const extensions = (input.extensions ?? []).map((spec) => resolveExtension(baseDir, spec));
  const skills = (input.skills ?? []).map((spec) => resolveSkill(baseDir, spec));

  const executionModeInput = input.executionMode ?? DEFAULTS.executionMode;
  if (!(EXECUTION_MODES as readonly string[]).includes(executionModeInput)) {
    throw new ConfigError(`executionMode must be one of: ${EXECUTION_MODES.join(", ")}`);
  }
  const executionMode = executionModeInput as ExecutionMode;

  const webDir =
    input.webDir === undefined
      ? undefined
      : resolveExisting(baseDir, "webDir", input.webDir, true);

  const config: BridgeConfig = {
    host: LOOPBACK_HOST,
    port,
    cwd,
    piBin,
    sessionDir,
    extensions,
    skills,
    shutdownGraceMs: requireInteger(
      "shutdownGraceMs",
      input.shutdownGraceMs ?? DEFAULTS.shutdownGraceMs,
      0,
      120_000,
    ),
    shutdownTermMs: requireInteger(
      "shutdownTermMs",
      input.shutdownTermMs ?? DEFAULTS.shutdownTermMs,
      0,
      60_000,
    ),
    shutdownKillMs: requireInteger(
      "shutdownKillMs",
      input.shutdownKillMs ?? DEFAULTS.shutdownKillMs,
      0,
      60_000,
    ),
    requestTimeoutMs: requireInteger(
      "requestTimeoutMs",
      input.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
      10,
      300_000,
    ),
    startupTimeoutMs: requireInteger(
      "startupTimeoutMs",
      input.startupTimeoutMs ?? DEFAULTS.startupTimeoutMs,
      10,
      300_000,
    ),
    replayBufferEvents: requireInteger(
      "replayBufferEvents",
      input.replayBufferEvents ?? DEFAULTS.replayBufferEvents,
      2,
      100_000,
    ),
    replayBufferBytes: requireInteger(
      "replayBufferBytes",
      input.replayBufferBytes ?? DEFAULTS.replayBufferBytes,
      256,
      64 * 1024 * 1024,
    ),
    executionMode,
    finishPublishEnabled: input.finishPublishEnabled === true,
    companionExtensionConfigured:
      input.companionExtensionConfigured ?? detectCompanionExtension(extensions),
    checkpointSettleTimeoutMs: requireInteger(
      "checkpointSettleTimeoutMs",
      input.checkpointSettleTimeoutMs ?? DEFAULTS.checkpointSettleTimeoutMs,
      10,
      300_000,
    ),
  };

  const provider = optionalToken("provider", input.provider);
  if (provider !== undefined) config.provider = provider;
  const model = optionalToken("model", input.model);
  if (model !== undefined) config.model = model;
  if (input.thinkingLevel !== undefined && input.thinkingLevel !== "" && input.thinkingLevel !== "default") {
    if (!isThinkingLevel(input.thinkingLevel)) {
      throw new ConfigError(`thinkingLevel must be one of: ${THINKING_LEVELS.join(", ")}`);
    }
    config.thinkingLevel = input.thinkingLevel;
  }
  const sessionName = optionalSessionName(input.sessionName);
  if (sessionName !== undefined) config.sessionName = sessionName;
  if (webDir !== undefined) config.webDir = webDir;

  if (config.extensions.length > 32) {
    throw new ConfigError("At most 32 extensions may be configured");
  }
  if (config.skills.length > 32) {
    throw new ConfigError("At most 32 skills may be configured");
  }

  return config;
}

/**
 * Fixed argument array for `pi --mode rpc`. No shell interpolation, no browser input.
 * `--no-session` is intentionally never used so sessions remain inspectable.
 */
export function buildPiArgs(
  config: BridgeConfig,
  options: { sessionFile?: string } = {},
): string[] {
  const args = ["--mode", "rpc", "--session-dir", config.sessionDir];
  if (options.sessionFile !== undefined) {
    args.push("--session", options.sessionFile);
  }
  if (config.sessionName !== undefined) args.push("--name", config.sessionName);
  if (config.provider !== undefined) args.push("--provider", config.provider);
  if (config.model !== undefined) args.push("--model", config.model);
  if (config.thinkingLevel !== undefined) args.push("--thinking", config.thinkingLevel);
  for (const extension of config.extensions) args.push("--extension", extension);
  for (const skill of config.skills) args.push("--skill", skill);
  return args;
}

const VALUE_FLAGS = new Map<string, keyof BridgeConfigInput>([
  ["--host", "host"],
  ["--port", "port"],
  ["--cwd", "cwd"],
  ["--pi-bin", "piBin"],
  ["--session-dir", "sessionDir"],
  ["--skill", "skills"],
  ["--extension", "extensions"],
  ["--provider", "provider"],
  ["--model", "model"],
  ["--thinking", "thinkingLevel"],
  ["--session-name", "sessionName"],
  ["--web-dir", "webDir"],
  ["--shutdown-grace-ms", "shutdownGraceMs"],
  ["--shutdown-term-ms", "shutdownTermMs"],
  ["--shutdown-kill-ms", "shutdownKillMs"],
  ["--request-timeout-ms", "requestTimeoutMs"],
  ["--startup-timeout-ms", "startupTimeoutMs"],
  ["--replay-buffer-events", "replayBufferEvents"],
  ["--replay-buffer-bytes", "replayBufferBytes"],
  ["--execution-mode", "executionMode"],
  ["--checkpoint-settle-timeout-ms", "checkpointSettleTimeoutMs"],
]);

const NUMERIC_FLAGS = new Set<keyof BridgeConfigInput>([
  "port",
  "shutdownGraceMs",
  "shutdownTermMs",
  "shutdownKillMs",
  "requestTimeoutMs",
  "startupTimeoutMs",
  "replayBufferEvents",
  "replayBufferBytes",
  "checkpointSettleTimeoutMs",
]);

export function getUsage(): string {
  return `Usage: agent-actions-console-bridge [options]

Loopback-only Phase 1 bridge for Pi RPC.

Options:
  --host <host>                 Must be ${LOOPBACK_HOST} (default: ${LOOPBACK_HOST})
  --port <port>                 Local port, 0 for ephemeral (default: ${DEFAULTS.port})
  --cwd <dir>                   Target repository cwd (default: current directory)
  --pi-bin <path|command>       Pi executable (default: $PI_BIN or "pi")
  --sandbox                     Linux bubblewrap + host egress proxy (required for remote Actions)
  --session-dir <dir>           Session directory (default: ./.agent-actions-console/sessions)
  --extension <path|spec>       Repeatable. Local path or pinned npm:/git: package spec
  --skill <path>                Repeatable. Local skill file or directory
  --provider <name>             Passed to pi --provider
  --model <pattern>             Passed to pi --model
  --thinking <level>            Passed to pi --thinking (${THINKING_LEVELS.join("|")})
  --session-name <name>         Passed to pi --name
  --web-dir <dir>               Serve built web assets from this directory
  --shutdown-grace-ms <ms>      Graceful stdin-close wait (default: ${DEFAULTS.shutdownGraceMs})
  --shutdown-term-ms <ms>       SIGTERM wait after graceful timeout (default: ${DEFAULTS.shutdownTermMs})
  --shutdown-kill-ms <ms>       SIGKILL wait (default: ${DEFAULTS.shutdownKillMs})
  --request-timeout-ms <ms>     Pi RPC command timeout (default: ${DEFAULTS.requestTimeoutMs})
  --startup-timeout-ms <ms>     Pi startup state timeout (default: ${DEFAULTS.startupTimeoutMs})
  --replay-buffer-events <n>    Replay buffer max events (default: ${DEFAULTS.replayBufferEvents})
  --replay-buffer-bytes <n>     Replay buffer max bytes (default: ${DEFAULTS.replayBufferBytes})
  --execution-mode <mode>       Workflow execution mode metadata: inline|subagent (default: inline)
  --allow-finish-publish        Explicitly allow finish Push/create PR options (default: disabled)
  --checkpoint-settle-timeout-ms <ms>  Wait for agent_settled before checkpointing (default: ${DEFAULTS.checkpointSettleTimeoutMs})
  --help                        Show this help

Limits: command <= ${LIMITS.maxCommandBytes} bytes, message <= ${LIMITS.maxMessageChars} chars.
`;
}

export function loadConfigFromArgv(
  argv: string[],
  baseDir: string = process.cwd(),
): BridgeConfig {
  const input: Record<string, unknown> = {};
  const extensions: string[] = [];
  const skills: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--allow-finish-publish") {
      input.finishPublishEnabled = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new ConfigError(`Unexpected positional argument: ${arg}`);
    }

    let flag = arg;
    let inlineValue: string | undefined;
    const equals = arg.indexOf("=");
    if (equals !== -1) {
      flag = arg.slice(0, equals);
      inlineValue = arg.slice(equals + 1);
    }

    const key = VALUE_FLAGS.get(flag);
    if (!key) {
      throw new ConfigError(`Unknown option: ${flag}`);
    }

    let value = inlineValue;
    if (value === undefined) {
      i += 1;
      value = argv[i];
    }
    if (value === undefined) {
      throw new ConfigError(`Option ${flag} requires a value`);
    }

    if (key === "extensions") {
      extensions.push(value);
      continue;
    }
    if (key === "skills") {
      skills.push(value);
      continue;
    }
    if (NUMERIC_FLAGS.has(key)) {
      if (!/^\d+$/.test(value)) {
        throw new ConfigError(`${flag} must be a non-negative integer`);
      }
      input[key] = Number(value);
      continue;
    }
    input[key] = value;
  }

  if (extensions.length > 0) input.extensions = extensions;
  if (skills.length > 0) input.skills = skills;

  return createBridgeConfig(input as BridgeConfigInput, baseDir);
}
