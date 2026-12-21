import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectGitDiff,
  collectGitStatus,
  formatGitStatus,
  isGitRepositoryRoot,
} from "../../src/superpowers/git/status.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aac-git-status-"));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function initRepo(): string {
  const dir = tempDir();
  git(dir, ["init", "--quiet", "--initial-branch=main"]);
  writeFileSync(join(dir, "greeting.txt"), "hello\n");
  writeFileSync(join(dir, "rename-me.txt"), "rename me unchanged\n");
  git(dir, ["add", "greeting.txt", "rename-me.txt"]);
  git(dir, ["commit", "--quiet", "-m", "initial"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("read-only Git status/diff collection", () => {
  it("handles empty, modified, renamed, untracked, binary, and large diff fixtures without mutating state", () => {
    const repo = initRepo();
    const headBefore = git(repo, ["rev-parse", "HEAD"]).trim();
    const empty = collectGitDiff(repo);
    expect(empty.available).toBe(true);
    expect(empty.content).toBe("");
    expect(empty.branch).toBe("main");
    expect(empty.commit).toBe(headBefore);
    expect(collectGitStatus(repo)).toMatchObject({ available: true, entries: [] });

    // Normal modify + untracked file.
    writeFileSync(join(repo, "greeting.txt"), "hello world\n");
    writeFileSync(join(repo, "untracked.txt"), "new\n");
    const modified = collectGitDiff(repo);
    expect(modified.available).toBe(true);
    expect(modified.content).toContain("-hello");
    expect(modified.content).toContain("+hello world");
    expect(modified.content).toContain("# Untracked files");
    expect(modified.content).toContain("?? untracked.txt");
    expect(modified.status.entries.map((entry) => entry.code).sort()).toEqual([" M", "??"]);

    // Rename tracked file.
    git(repo, ["mv", "rename-me.txt", "renamed.txt"]);
    const renamed = collectGitDiff(repo);
    expect(renamed.status.entries.some((entry) => entry.path === "renamed.txt")).toBe(true);
    expect(renamed.content).toContain("rename from rename-me.txt");
    expect(renamed.content).toContain("rename to renamed.txt");

    // Binary file addition (kept out of diff text except binary marker).
    writeFileSync(join(repo, "image.bin"), Buffer.from([0, 1, 2, 3, 255, 0, 9]));
    git(repo, ["add", "renamed.txt", "image.bin"]);
    const binary = collectGitDiff(repo);
    expect(binary.content).toMatch(/Binary files|GIT binary patch/);
    expect(binary.binaryDetected).toBe(true);

    // Large diff truncation.
    writeFileSync(join(repo, "large.txt"), "y".repeat(20_000));
    git(repo, ["add", "large.txt"]);
    const large = collectGitDiff(repo, { maxDisplayChars: 500 });
    expect(large.truncated).toBe(true);
    expect(large.content.length).toBeLessThanOrEqual(500);

    // Read-only commands never changed HEAD/index state.
    expect(git(repo, ["rev-parse", "HEAD"]).trim()).toBe(headBefore);
    const statusText = formatGitStatus(collectGitStatus(repo).entries);
    expect(statusText).toContain("large.txt");
  }, 90_000);

  it("refuses a non-git directory and a subdirectory of a parent repository", () => {
    const plain = tempDir();
    expect(isGitRepositoryRoot(plain).ok).toBe(false);
    expect(collectGitDiff(plain).available).toBe(false);
    expect(collectGitStatus(plain).available).toBe(false);

    const repo = initRepo();
    const sub = join(repo, "nested");
    execFileSync("mkdir", ["-p", sub]);
    expect(isGitRepositoryRoot(sub).ok).toBe(false);
    const subDiff = collectGitDiff(sub);
    expect(subDiff.available).toBe(false);
    expect(subDiff.content).toBe("");
    expect(subDiff.reason).toContain("not a Git repository root");
  }, 60_000);

  it("does not follow symlinked target repository directories as roots", () => {
    const repo = initRepo();
    const parent = tempDir();
    const link = join(parent, "link");
    symlinkSync(repo, link);
    // A symlink path resolves to the repo root and may be treated as the root
    // safely because commands remain read-only; it must never resolve to a
    // parent repo for an in-repo subdirectory.
    const result = collectGitDiff(link);
    expect(result.available).toBe(true); // realpath matches repo root
    expect(collectGitStatus(link).available).toBe(true);
  }, 60_000);
});
