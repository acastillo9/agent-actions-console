import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PUBLICATION_LIMITS,
  buildPublicationPrTemplate,
  isProtectedPublicationBranch,
  isProtectedPublicationPath,
  isSafeRepoRelativePath,
  isValidPublicationBranchName,
  normalizePublicationBaseRef,
  publicationBaseBranchName,
  publicationCandidateCanonicalString,
  publicationDiffBaseSha,
  type PublicationCandidate,
  type PublicationDiffFile,
  type PublicationDiffStatus,
} from "@agent-actions-console/protocol";
import { findAllowedRepository } from "../auth/policy.js";
import type { ControlPlaneConfig } from "../config.js";
import type { EncryptedArtifactStore } from "../artifacts/store.js";
import type { Redactor } from "../redaction.js";
import { PublicationError, publicationError } from "./errors.js";
import type {
  PublicationArtifactRecord,
  PublicationRepositoryIdentity,
  PublicationRequestRecord,
} from "./repository.js";
import type {
  PublisherGitHubClient,
  PublisherPullRequest,
  PublisherRepositoryInfo,
} from "./github.js";

const HEX_SHA_40 = /^[0-9a-f]{40}$/;

function isValidHexSha(value: string): boolean {
  return HEX_SHA_40.test(value);
}

export interface PublisherGitContext {
  rootDir: string;
  homeDir: string;
  hooksDir: string;
  xdgDir: string;
  globalConfigPath: string;
  gitDir: string;
  askpassPath: string | null;
  token: string | null;
  expectedPush?: string;
}

interface GitResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

const GIT_PATH = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
// Executable helper is baked into the image/repository; /tmp stays noexec in
// production so Git can never execute an askpass script written there.
const PUBLISHER_ASKPASS_PATH = fileURLToPath(
  new URL("../../scripts/publisher-askpass.sh", import.meta.url),
);

const PUBLISHER_HOOKS = fileURLToPath(new URL("../../scripts/publisher-hooks/", import.meta.url));

function remoteHeadAdvanced(): PublicationError {
  return publicationError("remote_head_advanced", "Verified pull request branch is missing or has moved");
}

function hashBytes(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function candidateHashOf(candidate: PublicationCandidate): string {
  return hashBytes(Buffer.from(publicationCandidateCanonicalString(candidate), "utf8"));
}

function isSafeGitPath(path: string): boolean {
  return isSafeRepoRelativePath(path) && !path.split("/").some((part) => part.toLowerCase() === ".git");
}

export interface FixedPublisherDeps {
  config: ControlPlaneConfig;
  store: EncryptedArtifactStore;
  github: PublisherGitHubClient;
  redactor: Redactor;
  remoteUrlFor?: (repository: PublicationRepositoryIdentity) => string;
  now?: () => number;
}

export class FixedPublisher {
  private readonly now: () => number;

  constructor(private readonly deps: FixedPublisherDeps) {
    this.now = deps.now ?? Date.now;
  }

  private remoteUrlFor(repository: PublicationRepositoryIdentity): string {
    if (this.deps.remoteUrlFor !== undefined) {
      return this.deps.remoteUrlFor(repository);
    }
    return `https://github.com/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}.git`;
  }

  private redact(text: string, token: string | null): string {
    let out = this.deps.redactor.redactText(text).slice(0, 1_000);
    if (token !== null && token.length > 0) {
      out = out.split(token).join("[REDACTED]");
    }
    return out;
  }

  async resolveRepositoryAccess(
    record: PublicationRequestRecord,
  ): Promise<{ token: string; remoteUrl: string; info: PublisherRepositoryInfo }> {
    const allowed = findAllowedRepository(
      this.deps.config,
      record.repository.owner,
      record.repository.name,
    );
    if (
      allowed === null ||
      (allowed.id !== undefined && allowed.id !== record.repository.id)
    ) {
      throw publicationError(
        "candidate_repository_mismatch",
        "Publication repository is not allowlisted with the expected immutable id",
      );
    }
    const { token, info } = await this.deps.github.getRepositoryInfo(
      record.repository.owner,
      record.repository.name,
    );
    if (
      info.id !== record.repository.id ||
      info.owner.toLowerCase() !== record.repository.owner.toLowerCase() ||
      info.name.toLowerCase() !== record.repository.name.toLowerCase() ||
      info.fullName.toLowerCase() !==
        `${record.repository.owner}/${record.repository.name}`.toLowerCase() ||
      info.fork
    ) {
      throw publicationError(
        "candidate_repository_mismatch",
        "Publisher repository identity does not match the approved candidate repository",
      );
    }
    return {
      token,
      remoteUrl: this.remoteUrlFor(record.repository),
      info,
    };
  }

  private createTempContext(token: string | null, remoteUrl: string): PublisherGitContext {
    const baseRoot = this.deps.config.publisherTempDir ?? tmpdir();
    mkdirSync(baseRoot, { recursive: true, mode: 0o700 });
    const rootDir = mkdtempSync(join(baseRoot, "aac-publish-"));
    const homeDir = join(rootDir, "home");
    const hooksDir = join(rootDir, "hooks");
    const xdgDir = join(rootDir, "xdg");
    const gitDir = join(rootDir, "repo.git");
    mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
    mkdirSync(xdgDir, { recursive: true, mode: 0o700 });
    const globalConfigPath = join(rootDir, "gitconfig");
    writeFileSync(globalConfigPath, "", { mode: 0o600 });
    let askpassPath: string | null = null;
    let effectiveToken: string | null = null;
    if (/^https:\/\//i.test(remoteUrl) && token !== null && token.length > 0) {
      askpassPath = PUBLISHER_ASKPASS_PATH;
      effectiveToken = token;
    }
    return {
      rootDir,
      homeDir,
      hooksDir,
      xdgDir,
      globalConfigPath,
      gitDir,
      askpassPath,
      token: effectiveToken,
    };
  }

  private cleanupContext(ctx: PublisherGitContext): void {
    rmSync(ctx.rootDir, { recursive: true, force: true });
  }

  private gitEnv(ctx: PublisherGitContext): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      PATH: GIT_PATH,
      HOME: ctx.homeDir,
      TMPDIR: ctx.rootDir,
      XDG_CONFIG_HOME: ctx.xdgDir,
      LANG: "C",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: ctx.globalConfigPath,
      GIT_ATTR_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_EXTERNAL_DIFF: "",
      GIT_PAGER: "cat",
      PAGER: "cat",
      GIT_MERGE_AUTOEDIT: "no",
    };
    if (ctx.expectedPush !== undefined) env.AAC_EXPECTED_PUSH = ctx.expectedPush;
    if (ctx.askpassPath !== null) env.GIT_ASKPASS = ctx.askpassPath;
    if (ctx.token !== null) env.AAC_PUBLISHER_TOKEN = ctx.token;
    return env;
  }

  private gitConfigArgs(ctx: PublisherGitContext): string[] {
    return [
      "-c",
      `core.hooksPath=${ctx.hooksDir}`,
      "-c",
      "core.fsmonitor=false",
      "-c",
      "credential.helper=",
      "-c",
      "submodule.recurse=false",
      "-c",
      "fetch.recurseSubmodules=false",
    ];
  }

  private runGit(
    ctx: PublisherGitContext,
    args: string[],
    options: { cwd?: string; maxBytes?: number; timeoutMs?: number; allowFailure?: boolean } = {},
  ): Promise<GitResult> {
    const maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
    const timeoutMs = options.timeoutMs ?? this.deps.config.publisherTimeoutMs;
    return new Promise((resolve) => {
      execFile(
        "git",
        [...this.gitConfigArgs(ctx), ...args],
        {
          cwd: options.cwd ?? ctx.rootDir,
          env: this.gitEnv(ctx),
          shell: false,
          timeout: timeoutMs,
          maxBuffer: maxBytes + 1_048_576,
          encoding: "buffer",
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout));
          const err = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr);
          const errorCode = (error as NodeJS.ErrnoException | undefined)?.code;
          const truncated = errorCode === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
          const timedOut = errorCode === "ETIMEDOUT" || (error as { killed?: boolean } | null)?.killed === true;
          const result: GitResult = {
            ok: error === null && !truncated,
            code: (error as { code?: number | string } | null)?.code as number | null,
            stdout: out.toString("utf8"),
            stderr: timedOut ? `${err}\n(timeout)` : err,
            truncated,
          };
          resolve(result);
        },
      );
    });
  }

  private gitFailureDetail(result: GitResult, token: string | null): string {
    const line = result.stderr.trim().split("\n")[0] ?? "";
    return this.redact(line || `git exited ${String(result.code ?? "unknown")}`, token);
  }

  private async queryRemoteBranch(
    ctx: PublisherGitContext,
    remoteUrl: string,
    branch: string,
    token: string | null,
  ): Promise<string | null> {
    const result = await this.runGit(
      ctx,
      ["ls-remote", remoteUrl, `refs/heads/${branch}`],
      { timeoutMs: this.deps.config.publisherTimeoutMs, allowFailure: true, maxBytes: 512 * 1024 },
    );
    if (!result.ok) {
      throw publicationError(
        "remote_unavailable",
        `Remote branch lookup failed: ${this.gitFailureDetail(result, token)}`,
        true,
      );
    }
    const lines = result.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    let matched: string | null = null;
    for (const line of lines) {
      const parts = line.split(/\s+/);
      const sha = parts[0] ?? "";
      const ref = parts[1] ?? "";
      if (ref !== `refs/heads/${branch}`) {
        throw publicationError(
          "remote_conflict",
          "Remote lookup returned an unexpected reference for the publication branch",
        );
      }
      if (!/^[0-9a-f]{7,64}$/.test(sha)) {
        throw publicationError("remote_unavailable", "Remote branch lookup returned an invalid commit", true);
      }
      if (matched !== null && matched !== sha) {
        throw publicationError("remote_conflict", "Remote branch lookup returned conflicting commits");
      }
      matched = sha;
    }
    return matched;
  }

  private async fetchBase(
    ctx: PublisherGitContext,
    remoteUrl: string,
    candidate: PublicationCandidate,
    token: string | null,
  ): Promise<void> {
    const tryFetch = async (refspec: string): Promise<boolean> => {
      const fetch = await this.runGit(
        ctx,
        [
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          remoteUrl,
          refspec,
        ],
        { cwd: ctx.gitDir, timeoutMs: this.deps.config.publisherTimeoutMs, allowFailure: true },
      );
      return fetch.ok;
    };
    const base = publicationDiffBaseSha(candidate);
    let fetched = await tryFetch(base);
    if (!fetched) {
      const ref = candidate.followup ? `refs/heads/${candidate.branch}` : candidate.baseRef;
      fetched = await tryFetch(`+${ref}:refs/aac/base`);
    }
    if (!fetched) {
      throw publicationError(
        "base_unavailable",
        "Approved base commit could not be fetched from the remote repository",
        false,
      );
    }
    const present = await this.runGit(
      ctx,
      ["cat-file", "-e", `${base}^{commit}`],
      { cwd: ctx.gitDir, allowFailure: true, maxBytes: 8_192 },
    );
    if (!present.ok) {
      throw publicationError(
        "base_unavailable",
        "Fetched remote does not contain the approved base commit",
        false,
      );
    }
    void token;
  }

  private async collectBundleDiff(
    ctx: PublisherGitContext,
    candidate: PublicationCandidate,
    token: string | null,
  ): Promise<PublicationCandidate["diff"]> {
    const raw = await this.runGit(
      ctx,
      [
        "diff",
        "--raw",
        "-z",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        publicationDiffBaseSha(candidate),
        candidate.headSha,
      ],
      { cwd: ctx.gitDir, maxBytes: 8 * 1024 * 1024 },
    );
    if (!raw.ok) {
      throw publicationError(
        "bundle_invalid",
        `Bundle diff inspection failed: ${this.gitFailureDetail(raw, token)}`,
      );
    }
    const tokens = raw.stdout.split("\u0000").filter((token) => token.length > 0);
    const statuses = new Map<string, { status: PublicationDiffStatus; oldMode: string; newMode: string }>();
    let index = 0;
    while (index < tokens.length) {
      const meta = tokens[index] ?? "";
      index += 1;
      if (!meta.startsWith(":")) {
        throw publicationError("bundle_invalid", "Bundle diff metadata is malformed");
      }
      const fields = meta.slice(1).split(" ");
      if (fields.length < 5) {
        throw publicationError("bundle_invalid", "Bundle diff metadata is malformed");
      }
      const oldMode = fields[0] ?? "";
      const newMode = fields[1] ?? "";
      const rawStatus = (fields[4] ?? "").slice(0, 1).toUpperCase();
      const path = tokens[index] ?? "";
      index += 1;
      if (!isSafeGitPath(path)) {
        throw publicationError(
          "candidate_unsafe_path",
          `Candidate bundle changes an unsafe path: ${path.slice(0, 200)}`,
        );
      }
      if (oldMode === "120000" || newMode === "120000") {
        throw publicationError("candidate_symlink", "Candidate bundle changes a symbolic link");
      }
      if (oldMode === "160000" || newMode === "160000") {
        throw publicationError("candidate_unsafe_path", "Candidate bundle changes a submodule/gitlink");
      }
      if (rawStatus !== "A" && rawStatus !== "M" && rawStatus !== "D" && rawStatus !== "T") {
        throw publicationError("bundle_invalid", `Unsupported candidate diff status: ${rawStatus}`);
      }
      statuses.set(path, { status: rawStatus, oldMode, newMode });
    }
    const numstat = await this.runGit(
      ctx,
      [
        "diff",
        "--numstat",
        "-z",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        publicationDiffBaseSha(candidate),
        candidate.headSha,
      ],
      { cwd: ctx.gitDir, maxBytes: 8 * 1024 * 1024 },
    );
    if (!numstat.ok) {
      throw publicationError(
        "bundle_invalid",
        `Bundle numstat inspection failed: ${this.gitFailureDetail(numstat, token)}`,
      );
    }
    const counts = new Map<string, { additions: number | null; deletions: number | null }>();
    for (const entry of numstat.stdout.split("\u0000")) {
      if (entry.length === 0) continue;
      const first = entry.indexOf("\t");
      const second = entry.indexOf("\t", first + 1);
      if (first === -1 || second === -1) {
        throw publicationError("bundle_invalid", "Bundle numstat output is malformed");
      }
      const addRaw = entry.slice(0, first);
      const delRaw = entry.slice(first + 1, second);
      const path = entry.slice(second + 1);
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
      .sort(
        (left, right) =>
          left.path.localeCompare(right.path) || left.status.localeCompare(right.status),
      );
    if (files.length > PUBLICATION_LIMITS.maxDiffFiles) {
      throw publicationError("candidate_limit", "Candidate bundle changes too many files");
    }
    let additions = 0;
    let deletions = 0;
    for (const file of files) {
      additions += file.additions ?? 0;
      deletions += file.deletions ?? 0;
    }
    return {
      files,
      fileCount: files.length,
      additions,
      deletions,
      preview: "",
      previewTruncated: false,
    };
  }

  private async verifyTree(
    ctx: PublisherGitContext,
    headSha: string,
    token: string | null,
  ): Promise<void> {
    const tree = await this.runGit(
      ctx,
      ["ls-tree", "-r", "-z", "--full-tree", headSha],
      { cwd: ctx.gitDir, maxBytes: 16 * 1024 * 1024 },
    );
    if (!tree.ok) {
      throw publicationError(
        "bundle_invalid",
        `Candidate tree inspection failed: ${this.gitFailureDetail(tree, token)}`,
      );
    }
    const entries = tree.stdout.split("\u0000").filter((entry) => entry.length > 0);
    if (entries.length > PUBLICATION_LIMITS.maxBundleTreeEntries) {
      throw publicationError("candidate_limit", "Candidate tree exceeds the publisher entry limit");
    }
    for (const entry of entries) {
      const tab = entry.indexOf("\t");
      if (tab === -1) throw publicationError("bundle_invalid", "Candidate tree output is malformed");
      const mode = (entry.slice(0, tab).split(" ")[0] ?? "").trim();
      const path = entry.slice(tab + 1);
      if (!isSafeGitPath(path)) {
        throw publicationError("candidate_unsafe_path", "Candidate tree contains an unsafe path");
      }
      if (mode === "120000") {
        throw publicationError("candidate_symlink", "Candidate tree contains a symbolic link");
      }
      if (mode === "160000") {
        throw publicationError("candidate_unsafe_path", "Candidate tree contains a submodule/gitlink");
      }
    }
  }

  private assertBranchPolicy(candidate: PublicationCandidate): void {
    const normalizedBaseRef = normalizePublicationBaseRef(candidate.baseRef);
    const baseBranch = publicationBaseBranchName(candidate.baseRef);
    if (normalizedBaseRef !== candidate.baseRef || baseBranch === null) {
      throw publicationError("candidate_base_ref_invalid", "Candidate base ref is not a valid branch ref");
    }
    if (!isValidPublicationBranchName(candidate.branch)) {
      throw publicationError("candidate_branch_invalid", "Candidate branch name is invalid");
    }
    if (isProtectedPublicationBranch(candidate.branch, baseBranch)) {
      throw publicationError(
        "direct_base_push",
        "Direct publication from the base/protected branch is not allowed",
      );
    }
  }

  private async validateBundleContents(
    ctx: PublisherGitContext,
    record: PublicationRequestRecord,
    artifact: PublicationArtifactRecord,
    token: string | null,
  ): Promise<PublicationCandidate> {
    const candidate = record.candidate;
    if (candidate === null || record.candidateHash === null) {
      throw publicationError("candidate_invalid", "Publication request has no approved candidate");
    }
    let storedBytes: Buffer | null;
    try {
      storedBytes = await this.deps.store.get(artifact.storageKey);
    } catch {
      throw publicationError("bundle_corrupt", "Stored publication bundle failed authentication/decryption");
    }
    if (storedBytes === null) {
      throw publicationError("bundle_missing", "Stored publication bundle is missing");
    }
    if (
      storedBytes.byteLength !== artifact.bytes ||
      hashBytes(storedBytes) !== artifact.sha256 ||
      storedBytes.byteLength > PUBLICATION_LIMITS.maxBundleBytes
    ) {
      throw publicationError("bundle_corrupt", "Stored publication bundle failed integrity verification");
    }
    this.assertBranchPolicy(candidate);
    if (
      candidate.runId !== record.runId ||
      normalizePublicationBaseRef(candidate.baseRef) !== record.baseRef ||
      candidate.baseSha !== record.baseSha ||
      candidate.branch !== record.branch ||
      candidate.headSha !== record.headSha ||
      candidate.repository.owner !== record.repository.owner ||
      candidate.repository.name !== record.repository.name ||
      candidate.repository.id !== record.repository.id ||
      candidateHashOf(candidate) !== record.candidateHash
    ) {
      throw publicationError("candidate_changed", "Approved candidate metadata is inconsistent");
    }
    if (candidate.cleanTree !== true) {
      throw publicationError("candidate_dirty_tree", "Approved candidate did not have a clean worktree");
    }
    const protectedPaths = candidate.diff.files
      .map((file) => file.path)
      .filter((path) => isProtectedPublicationPath(path))
      .sort();
    if (protectedPaths.length > 0 || candidate.protectedPaths.length > 0) {
      throw publicationError(
        "protected_path",
        "Candidate modifies protected workflow paths; manual handling is required",
      );
    }

    const bundlePath = join(ctx.rootDir, "candidate.bundle");
    writeFileSync(bundlePath, storedBytes, { mode: 0o600 });
    const init = await this.runGit(ctx, ["init", "--bare", "--quiet", ctx.gitDir], {
      timeoutMs: this.deps.config.publisherTimeoutMs,
    });
    if (!init.ok) {
      throw publicationError(
        "internal_error",
        `Publisher temporary Git repository setup failed: ${this.gitFailureDetail(init, token)}`,
        true,
      );
    }
    await this.fetchBase(ctx, this.remoteUrlFor(record.repository), candidate, token);

    const verify = await this.runGit(ctx, ["bundle", "verify", bundlePath], {
      cwd: ctx.gitDir,
      allowFailure: true,
    });
    if (
      !verify.ok ||
      /error|not okay|does not contain/i.test(verify.stderr)
    ) {
      throw publicationError(
        "bundle_invalid",
        `Git bundle verification failed: ${this.gitFailureDetail(verify, token)}`,
      );
    }
    const heads = await this.runGit(ctx, ["bundle", "list-heads", bundlePath], {
      cwd: ctx.gitDir,
      maxBytes: 1_048_576,
    });
    if (!heads.ok) {
      throw publicationError("bundle_invalid", "Could not list Git bundle heads");
    }
    const headLines = heads.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (headLines.length !== 1) {
      throw publicationError("bundle_invalid", "Candidate bundle must contain exactly one head reference");
    }
    const firstHead = headLines[0] ?? "";
    const headParts = firstHead.split(/\s+/);
    if (
      headParts[0] !== candidate.headSha ||
      headParts[1] !== `refs/heads/${candidate.branch}`
    ) {
      throw publicationError(
        "bundle_invalid",
        "Candidate bundle head reference does not match the approved branch/head",
      );
    }
    const fetchBundle = await this.runGit(
      ctx,
      [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        bundlePath,
        `+refs/heads/${candidate.branch}:refs/aac/candidate`,
      ],
      { cwd: ctx.gitDir, allowFailure: true },
    );
    if (!fetchBundle.ok) {
      throw publicationError(
        "bundle_invalid",
        `Candidate bundle could not be loaded: ${this.gitFailureDetail(fetchBundle, token)}`,
      );
    }
    const resolved = await this.runGit(
      ctx,
      ["rev-parse", "--verify", "refs/aac/candidate^{commit}"],
      { cwd: ctx.gitDir, allowFailure: true, maxBytes: 8_192 },
    );
    if (!resolved.ok || resolved.stdout.trim() !== candidate.headSha) {
      throw publicationError("bundle_invalid", "Candidate bundle landed at an unexpected commit");
    }
    const diffBase = publicationDiffBaseSha(candidate);
    if (candidate.followup) {
      const original = await this.runGit(ctx, ["merge-base", "--is-ancestor", candidate.baseSha, diffBase], {
        cwd: ctx.gitDir, maxBytes: 8_192,
      });
      if (!original.ok || diffBase === candidate.headSha) {
        throw publicationError("base_ancestry_failed", "Update must advance the verified head on its original base");
      }
    }
    const ancestry = await this.runGit(
      ctx,
      ["merge-base", "--is-ancestor", diffBase, candidate.headSha],
      { cwd: ctx.gitDir, allowFailure: true, maxBytes: 8_192 },
    );
    if (!ancestry.ok) {
      throw publicationError(
        "base_ancestry_failed",
        "Approved base SHA is not an ancestor of the bundle head commit",
      );
    }
    const countResult = await this.runGit(
      ctx,
      ["rev-list", "--count", `${diffBase}..${candidate.headSha}`],
      { cwd: ctx.gitDir, maxBytes: 8_192 },
    );
    const commitCount = Number(countResult.stdout.trim());
    if (
      !countResult.ok ||
      !Number.isInteger(commitCount) ||
      commitCount < 1 ||
      commitCount > PUBLICATION_LIMITS.maxCandidateCommits
    ) {
      throw publicationError("candidate_limit", "Candidate bundle commit count exceeds limits");
    }
    await this.verifyTree(ctx, candidate.headSha, token);
    const bundleDiff = await this.collectBundleDiff(ctx, candidate, token);
    const expectedFiles = [...candidate.diff.files].sort(
      (left, right) =>
        left.path.localeCompare(right.path) || left.status.localeCompare(right.status),
    );
    const actualFiles = [...bundleDiff.files].sort(
      (left, right) =>
        left.path.localeCompare(right.path) || left.status.localeCompare(right.status),
    );
    if (
      JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles) ||
      bundleDiff.additions !== candidate.diff.additions ||
      bundleDiff.deletions !== candidate.diff.deletions ||
      bundleDiff.fileCount !== candidate.diff.fileCount
    ) {
      throw publicationError(
        "candidate_changed",
        "Bundle contents do not match the approved candidate diff manifest",
      );
    }
    const recomputed: PublicationCandidate = {
      ...candidate,
      diff: bundleDiff,
      protectedPaths,
    };
    if (candidateHashOf(recomputed) !== record.candidateHash) {
      throw publicationError(
        "candidate_changed",
        "Bundle candidate hash does not match the approved candidate hash",
      );
    }
    return candidate;
  }

  async revalidateBundle(
    record: PublicationRequestRecord,
    artifact: PublicationArtifactRecord,
    token: string,
  ): Promise<void> {
    const ctx = this.createTempContext(token, this.remoteUrlFor(record.repository));
    try {
      await this.validateBundleContents(ctx, record, artifact, token);
    } finally {
      this.cleanupContext(ctx);
    }
  }

  private async guardedFastForward(
    ctx: PublisherGitContext,
    remoteUrl: string,
    candidate: PublicationCandidate,
    priorHeadSha: string,
    onBeforePush: () => Promise<void>,
  ): Promise<void> {
    const hook = join(PUBLISHER_HOOKS, "pre-push");
    try {
      // Git silently skips non-executable hooks. Never fall back to an unguarded update.
      if (!lstatSync(hook).isFile()) throw new Error();
      accessSync(hook, constants.X_OK);
    } catch {
      throw publicationError("push_failed", "Trusted publisher pre-push guard unavailable");
    }
    const ref = `refs/heads/${candidate.branch}`;
    const guarded = {
      ...ctx, hooksDir: PUBLISHER_HOOKS,
      expectedPush: `refs/aac/candidate ${candidate.headSha} ${ref} ${priorHeadSha}`,
    };
    // Persist the in-flight state only after every preflight check succeeded.
    await onBeforePush();
    const push = await this.runGit(guarded, [
      "push", "--porcelain", remoteUrl, `refs/aac/candidate:${ref}`,
    ], { cwd: ctx.gitDir });
    // A definitive refusal is not an uncertain write, even if someone else
    // advanced the ref to our candidate. Check it before a fallible remote read.
    if (push.stderr.includes("AAC_UNEXPECTED_REF") || /^=\t/m.test(push.stdout) ||
        /^!\t[^\t\n]+\t\[(?:remote )?rejected\]/m.test(push.stdout)) {
      throw remoteHeadAdvanced();
    }
    const after = await this.queryRemoteBranch(ctx, remoteUrl, candidate.branch, ctx.token);
    if (push.ok && after === candidate.headSha && push.stdout.includes(` \trefs/aac/candidate:${ref}\t`)) return;
    if (!push.ok && after === candidate.headSha) {
      throw publicationError("push_failed", "Push acknowledgement lost; recheck the approved head", true);
    }
    if (push.ok || after !== priorHeadSha) throw remoteHeadAdvanced();
    throw publicationError("push_failed", "Guarded fast-forward failed; prior head unchanged", false);
  }

  /**
   * Validates the stored bundle without executing repository code and pushes
   * only the exact deterministic feature ref (no force/tags/delete/base push).
   * Updates may write only before the first push. Recovery uses read-only verification.
   */
  async validateAndPush(
    record: PublicationRequestRecord,
    artifact: PublicationArtifactRecord,
    token: string,
    options: { onBeforePush: () => Promise<void>; priorPrUrl?: string },
  ): Promise<void> {
    const remoteUrl = this.remoteUrlFor(record.repository);
    const ctx = this.createTempContext(token, remoteUrl);
    try {
      const target = record.candidate?.followup;
      if (target) {
        if (record.state !== "uploading" || !options.priorPrUrl) {
          throw publicationError("approval_mismatch", "PR update is not authorized for a new push");
        }
        const existing = await this.queryRemoteBranch(ctx, remoteUrl, target.branch, token);
        if (existing !== target.priorHeadSha) throw remoteHeadAdvanced();
        let candidate: PublicationCandidate;
        try {
          candidate = await this.validateBundleContents(ctx, record, artifact, token);
          await this.verifyPullRequest(record, target.prNumber, token, options.priorPrUrl, existing);
        } catch (error) {
          // A deletion can also surface as a failed fetch or a GitHub 404.
          if (await this.queryRemoteBranch(ctx, remoteUrl, target.branch, token) !== existing) {
            throw remoteHeadAdvanced();
          }
          throw error;
        }
        if (await this.queryRemoteBranch(ctx, remoteUrl, candidate.branch, token) !== existing) {
          throw remoteHeadAdvanced();
        }
        await this.guardedFastForward(ctx, remoteUrl, candidate, target.priorHeadSha, options.onBeforePush);
        return;
      }
      if (options.priorPrUrl !== undefined) throw publicationError("candidate_changed", "Missing PR update target");
      const candidate = await this.validateBundleContents(ctx, record, artifact, token);
      const existing = await this.queryRemoteBranch(ctx, remoteUrl, candidate.branch, token);
      if (existing !== null) {
        if (existing === candidate.headSha) {
          await options.onBeforePush();
          return;
        }
        throw publicationError(
          "remote_conflict",
          "Remote publication branch already exists at a different head commit",
        );
      }
      await options.onBeforePush();
      // Re-check right before pushing to minimize race (non-force push still protects).
      const prePush = await this.queryRemoteBranch(ctx, remoteUrl, candidate.branch, token);
      if (prePush !== null) {
        if (prePush === candidate.headSha) return;
        throw publicationError(
          "remote_conflict",
          "Remote publication branch was created concurrently at a different head",
        );
      }
      const push = await this.runGit(
        ctx,
        [
          "push",
          "--no-verify",
          "--porcelain",
          remoteUrl,
          `refs/aac/candidate:refs/heads/${candidate.branch}`,
        ],
        { cwd: ctx.gitDir, timeoutMs: this.deps.config.publisherTimeoutMs, allowFailure: true },
      );
      const after = await this.queryRemoteBranch(ctx, remoteUrl, candidate.branch, token);
      if (after === candidate.headSha) return;
      if (after !== null) {
        throw publicationError(
          "remote_conflict",
          "Remote publication branch head does not match the approved candidate",
        );
      }
      throw publicationError(
        "push_failed",
        `Publisher push failed${push.ok ? " and branch is missing" : `: ${this.gitFailureDetail(push, token)}`}`,
        true,
      );
    } finally {
      this.cleanupContext(ctx);
    }
  }

  async ensurePushedOrRecover(
    record: PublicationRequestRecord,
    artifact: PublicationArtifactRecord,
    token: string,
    options: { onBeforePush: () => Promise<void> },
  ): Promise<void> {
    const remoteUrl = this.remoteUrlFor(record.repository);
    const ctx = this.createTempContext(token, remoteUrl);
    try {
      const candidate = record.candidate;
      if (candidate === null) {
        throw publicationError("candidate_invalid", "Publication request has no approved candidate");
      }
      if (candidate.followup) throw publicationError("candidate_invalid", "PR updates require the guarded publisher");
      const existing = await this.queryRemoteBranch(ctx, remoteUrl, candidate.branch, token);
      if (existing === candidate.headSha) return;
      if (existing !== null) {
        throw publicationError(
          "remote_conflict",
          "Remote publication branch already exists at a different head commit",
        );
      }
    } finally {
      this.cleanupContext(ctx);
    }
    await this.validateAndPush(record, artifact, token, options);
  }

  async queryRemoteBranchForRequest(
    record: PublicationRequestRecord,
    token: string,
  ): Promise<string | null> {
    const candidate = record.candidate;
    if (candidate === null) {
      throw publicationError("candidate_invalid", "Publication request has no approved candidate");
    }
    const remoteUrl = this.remoteUrlFor(record.repository);
    const ctx = this.createTempContext(token, remoteUrl);
    try {
      return await this.queryRemoteBranch(ctx, remoteUrl, candidate.branch, token);
    } finally {
      this.cleanupContext(ctx);
    }
  }

  private isValidPrUrl(url: string, repository: PublicationRepositoryIdentity, number: number): boolean {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return false;
    }
    if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
      return false;
    }
    if (parsed.search !== "" || parsed.hash !== "") return false;
    const expectedPath = `/${repository.owner}/${repository.name}/pull/${number}`.toLowerCase();
    const pathname = parsed.pathname.replace(/\/$/, "").toLowerCase();
    return pathname === expectedPath;
  }

  private exactPrMatch(
    pr: PublisherPullRequest,
    candidate: PublicationCandidate,
    repository: PublicationRepositoryIdentity,
  ): boolean {
    const baseBranch = publicationBaseBranchName(candidate.baseRef);
    if (baseBranch === null) return false;
    const fullName = `${repository.owner}/${repository.name}`.toLowerCase();
    return (
      pr.state === "open" &&
      !pr.merged &&
      pr.repositoryId === repository.id &&
      pr.baseRepositoryId === repository.id &&
      pr.headRepositoryId === repository.id &&
      pr.repositoryFullName.toLowerCase() === fullName &&
      pr.baseRepositoryFullName.toLowerCase() === fullName &&
      pr.headRepositoryFullName.toLowerCase() === fullName &&
      pr.baseRef === baseBranch &&
      // GitHub sets pr.base.sha to the live tip of baseRef, which legitimately
      // advances when another commit merges to the base branch while a run executes.
      // Candidate baseSha existence on the remote and ancestry of candidate.headSha
      // are already verified in Git before pushing.
      isValidHexSha(pr.baseSha) &&
      pr.headRef === candidate.branch &&
      pr.headSha === candidate.headSha &&
      this.isValidPrUrl(pr.url, repository, pr.number)
    );
  }

  private conflictPrMatch(
    pr: PublisherPullRequest,
    candidate: PublicationCandidate,
    repository: PublicationRepositoryIdentity,
  ): boolean {
    const fullName = `${repository.owner}/${repository.name}`.toLowerCase();
    return (
      pr.headRef === candidate.branch &&
      (pr.headRepositoryFullName.toLowerCase() === fullName ||
        pr.headRepositoryFullName.toLowerCase().length === 0)
    );
  }

  async findExistingPullRequest(record: PublicationRequestRecord): Promise<PublisherPullRequest | null> {
    const candidate = record.candidate;
    if (candidate === null) {
      throw publicationError("candidate_invalid", "Publication request has no approved candidate");
    }
    if (candidate.followup) throw publicationError("candidate_invalid", "PR updates cannot create a pull request");
    const owner = record.repository.owner;
    const name = record.repository.name;
    const existing = await this.deps.github.listPullRequests(owner, name, candidate.branch);
    const matching: PublisherPullRequest[] = [];
    for (const pr of existing) {
      if (!this.conflictPrMatch(pr, candidate, record.repository)) continue;
      if (this.exactPrMatch(pr, candidate, record.repository)) {
        matching.push(pr);
      } else {
        throw publicationError(
          "pr_conflict",
          `Conflicting existing pull request #${pr.number} does not match the approved candidate identity`,
        );
      }
    }
    if (matching.length > 1) {
      throw publicationError("pr_conflict", "Multiple matching pull requests exist for the candidate branch");
    }
    return matching[0] ?? null;
  }

  async findOrCreatePullRequest(
    record: PublicationRequestRecord,
    onBeforeCreate: () => Promise<void>,
  ): Promise<{ pr: PublisherPullRequest; reused: boolean }> {
    const candidate = record.candidate;
    if (candidate === null) {
      throw publicationError("candidate_invalid", "Publication request has no approved candidate");
    }
    const { owner, name } = record.repository;
    const found = await this.findExistingPullRequest(record);
    if (found !== null) return { pr: found, reused: true };

    const template = buildPublicationPrTemplate({
      runId: record.runId,
      requestId: record.id,
      candidateHash: record.candidateHash ?? candidateHashOf(candidate),
      baseRef: candidate.baseRef,
      baseSha: candidate.baseSha,
      branch: candidate.branch,
      headSha: candidate.headSha,
      externalRef: record.externalRef,
    });
    const baseBranch = publicationBaseBranchName(candidate.baseRef);
    if (baseBranch === null) {
      throw publicationError("candidate_base_ref_invalid", "Candidate base ref is not a branch");
    }
    const title = this.deps.redactor
      .redactText(template.title, PUBLICATION_LIMITS.maxPrTitleChars)
      .slice(0, PUBLICATION_LIMITS.maxPrTitleChars);
    const body = this.deps.redactor
      .redactText(template.body, PUBLICATION_LIMITS.maxPrBodyChars)
      .slice(0, PUBLICATION_LIMITS.maxPrBodyChars);
    await onBeforeCreate();
    try {
      const created = await this.deps.github.createPullRequest(owner, name, {
        title,
        head: candidate.branch,
        base: baseBranch,
        body,
      });
      if (!this.exactPrMatch(created, candidate, record.repository)) {
        // Query back independently; creation response metadata alone is not trusted.
        const listed = await this.deps.github.listPullRequests(owner, name, candidate.branch);
        const exact = listed.find((pr) => this.exactPrMatch(pr, candidate, record.repository));
        if (exact === undefined) {
          throw publicationError(
            "pr_verification_failed",
            "Created pull request metadata did not match the approved candidate",
            false,
          );
        }
        return { pr: exact, reused: false };
      }
      return { pr: created, reused: false };
    } catch (error) {
      if (error instanceof PublicationError && !error.retryable && error.code !== "pr_conflict") {
        throw error;
      }
      // Uncertain create: query open/matching PRs before any retry.
      let listed: PublisherPullRequest[];
      try {
        listed = await this.deps.github.listPullRequests(owner, name, candidate.branch);
      } catch {
        throw error instanceof PublicationError
          ? error
          : publicationError("pr_create_failed", "Pull request creation result was uncertain", true);
      }
      const exact = listed.find((pr) => this.exactPrMatch(pr, candidate, record.repository));
      if (exact !== undefined) return { pr: exact, reused: true };
      if (error instanceof PublicationError) throw error;
      throw publicationError("pr_create_failed", "Pull request creation failed", true);
    }
  }

  async verifyPullRequest(
    record: PublicationRequestRecord,
    prNumber: number,
    token: string,
    priorPrUrl?: string,
    expectedHead?: string,
  ): Promise<PublisherPullRequest> {
    void token;
    const candidate = record.candidate;
    if (candidate === null) {
      throw publicationError("candidate_invalid", "Publication request has no approved candidate");
    }
    const pr = await this.deps.github.getPullRequest(
      record.repository.owner,
      record.repository.name,
      prNumber,
    );
    if (candidate.followup) {
      const head = expectedHead ?? candidate.headSha;
      if (pr.headSha !== head) throw remoteHeadAdvanced();
      if (pr.number !== candidate.followup.prNumber || pr.url !== priorPrUrl || !pr.unmergedNonFork ||
          !this.exactPrMatch(pr, { ...candidate, headSha: head }, record.repository)) {
        throw publicationError("pr_verification_failed", "Pull request no longer matches the verified revision");
      }
      return pr;
    }
    if (!this.exactPrMatch(pr, candidate, record.repository)) {
      throw publicationError(
        "pr_verification_failed",
        "Independent pull request verification did not match repository/base/head identity",
      );
    }
    return pr;
  }
}
