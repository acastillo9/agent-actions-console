import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import {
  PUBLICATION_LIMITS,
  publicationBaseBranchName,
  publicationCandidateCanonicalString,
  isProtectedPublicationBranch,
  isProtectedPublicationPath,
  isValidPublicationBranchName,
  normalizePublicationBaseRef,
  type PublicationCandidate,
  type PublicationDiffFile,
  type PublicationDiffStatus,
  type PublicationFailureCode,
} from "@agent-actions-console/protocol";

export class PublicationCaptureError extends Error {
  constructor(
    readonly code: PublicationFailureCode,
    message: string,
  ) {
    super(message);
    this.name = "PublicationCaptureError";
  }
}

export interface PublicationCaptureRepository {
  owner: string;
  name: string;
  id: number;
}

export interface PublicationCaptureInput {
  cwd: string;
  runId: string;
  repository: PublicationCaptureRepository;
  baseRef: string;
  baseSha: string;
  maxBundleBytes?: number;
  maxDiffFiles?: number;
  maxDiffPreviewChars?: number;
  maxCommits?: number;
  maxTreeEntries?: number;
  now?: () => number;
}

export interface PublicationBundle {
  data: Buffer;
  bytes: number;
  sha256: string;
}

export interface CapturedPublicationBundle {
  candidate: PublicationCandidate;
  bundle: PublicationBundle;
}

interface GitResult {
  stdout: string;
  stderr: string;
  bytes: Buffer;
  truncated: boolean;
}

const GIT_READ_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_EXTERNAL_DIFF: "",
  GIT_PAGER: "cat",
  PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  LC_ALL: "C",
};

function execGit(
  cwd: string,
  args: string[],
  options: { maxBytes?: number; timeoutMs?: number; allowFailure?: boolean } = {},
): Promise<GitResult> {
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  return new Promise((resolvePromise, reject) => {
    execFile(
      "git",
      ["--no-optional-locks", "-C", cwd, ...args],
      {
        cwd,
        shell: false,
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: maxBytes + 1_048_576,
        encoding: "buffer",
        env: GIT_READ_ENV,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout));
        const err = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr);
        const errorCode = (error as NodeJS.ErrnoException | undefined)?.code;
        const truncated = errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        if (error && !options.allowFailure && !truncated) {
          const firstLine = err.trim().split("\n")[0] ?? "";
          reject(
            new PublicationCaptureError(
              "candidate_invalid",
              `Git command failed (${args[0] ?? "git"}): ${error.message.split("\n")[0] ?? "error"}${firstLine ? ` (${firstLine.slice(0, 200)})` : ""}`,
            ),
          );
          return;
        }
        resolvePromise({
          stdout: out.toString("utf8"),
          stderr: err,
          bytes: out,
          truncated,
        });
      },
    );
  });
}

function hashBytes(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function publicationCandidateHash(candidate: PublicationCandidate): string {
  return hashBytes(Buffer.from(publicationCandidateCanonicalString(candidate), "utf8"));
}

export function isSafePublicationPath(path: string): boolean {
  if (
    path.length === 0 ||
    path.length > 512 ||
    path.includes("\\") ||
    path.includes("\0") ||
    isAbsolute(path) ||
    /^[A-Za-z]:/.test(path)
  ) {
    return false;
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return false;
  }
  if (segments.some((segment) => segment.toLowerCase() === ".git")) return false;
  return true;
}

function gitRemoteMatches(repoUrl: string, repository: PublicationCaptureRepository): boolean {
  const expected = `${repository.owner}/${repository.name}`.toLowerCase();
  const trimmed = repoUrl.trim().replace(/\.git$/, "");
  const https = /^https:\/\/github\.com\/([^/]+)\/([^/]+)$/i.exec(trimmed);
  if (https) return `${https[1]}/${https[2]}`.toLowerCase() === expected;
  const ssh = /^git@github\.com:([^/]+)\/([^/]+)$/i.exec(trimmed);
  if (ssh) return `${ssh[1]}/${ssh[2]}`.toLowerCase() === expected;
  return false;
}

async function assertRepositoryRootAndOrigin(
  cwd: string,
  repository: PublicationCaptureRepository,
): Promise<void> {
  const top = await execGit(cwd, ["rev-parse", "--show-toplevel"], { maxBytes: 8_192 });
  let topReal: string;
  let cwdReal: string;
  try {
    topReal = realpathSync(top.stdout.trim());
    cwdReal = realpathSync(cwd);
  } catch {
    throw new PublicationCaptureError(
      "candidate_repository_mismatch",
      "Could not resolve repository working tree",
    );
  }
  if (topReal !== cwdReal) {
    throw new PublicationCaptureError(
      "candidate_repository_mismatch",
      "Publication target is not the repository root",
    );
  }
  const remote = await execGit(cwd, ["remote", "get-url", "origin"], {
    allowFailure: true,
    maxBytes: 8_192,
  });
  if (remote.stdout.trim().length === 0 || !gitRemoteMatches(remote.stdout.trim(), repository)) {
    throw new PublicationCaptureError(
      "candidate_repository_mismatch",
      "Git origin remote does not match the registered repository identity",
    );
  }
}

function validateCommitSha(sha: unknown, label: string, code: PublicationFailureCode): string {
  if (typeof sha !== "string" || !/^[0-9a-f]{7,64}$/.test(sha)) {
    throw new PublicationCaptureError(code, `${label} is not a valid lowercase hex commit`);
  }
  return sha;
}

async function assertCommitPresent(cwd: string, sha: string, label: string): Promise<void> {
  const result = await execGit(cwd, ["cat-file", "-e", `${sha}^{commit}`], {
    allowFailure: true,
    maxBytes: 8_192,
  });
  if (result.stderr.trim().length > 0 || result.stdout.length > 0) {
    throw new PublicationCaptureError("candidate_base_invalid", `${label} is not present in the repository`);
  }
}

async function assertValidBranchName(_cwd: string, branch: string): Promise<void> {
  if (!isValidPublicationBranchName(branch)) {
    throw new PublicationCaptureError("candidate_branch_invalid", "Repository branch name is unsafe");
  }
}

async function collectCommittedDiff(
  cwd: string,
  baseSha: string,
  headSha: string,
  options: { maxFiles: number; maxPreviewChars: number },
): Promise<PublicationCandidate["diff"]> {
  const diff = await execGit(
    cwd,
    [
      "diff",
      "--raw",
      "--numstat",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      baseSha,
      headSha,
    ],
    { maxBytes: 8 * 1024 * 1024, timeoutMs: 60_000 },
  );
  const rawTokens = diff.stdout.split("\u0000").filter((token) => token.length > 0);
  const statuses = new Map<string, { status: PublicationDiffStatus; oldMode: string; newMode: string }>();
  const protectedPaths = new Set<string>();
  let index = 0;
  while (index < rawTokens.length && (rawTokens[index] ?? "").startsWith(":")) {
    const meta = rawTokens[index] ?? "";
    index += 1;
    const fields = meta.slice(1).split(" ");
    if (fields.length < 5) {
      throw new PublicationCaptureError("candidate_invalid", "Git diff metadata is malformed");
    }
    const oldMode = fields[0] ?? "";
    const newMode = fields[1] ?? "";
    const rawStatus = (fields[4] ?? "").slice(0, 1).toUpperCase();
    const path = rawTokens[index] ?? "";
    index += 1;
    if (!isSafePublicationPath(path)) {
      throw new PublicationCaptureError(
        "candidate_unsafe_path",
        `Candidate changes an unsafe repository path: ${path.slice(0, 200)}`,
      );
    }
    if (oldMode === "120000" || newMode === "120000") {
      throw new PublicationCaptureError(
        "candidate_symlink",
        `Candidate changes a symbolic link: ${path.slice(0, 200)}`,
      );
    }
    if (oldMode === "160000" || newMode === "160000") {
      throw new PublicationCaptureError(
        "candidate_unsafe_path",
        `Candidate changes a gitlink/submodule entry: ${path.slice(0, 200)}`,
      );
    }
    if (rawStatus !== "A" && rawStatus !== "M" && rawStatus !== "D" && rawStatus !== "T") {
      throw new PublicationCaptureError(
        "candidate_invalid",
        `Candidate diff status ${rawStatus || "unknown"} is not supported`,
      );
    }
    statuses.set(path, { status: rawStatus, oldMode, newMode });
    if (isProtectedPublicationPath(path)) protectedPaths.add(path);
  }
  if (index === 0 && diff.stdout.trim().length > 0) {
    throw new PublicationCaptureError("candidate_invalid", "Git diff metadata is malformed");
  }
  const counts = new Map<string, { additions: number | null; deletions: number | null }>();
  for (; index < rawTokens.length; index += 1) {
    const token = rawTokens[index] ?? "";
    if (token.length === 0) continue;
    const firstTab = token.indexOf("\t");
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (firstTab === -1 || secondTab === -1) {
      throw new PublicationCaptureError("candidate_invalid", "Git numstat output is malformed");
    }
    const addRaw = token.slice(0, firstTab);
    const delRaw = token.slice(firstTab + 1, secondTab);
    const path = token.slice(secondTab + 1);
    counts.set(path, {
      additions: addRaw === "-" ? null : Number(addRaw),
      deletions: delRaw === "-" ? null : Number(delRaw),
    });
  }

  const files: PublicationDiffFile[] = [...statuses.entries()]
    .map(([path, info]) => {
      const count = counts.get(path);
      return {
        path,
        status: info.status,
        additions: count?.additions ?? null,
        deletions: count?.deletions ?? null,
      };
    })
    .sort((left, right) => left.path.localeCompare(right.path) || left.status.localeCompare(right.status));
  if (files.length > options.maxFiles) {
    throw new PublicationCaptureError(
      "candidate_limit",
      `Candidate changes ${files.length} files, exceeding the ${options.maxFiles}-file limit`,
    );
  }
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions ?? 0;
    deletions += file.deletions ?? 0;
    if (additions > 10_000_000 || deletions > 10_000_000) {
      throw new PublicationCaptureError("candidate_limit", "Candidate diff size exceeds limits");
    }
  }
  const previewResult = await execGit(
    cwd,
    [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "--unified=3",
      baseSha,
      headSha,
      "--",
    ],
    { maxBytes: options.maxPreviewChars * 4 + 1_024, timeoutMs: 60_000, allowFailure: true },
  );
  let preview = previewResult.stdout;
  let previewTruncated = previewResult.truncated;
  if (preview.length > options.maxPreviewChars) {
    preview = preview.slice(0, options.maxPreviewChars);
    previewTruncated = true;
  }
  if (previewResult.stderr.trim().length > 0 && preview.length === 0) {
    throw new PublicationCaptureError(
      "candidate_invalid",
      `Git diff preview failed: ${previewResult.stderr.trim().split("\n")[0]?.slice(0, 200) ?? ""}`,
    );
  }
  return {
    files,
    fileCount: files.length,
    additions,
    deletions,
    preview,
    previewTruncated,
  };
}

async function scanHeadTree(
  cwd: string,
  headSha: string,
  maxEntries: number,
  maxBytes: number,
): Promise<void> {
  const tree = await execGit(
    cwd,
    ["ls-tree", "-r", "-z", "--full-tree", headSha],
    { maxBytes, timeoutMs: 60_000 },
  );
  if (tree.truncated) {
    throw new PublicationCaptureError("candidate_limit", "Candidate tree exceeds the publisher limit");
  }
  const tokens = tree.stdout.split("\u0000").filter((token) => token.length > 0);
  if (tokens.length > maxEntries) {
    throw new PublicationCaptureError("candidate_limit", "Candidate tree exceeds the publisher entry limit");
  }
  for (const token of tokens) {
    const tab = token.indexOf("\t");
    if (tab === -1) {
      throw new PublicationCaptureError("candidate_invalid", "Git tree output is malformed");
    }
    const meta = token.slice(0, tab).split(" ");
    const path = token.slice(tab + 1);
    const mode = meta[0] ?? "";
    if (!isSafePublicationPath(path)) {
      throw new PublicationCaptureError(
        "candidate_unsafe_path",
        `Candidate tree contains an unsafe path: ${path.slice(0, 200)}`,
      );
    }
    if (mode === "120000") {
      throw new PublicationCaptureError(
        "candidate_symlink",
        `Candidate tree contains a symbolic link: ${path.slice(0, 200)}`,
      );
    }
    if (mode === "160000") {
      throw new PublicationCaptureError(
        "candidate_unsafe_path",
        `Candidate tree contains a gitlink/submodule: ${path.slice(0, 200)}`,
      );
    }
  }
}

/**
 * Captures a committed publication candidate using only read-only Git
 * inspection. Trusts no agent-provided branch/head strings.
 */
export async function capturePublicationCandidate(
  input: PublicationCaptureInput,
): Promise<PublicationCandidate> {
  if (!input.cwd || !statSync(input.cwd).isDirectory()) {
    throw new PublicationCaptureError("candidate_invalid", "Publication working directory is unavailable");
  }
  const repository = input.repository;
  if (
    !/^[A-Za-z0-9_.-]{1,100}$/.test(repository.owner) ||
    !/^[A-Za-z0-9_.-]{1,100}$/.test(repository.name) ||
    !Number.isInteger(repository.id) ||
    repository.id <= 0
  ) {
    throw new PublicationCaptureError("candidate_repository_mismatch", "Repository identity is invalid");
  }
  await assertRepositoryRootAndOrigin(input.cwd, repository);

  const baseRef = normalizePublicationBaseRef(input.baseRef);
  const baseBranch = publicationBaseBranchName(input.baseRef);
  if (baseRef === null || baseBranch === null) {
    throw new PublicationCaptureError(
      "candidate_base_ref_invalid",
      "Publication requires a branch base ref (not a tag or raw commit SHA)",
    );
  }
  const baseSha = validateCommitSha(input.baseSha, "baseSha", "candidate_base_invalid");
  await assertCommitPresent(input.cwd, baseSha, "baseSha");

  const statusResult = await execGit(
    input.cwd,
    ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"],
    { maxBytes: 4 * 1024 * 1024 },
  );
  let headSha: string | null = null;
  let branch = "";
  let hasStatusEntries = false;
  for (const token of statusResult.stdout.split("\u0000")) {
    if (token.length === 0) continue;
    if (token.startsWith("# branch.oid ")) {
      const value = token.slice("# branch.oid ".length).trim();
      if (/^[0-9a-f]{7,64}$/.test(value)) headSha = value;
      continue;
    }
    if (token.startsWith("# branch.head ")) {
      const value = token.slice("# branch.head ".length).trim();
      branch = value === "(detached)" ? "" : value;
      continue;
    }
    if (token.startsWith("# ")) continue;
    hasStatusEntries = true;
  }
  if (headSha === null) {
    throw new PublicationCaptureError("candidate_invalid", "Repository has no committed HEAD");
  }
  const validatedHead = validateCommitSha(headSha, "headSha", "candidate_invalid");
  if (validatedHead === baseSha) {
    throw new PublicationCaptureError(
      "candidate_no_changes",
      "Candidate branch has no committed changes relative to the base SHA",
    );
  }
  if (branch.length === 0) {
    throw new PublicationCaptureError(
      "candidate_branch_invalid",
      "Publication requires an unambiguous checked-out feature branch (detached HEAD is rejected)",
    );
  }
  await assertValidBranchName(input.cwd, branch);
  if (isProtectedPublicationBranch(branch, baseBranch)) {
    throw new PublicationCaptureError(
      "direct_base_push",
      "Direct publication from the base/protected branch is not allowed; use a feature branch",
    );
  }
  const headShaFinal = validatedHead;

  const ancestor = await execGit(
    input.cwd,
    ["merge-base", "--is-ancestor", baseSha, headShaFinal],
    { allowFailure: true, maxBytes: 8_192 },
  );
  if (ancestor.stderr.trim().length > 0 || ancestor.bytes.byteLength !== 0 || ancestor.stdout.length !== 0) {
    throw new PublicationCaptureError(
      "base_ancestry_failed",
      "Approved base SHA is not an ancestor of the candidate head",
    );
  }

  const maxCommits = Math.min(
    input.maxCommits ?? PUBLICATION_LIMITS.maxCandidateCommits,
    PUBLICATION_LIMITS.maxCandidateCommits,
  );
  const countResult = await execGit(
    input.cwd,
    ["rev-list", "--count", `${baseSha}..${headShaFinal}`],
    { maxBytes: 8_192 },
  );
  const commitCount = Number(countResult.stdout.trim());
  if (!Number.isInteger(commitCount) || commitCount < 1 || commitCount > maxCommits) {
    throw new PublicationCaptureError(
      "candidate_limit",
      `Candidate commit count must be between 1 and ${maxCommits}`,
    );
  }

  const cleanTree = !hasStatusEntries;

  const maxFiles = Math.min(
    input.maxDiffFiles ?? PUBLICATION_LIMITS.maxDiffFiles,
    PUBLICATION_LIMITS.maxDiffFiles,
  );
  const maxPreviewChars = Math.min(
    input.maxDiffPreviewChars ?? PUBLICATION_LIMITS.maxDiffPreviewChars,
    PUBLICATION_LIMITS.maxDiffPreviewChars,
  );
  const maxTreeEntries = Math.min(
    input.maxTreeEntries ?? PUBLICATION_LIMITS.maxBundleTreeEntries,
    PUBLICATION_LIMITS.maxBundleTreeEntries,
  );
  const diff = await collectCommittedDiff(input.cwd, baseSha, headShaFinal, {
    maxFiles,
    maxPreviewChars,
  });
  await scanHeadTree(input.cwd, headShaFinal, maxTreeEntries, 16 * 1024 * 1024);
  const protectedPaths = diff.files
    .map((file) => file.path)
    .filter((path) => isProtectedPublicationPath(path))
    .sort();

  return {
    schemaVersion: 1,
    runId: input.runId,
    repository: { owner: repository.owner, name: repository.name, id: repository.id },
    baseRef,
    baseSha,
    branch,
    headSha: headShaFinal,
    cleanTree,
    protectedPaths,
    diff,
    capturedAt: new Date((input.now ?? Date.now)()).toISOString(),
  };
}

/**
 * Creates a bounded Git bundle containing only the exact feature-branch
 * commits from the approved base..head range. No session JSONL or working-tree
 * leftovers are included.
 */
export async function createPublicationBundle(input: {
  cwd: string;
  candidate: PublicationCandidate;
  maxBundleBytes?: number;
}): Promise<PublicationBundle> {
  const maxBytes = Math.min(
    input.maxBundleBytes ?? PUBLICATION_LIMITS.maxBundleBytes,
    PUBLICATION_LIMITS.maxBundleBytes,
  );
  const candidate = input.candidate;
  if (!isValidPublicationBranchName(candidate.branch)) {
    throw new PublicationCaptureError("candidate_branch_invalid", "Candidate branch is invalid");
  }
  const localBranch = await execGit(
    input.cwd,
    ["rev-parse", "--verify", `refs/heads/${candidate.branch}`],
    { allowFailure: true, maxBytes: 8_192 },
  );
  if (localBranch.stdout.trim() !== candidate.headSha) {
    throw new PublicationCaptureError(
      "candidate_changed",
      "Local feature branch head no longer matches the approved candidate",
    );
  }
  const tempDir = mkdtempSync(join(tmpdir(), "aac-publication-"));
  try {
    const bundlePath = join(tempDir, "candidate.bundle");
    await execGit(
      input.cwd,
      [
        "bundle",
        "create",
        bundlePath,
        `refs/heads/${candidate.branch}`,
        `^${candidate.baseSha}`,
      ],
      { timeoutMs: 60_000, maxBytes: 1_048_576 },
    );
    const stats = lstatSync(bundlePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new PublicationCaptureError("bundle_invalid", "Git bundle is not a regular file");
    }
    if (stats.size > maxBytes) {
      throw new PublicationCaptureError(
        "candidate_too_large",
        `Candidate bundle exceeds the ${maxBytes}-byte limit`,
      );
    }
    if (stats.size === 0) {
      throw new PublicationCaptureError("bundle_invalid", "Candidate bundle is empty");
    }
    const data = readFileSync(bundlePath);
    return { data, bytes: data.byteLength, sha256: hashBytes(data) };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function captureAndBundlePublicationCandidate(
  input: PublicationCaptureInput,
): Promise<CapturedPublicationBundle> {
  const candidate = await capturePublicationCandidate(input);
  if (!candidate.cleanTree) {
    throw new PublicationCaptureError(
      "candidate_dirty_tree",
      "Publication requires a clean worktree with no uncommitted or untracked leftovers",
    );
  }
  if (candidate.protectedPaths.length > 0) {
    throw new PublicationCaptureError(
      "protected_path",
      "Candidate modifies protected workflow paths and requires manual handling",
    );
  }
  if (candidate.diff.fileCount === 0) {
    throw new PublicationCaptureError(
      "candidate_no_changes",
      "Candidate has no committed file changes relative to the base SHA",
    );
  }
  const bundle = await createPublicationBundle({
    cwd: input.cwd,
    candidate,
    ...(input.maxBundleBytes !== undefined ? { maxBundleBytes: input.maxBundleBytes } : {}),
  });
  return { candidate, bundle };
}

export { hashBytes as publicationSha256 };
export { resolve as resolvePublicationPath, sep as publicationPathSeparator };
