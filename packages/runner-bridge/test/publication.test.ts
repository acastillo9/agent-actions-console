import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PublicationCaptureError,
  captureAndBundlePublicationCandidate,
  capturePublicationCandidate,
  createPublicationBundle,
  publicationCandidateHash,
} from "../src/publication.js";

const cleanups: Array<() => void> = [];
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { env: gitEnv, encoding: "utf8" }).trim();
}

interface RepoFixture {
  dir: string;
  baseSha: string;
  headSha: string;
  repository: { owner: string; name: string; id: number };
}

function createRepo(options: { featureCommit?: (dir: string) => void; branch?: string } = {}): RepoFixture {
  const dir = mkdtempSync(join(tmpdir(), "aac-pub-capture-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  git(dir, ["init", "--quiet", "--initial-branch=main"]);
  git(dir, ["remote", "add", "origin", "https://github.com/acme/target.git"]);
  writeFileSync(join(dir, "README.md"), "base\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "--quiet", "-m", "initial"]);
  const baseSha = git(dir, ["rev-parse", "HEAD"]);
  const branch = options.branch ?? "feature/demo";
  if (branch !== "main") {
    git(dir, ["checkout", "-q", "-b", branch]);
  }
  if (options.featureCommit) {
    options.featureCommit(dir);
  } else {
    writeFileSync(join(dir, "feature.txt"), "feature change\n");
    writeFileSync(join(dir, "README.md"), "base\nupdated\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "--quiet", "-m", "feature"]);
  }
  const headSha = git(dir, ["rev-parse", "HEAD"]);
  return {
    dir,
    baseSha,
    headSha,
    repository: { owner: "acme", name: "target", id: 42 },
  };
}

afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    cleanup?.();
  }
});

describe("publication candidate capture", () => {
  it("captures committed base..head candidate, deterministic hash, and bounded bundle", async () => {
    const fixture = createRepo();
    const candidate = await capturePublicationCandidate({
      cwd: fixture.dir,
      runId: "run-1",
      repository: fixture.repository,
      baseRef: "main",
      baseSha: fixture.baseSha,
      now: () => 1_700_000_000_000,
    });
    expect(candidate).toMatchObject({
      schemaVersion: 1,
      repository: fixture.repository,
      baseRef: "refs/heads/main",
      baseSha: fixture.baseSha,
      branch: "feature/demo",
      headSha: fixture.headSha,
      cleanTree: true,
      protectedPaths: [],
    });
    expect(candidate.diff.files.map((file) => [file.path, file.status])).toEqual([
      ["feature.txt", "A"],
      ["README.md", "M"],
    ]);
    expect(candidate.diff.preview).toContain("feature change");
    expect(publicationCandidateHash(candidate)).toMatch(/^[0-9a-f]{64}$/);
    expect(publicationCandidateHash(candidate)).toBe(publicationCandidateHash(candidate));

    const bundle = await createPublicationBundle({ cwd: fixture.dir, candidate });
    expect(bundle.bytes).toBeGreaterThan(0);
    expect(bundle.sha256).toMatch(/^[0-9a-f]{64}$/);
  }, 180_000);

  it("fails closed on dirty/untracked worktrees without committing leftovers", async () => {
    const fixture = createRepo();
    writeFileSync(join(fixture.dir, "leftover.txt"), "untracked\n");
    const candidate = await capturePublicationCandidate({
      cwd: fixture.dir,
      runId: "run-1",
      repository: fixture.repository,
      baseRef: "main",
      baseSha: fixture.baseSha,
    });
    expect(candidate.cleanTree).toBe(false);
    await expect(
      captureAndBundlePublicationCandidate({
        cwd: fixture.dir,
        runId: "run-1",
        repository: fixture.repository,
        baseRef: "main",
        baseSha: fixture.baseSha,
      }),
    ).rejects.toMatchObject({ code: "candidate_dirty_tree" });
  }, 180_000);

  it("rejects wrong repository, detached HEAD, direct base branch, and protected workflows", async () => {
    const fixture = createRepo();
    await expect(
      capturePublicationCandidate({
        cwd: fixture.dir,
        runId: "run-1",
        repository: { owner: "acme", name: "other", id: 42 },
        baseRef: "main",
        baseSha: fixture.baseSha,
      }),
    ).rejects.toMatchObject({ code: "candidate_repository_mismatch" });

    git(fixture.dir, ["checkout", "--quiet", "--detach"]);
    await expect(
      capturePublicationCandidate({
        cwd: fixture.dir,
        runId: "run-1",
        repository: fixture.repository,
        baseRef: "main",
        baseSha: fixture.baseSha,
      }),
    ).rejects.toMatchObject({ code: "candidate_branch_invalid" });

    const baseBranch = createRepo({
      branch: "main",
      featureCommit: (dir) => {
        writeFileSync(join(dir, "on-main.txt"), "no\n");
        git(dir, ["add", "."]);
        git(dir, ["commit", "--quiet", "-m", "on main"]);
      },
    });
    await expect(
      capturePublicationCandidate({
        cwd: baseBranch.dir,
        runId: "run-1",
        repository: baseBranch.repository,
        baseRef: "main",
        baseSha: baseBranch.baseSha,
      }),
    ).rejects.toMatchObject({ code: "direct_base_push" });

    const protectedRepo = createRepo({
      featureCommit: (dir) => {
        const path = join(dir, ".github/workflows");
        execFileSync("mkdir", ["-p", path]);
        writeFileSync(join(path, "evil.yml"), "on: push\n");
        writeFileSync(join(dir, "feature.txt"), "ok\n");
        git(dir, ["add", "."]);
        git(dir, ["commit", "--quiet", "-m", "workflow change"]);
      },
    });
    const protectedCandidate = await capturePublicationCandidate({
      cwd: protectedRepo.dir,
      runId: "run-1",
      repository: protectedRepo.repository,
      baseRef: "main",
      baseSha: protectedRepo.baseSha,
    });
    expect(protectedCandidate.protectedPaths).toContain(".github/workflows/evil.yml");
    await expect(
      captureAndBundlePublicationCandidate({
        cwd: protectedRepo.dir,
        runId: "run-1",
        repository: protectedRepo.repository,
        baseRef: "main",
        baseSha: protectedRepo.baseSha,
      }),
    ).rejects.toMatchObject({ code: "protected_path" });
  }, 180_000);

  it("rejects symlinks, unsupported base refs, no changes, and candidate change after capture", async () => {
    const symlinkRepo = createRepo({
      featureCommit: (dir) => {
        symlinkSync("README.md", join(dir, "link.md"));
        git(dir, ["add", "."]);
        git(dir, ["commit", "--quiet", "-m", "symlink"]);
      },
    });
    await expect(
      capturePublicationCandidate({
        cwd: symlinkRepo.dir,
        runId: "run-1",
        repository: symlinkRepo.repository,
        baseRef: "main",
        baseSha: symlinkRepo.baseSha,
      }),
    ).rejects.toMatchObject({ code: "candidate_symlink" });

    const fixture = createRepo();
    await expect(
      capturePublicationCandidate({
        cwd: fixture.dir,
        runId: "run-1",
        repository: fixture.repository,
        baseRef: "a".repeat(40),
        baseSha: fixture.baseSha,
      }),
    ).rejects.toMatchObject({ code: "candidate_base_ref_invalid" });

    const candidate = await capturePublicationCandidate({
      cwd: fixture.dir,
      runId: "run-1",
      repository: fixture.repository,
      baseRef: "main",
      baseSha: fixture.baseSha,
    });
    writeFileSync(join(fixture.dir, "more.txt"), "more\n");
    git(fixture.dir, ["add", "."]);
    git(fixture.dir, ["commit", "--quiet", "-m", "change after approval"]);
    await expect(createPublicationBundle({ cwd: fixture.dir, candidate })).rejects.toMatchObject({
      code: "candidate_changed",
    });
    await expect(
      capturePublicationCandidate({
        cwd: fixture.dir,
        runId: "run-1",
        repository: fixture.repository,
        baseRef: "main",
        baseSha: fixture.headSha,
      }),
    ).resolves.toMatchObject({ headSha: git(fixture.dir, ["rev-parse", "HEAD"]) });

    const noChange = createRepo({ branch: "feature/empty" });
    // Rewind the feature branch to the base commit so head === base.
    git(noChange.dir, ["reset", "--hard", "-q", noChange.baseSha]);
    await expect(
      capturePublicationCandidate({
        cwd: noChange.dir,
        runId: "run-1",
        repository: noChange.repository,
        baseRef: "main",
        baseSha: noChange.baseSha,
      }),
    ).rejects.toMatchObject({ code: "candidate_no_changes" });
  }, 180_000);

  it("enforces bundle size limit explicitly", async () => {
    const fixture = createRepo();
    const candidate = await capturePublicationCandidate({
      cwd: fixture.dir,
      runId: "run-1",
      repository: fixture.repository,
      baseRef: "main",
      baseSha: fixture.baseSha,
    });
    await expect(
      createPublicationBundle({ cwd: fixture.dir, candidate, maxBundleBytes: 16 }),
    ).rejects.toBeInstanceOf(PublicationCaptureError);
  }, 180_000);
});
