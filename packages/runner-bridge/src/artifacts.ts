import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  RELAY_LIMITS,
  type AcceptedFinalOutcome,
  type BridgeEvent,
  type RunArtifactRef,
  type RunFinalizedPayload,
} from "@agent-actions-console/protocol";
import { redactText } from "./redact.js";
import type { FinalSnapshot } from "./run.js";

export class ArtifactPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactPathError";
  }
}

export class ArtifactLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactLimitError";
  }
}

export interface ArtifactLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export const DEFAULT_ARTIFACT_LIMITS: ArtifactLimits = {
  maxFiles: RELAY_LIMITS.maxArtifacts,
  maxFileBytes: 5 * 1024 * 1024,
  maxTotalBytes: 20 * 1024 * 1024,
};

/** Resolves a relative artifact path and rejects traversal, absolute paths, or symlink escapes. */
export function resolveSafeArtifactPath(rootDir: string, relativePath: string): string {
  if (
    typeof relativePath !== "string" ||
    relativePath.length === 0 ||
    relativePath.length > RELAY_LIMITS.maxArtifactPathChars ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    isAbsolute(relativePath) ||
    /^[A-Za-z]:/.test(relativePath)
  ) {
    throw new ArtifactPathError("Artifact path must be a safe relative path");
  }
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new ArtifactPathError("Artifact path must not contain empty, '.', or '..' segments");
  }
  const root = resolve(rootDir);
  const target = resolve(root, ...segments);
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new ArtifactPathError("Artifact path escapes the artifact directory");
  }
  // Reject symlinks at any existing path component, including parents of new files.
  let current = root;
  let rootReal: string | null = null;
  try {
    rootReal = realpathSync(root);
  } catch {
    rootReal = null;
  }
  for (const segment of segments) {
    current = join(current, segment);
    let stats;
    try {
      stats = lstatSync(current);
    } catch {
      break;
    }
    if (stats.isSymbolicLink()) {
      throw new ArtifactPathError("Symbolic links are not allowed in artifact paths");
    }
  }
  if (rootReal !== null) {
    try {
      const targetReal = realpathSync(target);
      if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${sep}`)) {
        throw new ArtifactPathError("Artifact path resolves outside the artifact directory");
      }
    } catch (error) {
      if (error instanceof ArtifactPathError) throw error;
      // Missing target is allowed for new writes.
    }
  }
  return target;
}

function hashFile(path: string): { bytes: number; sha256: string } {
  const data = readFileSync(path);
  return {
    bytes: data.byteLength,
    sha256: createHash("sha256").update(data).digest("hex"),
  };
}

function assertRegularFileNoSymlink(path: string): void {
  const stats = lstatSync(path);
  if (stats.isSymbolicLink()) throw new ArtifactPathError("Symbolic links are not allowed as artifacts");
  if (!stats.isFile()) throw new ArtifactPathError("Artifact entry must be a regular file");
}

export function manifestArtifactFiles(
  rootDir: string,
  relativeFiles: string[],
  limits: ArtifactLimits = DEFAULT_ARTIFACT_LIMITS,
): RunArtifactRef[] {
  if (relativeFiles.length > limits.maxFiles) {
    throw new ArtifactLimitError(`Artifact count exceeds ${limits.maxFiles}`);
  }
  let total = 0;
  const refs: RunArtifactRef[] = [];
  for (const relativePath of [...relativeFiles].sort()) {
    const target = resolveSafeArtifactPath(rootDir, relativePath);
    assertRegularFileNoSymlink(target);
    const { bytes, sha256 } = hashFile(target);
    if (bytes > limits.maxFileBytes) {
      throw new ArtifactLimitError(`Artifact ${relativePath} exceeds ${limits.maxFileBytes} bytes`);
    }
    total += bytes;
    if (total > limits.maxTotalBytes) {
      throw new ArtifactLimitError(`Artifact total size exceeds ${limits.maxTotalBytes} bytes`);
    }
    const name = relativePath.split("/").at(-1) ?? relativePath;
    refs.push({
      name: name.slice(0, RELAY_LIMITS.maxArtifactNameChars),
      path: relativePath,
      bytes,
      sha256,
    });
  }
  return refs;
}

export function collectArtifactManifest(
  rootDir: string,
  limits: ArtifactLimits = DEFAULT_ARTIFACT_LIMITS,
): RunArtifactRef[] {
  const root = resolve(rootDir);
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) {
        walk(full);
        continue;
      }
      if (!stats.isFile()) continue;
      const rel = relative(root, full).split(sep).join("/");
      files.push(rel);
      if (files.length > limits.maxFiles) {
        throw new ArtifactLimitError(`Artifact count exceeds ${limits.maxFiles}`);
      }
    }
  };
  walk(root);
  return manifestArtifactFiles(root, files, limits);
}

export interface WriteRunArtifactsInput {
  artifactDir: string;
  runId: string;
  outcome: RunFinalizedPayload;
  snapshot: FinalSnapshot | null;
  events: BridgeEvent[];
  env?: NodeJS.ProcessEnv;
  limits?: ArtifactLimits;
  maxEventLines?: number;
  maxEventsBytes?: number;
  /** Local outcome attempted by the runner before durable control-plane acceptance. */
  attemptedOutcome?: AcceptedFinalOutcome;
  /** Canonical outcome accepted by the control plane; also present in runner_event_ack. */
  acceptedOutcome?: AcceptedFinalOutcome;
}

export interface WriteRunArtifactsResult {
  artifacts: RunArtifactRef[];
  summaryPath: string;
  eventsPath: string;
}

function redactString(
  value: string,
  maxChars: number,
  env: NodeJS.ProcessEnv,
): string {
  return redactText(value, maxChars, env).text;
}

function redactOutcomeMetadata(
  outcome: AcceptedFinalOutcome,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  return {
    runId: outcome.runId,
    status: outcome.status,
    reason: redactString(outcome.reason, 128, env),
    summary:
      outcome.summary === null
        ? null
        : redactString(outcome.summary, RELAY_LIMITS.maxSummaryChars, env),
    branch:
      outcome.branch === null
        ? null
        : redactString(outcome.branch, RELAY_LIMITS.maxBranchChars, env),
    commit: outcome.commit ?? null,
    pullRequest:
      outcome.pullRequest === null
        ? null
        : {
            ...outcome.pullRequest,
            url: redactString(
              outcome.pullRequest.url,
              RELAY_LIMITS.maxPrUrlChars,
              env,
            ),
          },
    error:
      outcome.error === null
        ? null
        : redactString(outcome.error, RELAY_LIMITS.maxErrorChars, env),
    finishOption: outcome.finishOption ?? null,
    publicationReceipt: outcome.publicationReceipt ?? null,
    ...(outcome.messageCount !== undefined ? { messageCount: outcome.messageCount } : {}),
    ...(outcome.sessionId !== undefined
      ? {
          sessionId:
            outcome.sessionId === null
              ? null
              : redactString(outcome.sessionId, 256, env),
        }
      : {}),
  };
}

/** Writes bounded, redacted run summary and event-tail artifacts; returns their manifest. */
export function writeRunArtifacts(input: WriteRunArtifactsInput): WriteRunArtifactsResult {
  const env = input.env ?? process.env;
  const limits = input.limits ?? DEFAULT_ARTIFACT_LIMITS;
  mkdirSync(input.artifactDir, { recursive: true });
  const summaryPath = resolveSafeArtifactPath(input.artifactDir, "run-summary.json");
  const eventsPath = resolveSafeArtifactPath(input.artifactDir, "events.jsonl");

  const redactNullable = (value: string | null, max: number): string | null =>
    value === null ? null : redactString(value, max, env);

  const lastAssistant = input.snapshot?.lastAssistant ?? null;
  const summaryObject = {
    runId: input.runId,
    status: input.outcome.status,
    reason: redactString(input.outcome.reason, 128, env),
    summary: redactNullable(input.outcome.summary, RELAY_LIMITS.maxSummaryChars),
    branch: redactNullable(input.outcome.branch, RELAY_LIMITS.maxBranchChars),
    commit: input.outcome.commit ?? null,
    pullRequest: input.outcome.pullRequest,
    error: redactNullable(input.outcome.error, RELAY_LIMITS.maxErrorChars),
    finishOption: input.outcome.finishOption ?? null,
    publicationReceipt: input.outcome.publicationReceipt ?? null,
    messageCount: input.snapshot?.messageCount ?? input.outcome.messageCount ?? 0,
    sessionId: redactNullable(
      input.snapshot?.sessionId ?? input.outcome.sessionId ?? null,
      256,
    ),
    lastAssistant: lastAssistant
      ? {
          text: redactString(lastAssistant.text, 4_000, env),
          stopReason: lastAssistant.stopReason,
          errorMessage: redactNullable(lastAssistant.errorMessage, RELAY_LIMITS.maxErrorChars),
        }
      : null,
    ...(input.attemptedOutcome !== undefined
      ? { attemptedOutcome: redactOutcomeMetadata(input.attemptedOutcome, env) }
      : {}),
    ...(input.acceptedOutcome !== undefined
      ? { acceptedOutcome: redactOutcomeMetadata(input.acceptedOutcome, env) }
      : {}),
    generatedAt: new Date().toISOString(),
  };
  writeFileSync(summaryPath, `${JSON.stringify(summaryObject, null, 2)}\n`, { mode: 0o600 });

  const maxEventLines = Math.max(1, Math.min(input.maxEventLines ?? 300, 1_000));
  const maxEventsBytes = Math.max(1_024, Math.min(input.maxEventsBytes ?? 1_000_000, 2_000_000));
  const lines: string[] = [];
  let totalBytes = 0;
  const recent = input.events.slice(-maxEventLines);
  for (const event of recent) {
    const safe = redactString(JSON.stringify(event), 64_000, env);
    const bytes = Buffer.byteLength(safe, "utf8") + 1;
    if (totalBytes + bytes > maxEventsBytes) break;
    lines.push(safe);
    totalBytes += bytes;
  }
  writeFileSync(eventsPath, lines.length > 0 ? `${lines.join("\n")}\n` : "", { mode: 0o600 });

  const artifacts = manifestArtifactFiles(input.artifactDir, ["run-summary.json", "events.jsonl"], limits);
  return { artifacts, summaryPath, eventsPath };
}
