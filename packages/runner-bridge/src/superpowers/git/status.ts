import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ARTIFACT_LIMITS } from "@agent-actions-console/protocol";

export interface GitStatusEntry {
  code: string;
  path: string;
  originalPath?: string;
}

export interface GitStatusCollection {
  available: boolean;
  reason?: string;
  entries: GitStatusEntry[];
  truncated: boolean;
}

export interface GitDiffCollection {
  available: boolean;
  reason?: string;
  content: string;
  bytes: number;
  truncated: boolean;
  binaryDetected: boolean;
  branch: string | null;
  commit: string | null;
  status: GitStatusCollection;
}

export interface GitCollectOptions {
  maxDiffBytes?: number;
  maxDisplayChars?: number;
  timeoutMs?: number;
}

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_EXTERNAL_DIFF: "",
  GIT_PAGER: "cat",
  PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_CONFIG_NOSYSTEM: "1",
};

interface GitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
  truncated: boolean;
}

function runGit(
  cwd: string,
  args: string[],
  options: { timeoutMs?: number; maxBuffer?: number } = {},
): GitExecResult {
  const result = spawnSync("git", ["--no-optional-locks", "-C", cwd, ...args], {
    cwd,
    encoding: "utf8",
    shell: false,
    timeout: options.timeoutMs ?? ARTIFACT_LIMITS.maxGitCommandMs,
    maxBuffer: options.maxBuffer ?? ARTIFACT_LIMITS.maxDiffBytes,
    env: GIT_ENV,
    windowsHide: true,
  });
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
  const truncated = errorCode === "ENOBUFS";
  return {
    ok: result.status === 0 && result.error === undefined,
    stdout,
    stderr,
    ...(result.error !== undefined || result.status !== 0
      ? {
          error:
            errorCode === "ENOBUFS"
              ? "Git output exceeded the byte limit"
              : stderr.trim() || result.error?.message || `git exited ${result.status ?? "null"}`,
        }
      : {}),
    truncated,
  };
}

/**
 * Only operate on a repository whose working-tree root is exactly cwd. This
 * prevents an accidental parent repository (for example the console repo when
 * a fixture is pointed at a subdirectory) from being inspected or mutated.
 */
export function isGitRepositoryRoot(cwd: string): { ok: boolean; reason?: string } {
  if (!existsSync(join(cwd, ".git"))) {
    return { ok: false, reason: "Target directory is not a Git repository root" };
  }
  const result = runGit(cwd, ["rev-parse", "--show-toplevel"], { maxBuffer: 4_096 });
  if (!result.ok) return { ok: false, reason: result.error ?? "Git top-level lookup failed" };
  try {
    const cwdReal = realpathSync(cwd);
    const topReal = realpathSync(result.stdout.trim());
    if (cwdReal !== topReal) {
      return { ok: false, reason: "Target directory is a subdirectory of a Git repository" };
    }
  } catch {
    return { ok: false, reason: "Could not resolve Git repository root" };
  }
  return { ok: true };
}

export function collectGitStatus(
  cwd: string,
  options: GitCollectOptions = {},
): GitStatusCollection {
  const root = isGitRepositoryRoot(cwd);
  if (!root.ok) {
    return {
      available: false,
      ...(root.reason !== undefined ? { reason: root.reason } : {}),
      entries: [],
      truncated: false,
    };
  }
  const result = runGit(
    cwd,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { timeoutMs: options.timeoutMs, maxBuffer: 256 * 1024 },
  );
  if (!result.ok) {
    return {
      available: false,
      ...(result.error !== undefined ? { reason: result.error } : {}),
      entries: [],
      truncated: false,
    };
  }
  const tokens = result.stdout.split("\0");
  const entries: GitStatusEntry[] = [];
  let truncated = result.truncated;
  let index = 0;
  while (index < tokens.length) {
    const record = tokens[index] ?? "";
    index += 1;
    if (record.length < 4) continue;
    const code = record.slice(0, 2);
    const path = record.slice(3);
    if (path.length === 0) continue;
    let originalPath: string | undefined;
    if ((code.includes("R") || code.includes("C")) && index < tokens.length) {
      const maybeOriginal = tokens[index] ?? "";
      if (maybeOriginal.length > 0) {
        originalPath = maybeOriginal;
        index += 1;
      }
    }
    if (entries.length >= ARTIFACT_LIMITS.maxGitStatusEntries) {
      truncated = true;
      break;
    }
    entries.push({
      code,
      path: path.slice(0, ARTIFACT_LIMITS.maxPathChars),
      ...(originalPath !== undefined
        ? { originalPath: originalPath.slice(0, ARTIFACT_LIMITS.maxPathChars) }
        : {}),
    });
  }
  return {
    available: true,
    entries,
    truncated,
  };
}

function readBranchAndCommit(cwd: string): { branch: string | null; commit: string | null } {
  const branchResult = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], { maxBuffer: 4_096 });
  let branch: string | null = null;
  if (branchResult.ok) {
    const raw = branchResult.stdout.trim();
    branch = raw.length > 0 && raw !== "HEAD" ? raw.slice(0, 256) : null;
  }
  const commitResult = runGit(cwd, ["rev-parse", "--verify", "HEAD"], { maxBuffer: 4_096 });
  let commit: string | null = null;
  if (commitResult.ok) {
    const raw = commitResult.stdout.trim();
    if (/^[0-9a-f]{7,64}$/i.test(raw)) commit = raw.toLowerCase().slice(0, 64);
  }
  return { branch, commit };
}

/**
 * Derives bounded diff text using read-only explicit Git commands. Never
 * executes artifact content, never invokes a shell, and never runs checkout,
 * reset, clean, stash, restore, or any write command.
 */
export function collectGitDiff(
  cwd: string,
  options: GitCollectOptions = {},
): GitDiffCollection {
  const root = isGitRepositoryRoot(cwd);
  if (!root.ok) {
    return {
      available: false,
      ...(root.reason !== undefined ? { reason: root.reason } : {}),
      content: "",
      bytes: 0,
      truncated: false,
      binaryDetected: false,
      branch: null,
      commit: null,
      status: { available: false, entries: [], truncated: false },
    };
  }
  const status = collectGitStatus(cwd, options);
  const { branch, commit } = readBranchAndCommit(cwd);
  const timeoutMs = options.timeoutMs ?? ARTIFACT_LIMITS.maxGitCommandMs;
  const maxBytes = options.maxDiffBytes ?? ARTIFACT_LIMITS.maxDiffBytes;
  const maxDisplayChars = options.maxDisplayChars ?? ARTIFACT_LIMITS.maxDiffDisplayChars;

  let diffText = "";
  let bytes = 0;
  let truncated = false;
  let reason: string | undefined;

  if (commit === null) {
    reason = "Repository has no HEAD commit to diff against";
  } else {
    const diff = runGit(
      cwd,
      [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--find-renames",
        "--unified=3",
        "HEAD",
        "--",
      ],
      { timeoutMs, maxBuffer: maxBytes },
    );
    if (!diff.ok && !diff.truncated) {
      reason = diff.error ?? "Git diff failed";
    } else {
      diffText = diff.stdout;
      bytes = Buffer.byteLength(diffText, "utf8");
      truncated = diff.truncated || diffText.length > maxDisplayChars;
    }
  }

  const binaryDetected = /^Binary files .+ differ$/m.test(diffText) || diffText.includes("GIT binary patch");
  let combined = diffText;
  const untracked = status.entries.filter((entry) => entry.code === "??");
  if (untracked.length > 0) {
    const notes = untracked
      .slice(0, ARTIFACT_LIMITS.maxUntrackedEntries)
      .map((entry) => `?? ${entry.path}`);
    combined =
      `${diffText}${diffText.length > 0 ? "\n" : ""}` +
      `# Untracked files (not included in git diff)\n${notes.join("\n")}\n`;
  }
  if (truncated && combined.length > maxDisplayChars) {
    combined = combined.slice(0, maxDisplayChars);
  }
  if (status.truncated) truncated = true;
  if (combined.length > maxDisplayChars) {
    combined = combined.slice(0, maxDisplayChars);
    truncated = true;
  }
  return {
    available: true,
    ...(reason !== undefined ? { reason } : {}),
    content: combined,
    bytes,
    truncated,
    binaryDetected,
    branch,
    commit,
    status,
  };
}

/** Formats a bounded status summary line list for tests/diagnostics. */
export function formatGitStatus(entries: GitStatusEntry[]): string {
  return entries
    .map(
      (entry) =>
        `${entry.code} ${entry.path}${entry.originalPath !== undefined ? ` <- ${entry.originalPath}` : ""}`,
    )
    .join("\n");
}
