import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  CHECKPOINT_LIMITS,
  PROTOCOL_VERSION,
  SAFE_CHECKPOINT_ARTIFACT_NAME,
  type CheckpointArtifactRef,
  type CheckpointSummary,
  type CheckpointVersions,
  type ExecutionMode,
  type ThinkingLevel,
} from "@agent-actions-console/protocol";
import { runnerGitEnv } from "./git-env.js";

export const BRIDGE_VERSION = "0.1.0";

export class CheckpointError extends Error {
  constructor(
    message: string,
    readonly code:
      | "CHECKPOINT_UNSAFE_BOUNDARY"
      | "CHECKPOINT_FAILED"
      | "CHECKPOINT_LIMIT"
      | "CHECKPOINT_CONFLICT"
      | "CHECKPOINT_CORRUPT"
      | "CHECKPOINT_INCOMPATIBLE"
      | "CHECKPOINT_REPOSITORY_MISMATCH" = "CHECKPOINT_FAILED",
  ) {
    super(message);
    this.name = "CheckpointError";
  }
}

export interface CheckpointRepositoryIdentity {
  owner: string;
  name: string;
  id: number;
}

export interface CheckpointCaptureLimits {
  maxUntrackedFiles: number;
  maxUntrackedFileBytes: number;
  maxSessionBytes: number;
  maxUntrackedStoreBytes: number;
  maxGitBundleBytes: number;
  maxPatchBytes: number;
  maxTotalBytes: number;
}

const DEFAULT_CAPTURE_LIMITS: CheckpointCaptureLimits = {
  maxUntrackedFiles: CHECKPOINT_LIMITS.maxUntrackedFiles,
  maxUntrackedFileBytes: CHECKPOINT_LIMITS.maxUntrackedFileBytes,
  maxSessionBytes: CHECKPOINT_LIMITS.maxSessionBytes,
  maxUntrackedStoreBytes: CHECKPOINT_LIMITS.maxUntrackedStoreBytes,
  maxGitBundleBytes: CHECKPOINT_LIMITS.maxGitBundleBytes,
  maxPatchBytes: CHECKPOINT_LIMITS.maxPatchBytes,
  maxTotalBytes: CHECKPOINT_LIMITS.maxTotalBytes,
};

export interface CheckpointArtifactPayload {
  name: string;
  data: Buffer;
  bytes: number;
  sha256: string;
}

export interface CapturedCheckpoint {
  summary: CheckpointSummary;
  artifacts: CheckpointArtifactPayload[];
}

export interface CheckpointCaptureInput {
  cwd: string;
  sourceRunId: string;
  checkpointId?: string;
  repository: CheckpointRepositoryIdentity | null;
  baseSha: string;
  model: string | null;
  thinkingLevel?: ThinkingLevel | null;
  executionMode: ExecutionMode;
  sessionId: string | null;
  sessionFile: string | null;
  sessionDir: string;
  messageCount: number;
  /** A live capture asks Pi for the current leaf starting at the last saved entry. */
  sessionLeafId: string | null | ((since?: string) => Promise<string | null>);
  pendingQuestion: string | null;
  reason: string;
  lineage: string[];
  versions?: Partial<CheckpointVersions>;
  limits?: Partial<CheckpointCaptureLimits>;
  now?: () => number;
}

interface ExecResult {
  stdout: string;
  stderr: string;
  bytes: Buffer;
}

function execGit(
  cwd: string,
  args: string[],
  options: { maxBytes?: number; timeoutMs?: number; allowFailure?: boolean } = {},
): Promise<ExecResult> {
  const maxBytes = options.maxBytes ?? CHECKPOINT_LIMITS.maxGitBundleBytes;
  return new Promise((resolvePromise, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        shell: false,
        env: runnerGitEnv,
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: maxBytes + 1_048_576,
        encoding: "buffer",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout));
        const err = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr);
        if (error) {
          if (options.allowFailure === true) {
            resolvePromise({ stdout: out.toString("utf8"), stderr: err, bytes: out });
            return;
          }
          const stderrLine = err.trim().split("\n")[0] ?? "";
          reject(
            new CheckpointError(
              `Git command failed (${args[0] ?? "git"}): ${error.message.split("\n")[0] ?? "error"}${stderrLine ? ` (${stderrLine.slice(0, 200)})` : ""}`,
              "CHECKPOINT_FAILED",
            ),
          );
          return;
        }
        if (out.byteLength > maxBytes) {
          reject(new CheckpointError("Git output exceeded the checkpoint byte limit", "CHECKPOINT_LIMIT"));
          return;
        }
        resolvePromise({ stdout: out.toString("utf8"), stderr: err, bytes: out });
      },
    );
  });
}

function hashBytes(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function isSafeRepoRelativePath(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > 512 ||
    value.includes("\\") ||
    value.includes("\0") ||
    isAbsolute(value) ||
    /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) return false;
  if (segments.some((segment) => segment.toLowerCase() === ".git")) return false;
  return true;
}

function assertNotSymlinkPath(rootDir: string, relativePath: string): string {
  if (!isSafeRepoRelativePath(relativePath)) {
    throw new CheckpointError("Path is not a safe repository-relative path", "CHECKPOINT_FAILED");
  }
  const root = resolve(rootDir);
  const target = resolve(root, ...relativePath.split("/"));
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    throw new CheckpointError("Path escapes the repository root", "CHECKPOINT_FAILED");
  }
  let current = root;
  const segments = relativePath.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as string;
    current = join(current, segment);
    let stats;
    try {
      stats = lstatSync(current);
    } catch {
      break;
    }
    if (stats.isSymbolicLink()) {
      throw new CheckpointError("Symbolic links are not allowed in checkpoint paths", "CHECKPOINT_FAILED");
    }
  }
  return target;
}

function validateCommitSha(sha: unknown, label: string): string {
  if (typeof sha !== "string" || !/^[0-9a-f]{7,64}$/.test(sha)) {
    throw new CheckpointError(`${label} is not a valid lowercase hex commit`, "CHECKPOINT_FAILED");
  }
  return sha;
}

function gitRemoteMatches(repoUrl: string, repository: CheckpointRepositoryIdentity): boolean {
  const expected = `${repository.owner}/${repository.name}`.toLowerCase();
  const trimmed = repoUrl.trim().replace(/\.git$/, "");
  const https = /^https:\/\/github\.com\/([^/]+)\/([^/]+)$/i.exec(trimmed);
  if (https) return `${https[1]}/${https[2]}`.toLowerCase() === expected;
  const ssh = /^git@github\.com:([^/]+)\/([^/]+)$/i.exec(trimmed);
  if (ssh) return `${ssh[1]}/${ssh[2]}`.toLowerCase() === expected;
  return false;
}

export async function assertRepositoryIdentity(
  cwd: string,
  repository: CheckpointRepositoryIdentity,
): Promise<void> {
  const top = await execGit(cwd, ["rev-parse", "--show-toplevel"]);
  const topReal = realpathSync(top.stdout.trim());
  const cwdReal = realpathSync(cwd);
  if (topReal !== cwdReal) {
    throw new CheckpointError(
      "Target directory is not the repository root",
      "CHECKPOINT_REPOSITORY_MISMATCH",
    );
  }
  const remote = await execGit(cwd, ["remote", "get-url", "origin"], { allowFailure: true });
  if (remote.stdout.trim().length === 0 || !gitRemoteMatches(remote.stdout.trim(), repository)) {
    throw new CheckpointError(
      "Git origin remote does not match the expected repository identity",
      "CHECKPOINT_REPOSITORY_MISMATCH",
    );
  }
}

function parseStatus(statusRaw: string): { untracked: string[]; trackedDirty: boolean } {
  const parts = statusRaw.split("\u0000").filter((part) => part.length > 0);
  const untracked: string[] = [];
  let trackedDirty = false;
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index] as string;
    if (entry.length < 3) continue;
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    if (code === "??") {
      if (!isSafeRepoRelativePath(path)) {
        throw new CheckpointError("Untracked path is not a safe repository-relative path", "CHECKPOINT_FAILED");
      }
      untracked.push(path);
      continue;
    }
    if (code[0] === "R" || code[0] === "C") {
      // Rename/copy entries have an extra NUL-terminated source path following.
      index += 1;
    }
    trackedDirty = true;
  }
  return { untracked: [...new Set(untracked)].sort(), trackedDirty };
}

/** Validate the saved records and find a cursor for a bounded get_entries request. */
function sessionCursor(data: Buffer, sessionId: string | null): string | undefined {
  let header = false;
  let lastEntryId: string | undefined;
  for (const line of data.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new CheckpointError("Checkpoint session JSONL is malformed", "CHECKPOINT_CORRUPT");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CheckpointError("Checkpoint session JSONL records must be objects", "CHECKPOINT_CORRUPT");
    }
    const entry = parsed as Record<string, unknown>;
    if (!header || entry.type === "session") {
      if (header || entry.type !== "session" || !sessionId || entry.id !== sessionId) {
        throw new CheckpointError("Checkpoint session identity does not match", "CHECKPOINT_CORRUPT");
      }
      header = true;
    } else if (typeof entry.id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(entry.id)) {
      lastEntryId = entry.id;
    }
  }
  if (!header) throw new CheckpointError("Checkpoint session is empty", "CHECKPOINT_CORRUPT");
  return lastEntryId;
}

export async function captureCheckpoint(input: CheckpointCaptureInput): Promise<CapturedCheckpoint> {
  const limits: CheckpointCaptureLimits = { ...DEFAULT_CAPTURE_LIMITS, ...(input.limits ?? {}) };
  const checkpointId = input.checkpointId ?? randomUUID();
  if (!input.cwd || !statSync(input.cwd).isDirectory()) {
    throw new CheckpointError("Checkpoint working directory is unavailable", "CHECKPOINT_FAILED");
  }
  const baseSha = validateCommitSha(input.baseSha, "baseSha");
  if (input.repository !== null) {
    await assertRepositoryIdentity(input.cwd, input.repository);
  }
  const baseCheck = await execGit(input.cwd, ["cat-file", "-e", `${baseSha}^{commit}`], {
    allowFailure: true,
  });
  if (baseCheck.stderr.trim().length > 0) {
    throw new CheckpointError("baseSha is not present in the repository", "CHECKPOINT_FAILED");
  }
  const headResult = await execGit(input.cwd, ["rev-parse", "HEAD"]);
  const headSha = validateCommitSha(headResult.stdout.trim(), "headSha");
  const branchResult = await execGit(input.cwd, ["symbolic-ref", "--short", "-q", "HEAD"], {
    allowFailure: true,
  });
  const rawBranch = branchResult.stdout.trim();
  const branch =
    rawBranch.length > 0
      ? rawBranch
      : `checkpoint-${input.sourceRunId.slice(0, 8)}`;
  if (
    branch.length === 0 ||
    branch.length > CHECKPOINT_LIMITS.maxBranchChars ||
    !/^[A-Za-z0-9._/-]+$/.test(branch) ||
    branch.includes("..") ||
    branch.startsWith("/") ||
    branch.endsWith("/")
  ) {
    throw new CheckpointError("Repository branch name is not safe for a checkpoint", "CHECKPOINT_FAILED");
  }

  const statusResult = await execGit(input.cwd, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  const status = parseStatus(statusResult.stdout);
  if (status.untracked.length > limits.maxUntrackedFiles) {
    throw new CheckpointError("Untracked file count exceeds the checkpoint limit", "CHECKPOINT_LIMIT");
  }

  const tempDir = mkdtempSync(join(tmpdir(), "aac-checkpoint-"));
  const artifacts: CheckpointArtifactPayload[] = [];
  const addArtifact = (name: string, data: Buffer): void => {
    if (!SAFE_CHECKPOINT_ARTIFACT_NAME.test(name)) {
      throw new CheckpointError("Checkpoint artifact name is unsafe", "CHECKPOINT_FAILED");
    }
    if (data.byteLength > CHECKPOINT_LIMITS.maxArtifactBytes) {
      throw new CheckpointError(`Checkpoint artifact ${name} exceeds the size limit`, "CHECKPOINT_LIMIT");
    }
    artifacts.push({ name, data, bytes: data.byteLength, sha256: hashBytes(data) });
  };

  try {
    // Session JSONL from the configured Pi session directory only.
    if (input.sessionFile === null || input.sessionFile.length === 0) {
      throw new CheckpointError("Pi session file is unavailable for checkpoint", "CHECKPOINT_FAILED");
    }
    const sessionRoot = realpathSync(input.sessionDir);
    const sessionCandidate = resolve(input.sessionFile);
    let sessionFileReal: string;
    try {
      sessionFileReal = realpathSync(sessionCandidate);
    } catch {
      throw new CheckpointError("Pi session file does not exist", "CHECKPOINT_FAILED");
    }
    if (
      sessionFileReal !== sessionRoot &&
      !sessionFileReal.startsWith(`${sessionRoot}${sep}`)
    ) {
      throw new CheckpointError(
        "Pi session file resolves outside the configured session directory",
        "CHECKPOINT_FAILED",
      );
    }
    const sessionStats = lstatSync(sessionFileReal);
    if (sessionStats.isSymbolicLink() || !sessionStats.isFile()) {
      throw new CheckpointError("Pi session file must be a regular file", "CHECKPOINT_FAILED");
    }
    if (sessionStats.size > limits.maxSessionBytes) {
      throw new CheckpointError("Pi session file exceeds the checkpoint size limit", "CHECKPOINT_LIMIT");
    }
    const sessionData = readFileSync(sessionFileReal);
    if (sessionData.byteLength > limits.maxSessionBytes) {
      throw new CheckpointError("Pi session file exceeds the checkpoint size limit", "CHECKPOINT_LIMIT");
    }
    if (sessionData.byteLength === 0) {
      throw new CheckpointError("Pi session file is empty", "CHECKPOINT_CORRUPT");
    }
    const sessionFileName = relative(sessionRoot, sessionFileReal).split(sep).join("/").split("/").at(-1) ?? "";
    if (!/^[A-Za-z0-9._-]{1,512}$/.test(sessionFileName)) {
      throw new CheckpointError("Pi session filename is not safe for a checkpoint", "CHECKPOINT_FAILED");
    }
    const lastEntryId = sessionCursor(sessionData, input.sessionId);
    const sessionLeafId = typeof input.sessionLeafId === "function"
      ? await input.sessionLeafId(lastEntryId) : input.sessionLeafId;
    addArtifact("session.jsonl", sessionData);

    // Committed local changes preserved as a Git bundle with the base prerequisite.
    if (headSha !== baseSha) {
      const bundlePath = join(tempDir, "resume.bundle");
      await execGit(input.cwd, ["bundle", "create", bundlePath, "HEAD", `^${baseSha}`], {
        timeoutMs: 60_000,
        maxBytes: 1_048_576,
      });
      const bundleStats = lstatSync(bundlePath);
      if (bundleStats.isSymbolicLink() || !bundleStats.isFile()) {
        throw new CheckpointError("Git bundle is not a regular file", "CHECKPOINT_FAILED");
      }
      if (bundleStats.size > limits.maxGitBundleBytes) {
        throw new CheckpointError("Git bundle exceeds the checkpoint size limit", "CHECKPOINT_LIMIT");
      }
      addArtifact("git.bundle", readFileSync(bundlePath));
    }

    // Tracked working-tree changes (staged+unstaged) versus HEAD.
    if (status.trackedDirty) {
      const diff = await execGit(
        input.cwd,
        ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "HEAD"],
        { maxBytes: limits.maxPatchBytes, timeoutMs: 60_000 },
      );
      if (diff.bytes.byteLength > limits.maxPatchBytes) {
        throw new CheckpointError("Tracked diff exceeds the checkpoint size limit", "CHECKPOINT_LIMIT");
      }
      if (diff.bytes.byteLength > 0) addArtifact("working.patch", diff.bytes);
    }

    // Untracked files stored as bounded base64 JSON with per-file hashes.
    if (status.untracked.length > 0) {
      const files: Array<{ path: string; bytes: number; sha256: string; dataBase64: string }> = [];
      let totalBytes = 0;
      for (const path of status.untracked) {
        const fullPath = assertNotSymlinkPath(input.cwd, path);
        let stats;
        try {
          stats = lstatSync(fullPath);
        } catch {
          throw new CheckpointError("Untracked file disappeared during checkpoint", "CHECKPOINT_FAILED");
        }
        if (stats.isSymbolicLink()) {
          throw new CheckpointError("Untracked symbolic links are not checkpointed", "CHECKPOINT_FAILED");
        }
        if (!stats.isFile()) {
          throw new CheckpointError("Untracked entry is not a regular file", "CHECKPOINT_FAILED");
        }
        if (stats.size > limits.maxUntrackedFileBytes) {
          throw new CheckpointError("Untracked file exceeds the checkpoint size limit", "CHECKPOINT_LIMIT");
        }
        totalBytes += stats.size;
        if (totalBytes > limits.maxUntrackedStoreBytes) {
          throw new CheckpointError("Untracked files exceed the checkpoint size limit", "CHECKPOINT_LIMIT");
        }
        const data = readFileSync(fullPath);
        files.push({
          path,
          bytes: data.byteLength,
          sha256: hashBytes(data),
          dataBase64: data.toString("base64"),
        });
      }
      const encoded = Buffer.from(JSON.stringify({ files }), "utf8");
      if (encoded.byteLength > limits.maxTotalBytes) {
        throw new CheckpointError("Untracked archive exceeds the checkpoint size limit", "CHECKPOINT_LIMIT");
      }
      addArtifact("untracked.json", encoded);
    }

    let totalArtifactBytes = 0;
    for (const artifact of artifacts) totalArtifactBytes += artifact.bytes;
    if (totalArtifactBytes > limits.maxTotalBytes) {
      throw new CheckpointError("Checkpoint artifacts exceed the total size limit", "CHECKPOINT_LIMIT");
    }

    const artifactRefs: CheckpointArtifactRef[] = artifacts
      .map((artifact) => ({
        name: artifact.name,
        bytes: artifact.bytes,
        sha256: artifact.sha256,
      }))
      .sort((left, right) => left.name.localeCompare(right.name));

    const summary: CheckpointSummary = {
      checkpointId,
      sourceRunId: input.sourceRunId,
      repository: input.repository,
      baseSha,
      headSha,
      branch,
      sessionId: input.sessionId,
      sessionLeafId,
      sessionFileName,
      model: input.model,
      ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
      executionMode: input.executionMode,
      protocolVersion: PROTOCOL_VERSION,
      versions: {
        bridge: input.versions?.bridge ?? BRIDGE_VERSION,
        pi: input.versions?.pi ?? null,
        superpowers: input.versions?.superpowers ?? null,
        companion: input.versions?.companion ?? null,
      },
      artifacts: artifactRefs,
      lineage: input.lineage.slice(-CHECKPOINT_LIMITS.maxLineage),
      committedChanges: headSha !== baseSha,
      trackedChanges: artifacts.some((artifact) => artifact.name === "working.patch"),
      untrackedFiles: status.untracked.length,
      messageCount: input.messageCount,
      pendingQuestion:
        input.pendingQuestion === null
          ? null
          : input.pendingQuestion.slice(0, CHECKPOINT_LIMITS.maxPendingQuestionChars),
      reason: input.reason.slice(0, 128) || "checkpoint",
      createdAt: new Date((input.now ?? Date.now)()).toISOString(),
    };
    return { summary, artifacts };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export interface CheckpointRestoreInput {
  cwd: string;
  sessionDir: string;
  repository: CheckpointRepositoryIdentity;
  baseSha: string;
  model: string | null;
  thinkingLevel?: ThinkingLevel | null;
  executionMode: ExecutionMode;
  versions: Partial<CheckpointVersions>;
  expected: CheckpointSummary;
  artifacts: Record<string, Buffer>;
}

export interface CheckpointRestoreResult {
  sessionFile: string;
  lastEntryId?: string;
  sessionFileName: string;
  sessionId: string | null;
  sessionLeafId: string | null;
  branch: string;
  headSha: string;
  artifactCount: number;
}

function verifyRestoreCompatibility(input: CheckpointRestoreInput): void {
  const expected = input.expected;
  if (
    expected.repository === null ||
    expected.repository.owner.toLowerCase() !== input.repository.owner.toLowerCase() ||
    expected.repository.name.toLowerCase() !== input.repository.name.toLowerCase() ||
    expected.repository.id !== input.repository.id
  ) {
    throw new CheckpointError(
      "Checkpoint repository identity does not match the resume run",
      "CHECKPOINT_REPOSITORY_MISMATCH",
    );
  }
  if (expected.protocolVersion !== PROTOCOL_VERSION) {
    throw new CheckpointError("Checkpoint protocol version is incompatible", "CHECKPOINT_INCOMPATIBLE");
  }
  const currentBridge = input.versions.bridge ?? BRIDGE_VERSION;
  if (expected.versions.bridge !== currentBridge) {
    throw new CheckpointError("Checkpoint bridge version is incompatible", "CHECKPOINT_INCOMPATIBLE");
  }
  if (expected.versions.pi !== null && expected.versions.pi !== (input.versions.pi ?? null)) {
    throw new CheckpointError("Checkpoint Pi version is incompatible", "CHECKPOINT_INCOMPATIBLE");
  }
  if (
    expected.versions.superpowers !== null &&
    expected.versions.superpowers !== (input.versions.superpowers ?? null)
  ) {
    throw new CheckpointError("Checkpoint Superpowers version is incompatible", "CHECKPOINT_INCOMPATIBLE");
  }
  if (
    expected.versions.companion !== null &&
    expected.versions.companion !== (input.versions.companion ?? null)
  ) {
    throw new CheckpointError("Checkpoint companion version is incompatible", "CHECKPOINT_INCOMPATIBLE");
  }
  if (expected.model !== null && expected.model !== input.model) {
    throw new CheckpointError("Checkpoint model does not match the resume run", "CHECKPOINT_INCOMPATIBLE");
  }
  if (
    expected.thinkingLevel !== undefined &&
    expected.thinkingLevel !== null &&
    input.thinkingLevel !== undefined &&
    input.thinkingLevel !== null &&
    expected.thinkingLevel !== input.thinkingLevel
  ) {
    throw new CheckpointError(
      "Checkpoint thinking level does not match the resume run",
      "CHECKPOINT_INCOMPATIBLE",
    );
  }
  if (expected.executionMode !== input.executionMode) {
    throw new CheckpointError(
      "Checkpoint execution mode does not match the resume run",
      "CHECKPOINT_INCOMPATIBLE",
    );
  }
  if (expected.baseSha !== input.baseSha) {
    throw new CheckpointError("Checkpoint base SHA does not match the resume run", "CHECKPOINT_INCOMPATIBLE");
  }
  const branch = expected.branch;
  if (
    branch.length === 0 ||
    branch.length > CHECKPOINT_LIMITS.maxBranchChars ||
    !/^[A-Za-z0-9._/-]+$/.test(branch) ||
    branch.includes("..") ||
    branch.startsWith("/") ||
    branch.endsWith("/")
  ) {
    throw new CheckpointError("Checkpoint branch name is unsafe", "CHECKPOINT_CORRUPT");
  }
  if (expected.sessionFileName !== null && !/^[A-Za-z0-9._-]{1,512}$/.test(expected.sessionFileName)) {
    throw new CheckpointError("Checkpoint session filename is unsafe", "CHECKPOINT_CORRUPT");
  }
  // Verify every manifest artifact exists in the supplied bundle with matching hash/size.
  if (expected.artifacts.length === 0) {
    throw new CheckpointError("Checkpoint has no artifacts", "CHECKPOINT_CORRUPT");
  }
  const expectedNames = new Set<string>();
  let total = 0;
  for (const artifact of expected.artifacts) {
    if (expectedNames.has(artifact.name) || !SAFE_CHECKPOINT_ARTIFACT_NAME.test(artifact.name)) {
      throw new CheckpointError("Checkpoint artifact manifest is invalid", "CHECKPOINT_CORRUPT");
    }
    expectedNames.add(artifact.name);
    const data = input.artifacts[artifact.name];
    if (data === undefined) {
      throw new CheckpointError(`Checkpoint artifact ${artifact.name} is missing`, "CHECKPOINT_CORRUPT");
    }
    if (data.byteLength > CHECKPOINT_LIMITS.maxArtifactBytes) {
      throw new CheckpointError("Checkpoint artifact exceeds the size limit", "CHECKPOINT_LIMIT");
    }
    if (data.byteLength !== artifact.bytes || hashBytes(data) !== artifact.sha256) {
      throw new CheckpointError(`Checkpoint artifact ${artifact.name} failed verification`, "CHECKPOINT_CORRUPT");
    }
    total += data.byteLength;
    if (total > CHECKPOINT_LIMITS.maxTotalBytes) {
      throw new CheckpointError("Checkpoint artifacts exceed the total size limit", "CHECKPOINT_LIMIT");
    }
  }
  for (const providedName of Object.keys(input.artifacts)) {
    if (!expectedNames.has(providedName)) {
      throw new CheckpointError("Checkpoint contains an unexpected artifact", "CHECKPOINT_CORRUPT");
    }
  }
}

export async function restoreCheckpoint(input: CheckpointRestoreInput): Promise<CheckpointRestoreResult> {
  verifyRestoreCompatibility(input);
  const expected = input.expected;
  const cwd = input.cwd;
  if (!statSync(cwd).isDirectory()) {
    throw new CheckpointError("Resume working directory is unavailable", "CHECKPOINT_FAILED");
  }
  await assertRepositoryIdentity(cwd, input.repository);

  const headResult = await execGit(cwd, ["rev-parse", "HEAD"]);
  if (headResult.stdout.trim() !== expected.baseSha) {
    throw new CheckpointError(
      "Resume workspace HEAD does not match the checkpoint base SHA",
      "CHECKPOINT_CONFLICT",
    );
  }
  const status = await execGit(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (status.stdout.length > 0) {
    throw new CheckpointError(
      "Resume workspace has existing changes or untracked paths",
      "CHECKPOINT_CONFLICT",
    );
  }

  const branchCheck = await execGit(cwd, ["check-ref-format", "--branch", expected.branch], {
    allowFailure: true,
  });
  if (branchCheck.stderr.includes("fatal") || branchCheck.stdout.trim() !== expected.branch) {
    throw new CheckpointError("Checkpoint branch name is not a valid Git branch", "CHECKPOINT_CORRUPT");
  }

  const tempDir = mkdtempSync(join(tmpdir(), "aac-restore-"));
  try {
    if (expected.headSha !== expected.baseSha) {
      const bundle = input.artifacts["git.bundle"];
      if (bundle === undefined) {
        throw new CheckpointError("Checkpoint committed changes bundle is missing", "CHECKPOINT_CORRUPT");
      }
      const bundlePath = join(tempDir, "resume.bundle");
      writeFileSync(bundlePath, bundle, { mode: 0o600 });
      const verify = await execGit(cwd, ["bundle", "verify", bundlePath], {
        allowFailure: true,
        timeoutMs: 60_000,
      });
      if (verify.stderr.includes("error") || verify.stderr.includes("not okay") || verify.stderr.includes("does not contain")) {
        throw new CheckpointError("Checkpoint Git bundle verification failed", "CHECKPOINT_CORRUPT");
      }
      const rev = await execGit(
        cwd,
        ["rev-parse", "--verify", "--quiet", `refs/heads/${expected.branch}`],
        { allowFailure: true },
      );
      if (rev.stdout.trim().length > 0) {
        throw new CheckpointError(
          "Resume branch already exists in the workspace",
          "CHECKPOINT_CONFLICT",
        );
      }
      const fetch = await execGit(
        cwd,
        ["fetch", "--no-tags", bundlePath, `HEAD:refs/heads/${expected.branch}`],
        { timeoutMs: 60_000, maxBytes: 4 * 1024 * 1024 },
      );
      void fetch;
      const fetched = await execGit(cwd, ["rev-parse", `refs/heads/${expected.branch}`]);
      if (fetched.stdout.trim() !== expected.headSha) {
        throw new CheckpointError("Restored branch does not match checkpoint head SHA", "CHECKPOINT_CORRUPT");
      }
      await execGit(cwd, ["checkout", "-q", expected.branch]);
    } else {
      const currentBranch = await execGit(cwd, ["symbolic-ref", "--short", "-q", "HEAD"], {
        allowFailure: true,
      });
      if (currentBranch.stdout.trim() !== expected.branch) {
        const rev = await execGit(
          cwd,
          ["rev-parse", "--verify", "--quiet", `refs/heads/${expected.branch}`],
          { allowFailure: true },
        );
        if (rev.stdout.trim().length > 0) {
          throw new CheckpointError(
            "Resume branch already exists in the workspace",
            "CHECKPOINT_CONFLICT",
          );
        }
        await execGit(cwd, ["checkout", "-q", "-b", expected.branch, expected.baseSha]);
      }
    }

    if (input.artifacts["working.patch"] !== undefined) {
      const patchPath = join(tempDir, "working.patch");
      writeFileSync(patchPath, input.artifacts["working.patch"], { mode: 0o600 });
      await execGit(cwd, ["apply", "--binary", "--whitespace=nowarn", patchPath], {
        timeoutMs: 60_000,
        maxBytes: 4 * 1024 * 1024,
      });
    }

    if (input.artifacts["untracked.json"] !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(input.artifacts["untracked.json"].toString("utf8"));
      } catch {
        throw new CheckpointError("Checkpoint untracked archive is malformed", "CHECKPOINT_CORRUPT");
      }
      const files =
        typeof parsed === "object" && parsed !== null && Array.isArray((parsed as Record<string, unknown>).files)
          ? ((parsed as Record<string, unknown>).files as unknown[])
          : null;
      if (files === null || files.length > CHECKPOINT_LIMITS.maxUntrackedFiles) {
        throw new CheckpointError("Checkpoint untracked archive is invalid", "CHECKPOINT_CORRUPT");
      }
      let total = 0;
      const seenPaths = new Set<string>();
      for (const item of files) {
        if (typeof item !== "object" || item === null) {
          throw new CheckpointError("Checkpoint untracked entry is invalid", "CHECKPOINT_CORRUPT");
        }
        const record = item as Record<string, unknown>;
        const path = record.path;
        const bytes = record.bytes;
        const sha256 = record.sha256;
        const dataBase64 = record.dataBase64;
        if (
          typeof path !== "string" ||
          !isSafeRepoRelativePath(path) ||
          seenPaths.has(path) ||
          typeof bytes !== "number" ||
          !Number.isInteger(bytes) ||
          bytes < 0 ||
          bytes > CHECKPOINT_LIMITS.maxUntrackedFileBytes ||
          typeof sha256 !== "string" ||
          !/^[0-9a-f]{64}$/.test(sha256) ||
          typeof dataBase64 !== "string" ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)
        ) {
          throw new CheckpointError("Checkpoint untracked entry is invalid", "CHECKPOINT_CORRUPT");
        }
        seenPaths.add(path);
        const data = Buffer.from(dataBase64, "base64");
        if (data.byteLength !== bytes || hashBytes(data) !== sha256) {
          throw new CheckpointError("Checkpoint untracked entry failed verification", "CHECKPOINT_CORRUPT");
        }
        total += data.byteLength;
        if (total > CHECKPOINT_LIMITS.maxTotalBytes) {
          throw new CheckpointError("Checkpoint untracked entries exceed the size limit", "CHECKPOINT_LIMIT");
        }
        const target = assertNotSymlinkPath(cwd, path);
        try {
          lstatSync(target);
          throw new CheckpointError(
            `Checkpoint untracked path already exists: ${path}`,
            "CHECKPOINT_CONFLICT",
          );
        } catch (error) {
          if (error instanceof CheckpointError) throw error;
          // Expected ENOENT; missing target is safe to create.
        }
        mkdirSync(join(target, ".."), { recursive: true, mode: 0o755 });
        try {
          writeFileSync(target, data, { flag: "wx", mode: 0o644 });
        } catch {
          throw new CheckpointError(
            `Failed to restore untracked file without overwriting: ${path}`,
            "CHECKPOINT_CONFLICT",
          );
        }
      }
    }

    const sessionData = input.artifacts["session.jsonl"];
    if (sessionData === undefined || expected.sessionFileName === null) {
      throw new CheckpointError("Checkpoint session artifact is missing", "CHECKPOINT_CORRUPT");
    }
    const lastEntryId = sessionCursor(sessionData, expected.sessionId);
    mkdirSync(input.sessionDir, { recursive: true, mode: 0o700 });
    const sessionPath = join(input.sessionDir, expected.sessionFileName);
    try {
      lstatSync(sessionPath);
      throw new CheckpointError("Restored session path already exists", "CHECKPOINT_CONFLICT");
    } catch (error) {
      if (error instanceof CheckpointError) throw error;
    }
    try {
      writeFileSync(sessionPath, sessionData, { flag: "wx", mode: 0o600 });
    } catch {
      throw new CheckpointError("Failed to write restored session file", "CHECKPOINT_CONFLICT");
    }
    return {
      sessionFile: sessionPath,
      lastEntryId,
      sessionFileName: expected.sessionFileName,
      sessionId: expected.sessionId,
      sessionLeafId: expected.sessionLeafId,
      branch: expected.branch,
      headSha: expected.headSha,
      artifactCount: expected.artifacts.length,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Creates a simple bounded temp checkpoint bundle used by local tests/adapters. */
export function encodeCheckpointArtifacts(
  artifacts: CheckpointArtifactPayload[],
): Array<{ name: string; data: string }> {
  return artifacts.map((artifact) => ({ name: artifact.name, data: artifact.data.toString("base64") }));
}

/** Decodes an upload/download artifact list with strict bounds and hash verification. */
export function decodeCheckpointArtifacts(
  summary: CheckpointSummary,
  artifacts: Array<{ name: string; data: string }>,
): Record<string, Buffer> {
  const result: Record<string, Buffer> = {};
  const manifest = new Map(summary.artifacts.map((artifact) => [artifact.name, artifact]));
  if (manifest.size !== summary.artifacts.length || artifacts.length !== manifest.size) {
    throw new CheckpointError("Checkpoint artifact manifest does not match payload", "CHECKPOINT_CORRUPT");
  }
  let total = 0;
  for (const artifact of artifacts) {
    if (result[artifact.name] !== undefined || !/^[A-Za-z0-9+/]+={0,2}$/.test(artifact.data)) {
      throw new CheckpointError("Checkpoint artifact payload is invalid", "CHECKPOINT_CORRUPT");
    }
    const data = Buffer.from(artifact.data, "base64");
    const ref = manifest.get(artifact.name);
    if (ref === undefined || data.byteLength !== ref.bytes || hashBytes(data) !== ref.sha256) {
      throw new CheckpointError("Checkpoint artifact failed verification", "CHECKPOINT_CORRUPT");
    }
    total += data.byteLength;
    if (total > CHECKPOINT_LIMITS.maxTotalBytes) {
      throw new CheckpointError("Checkpoint artifacts exceed the total size limit", "CHECKPOINT_LIMIT");
    }
    result[artifact.name] = data;
  }
  return result;
}
