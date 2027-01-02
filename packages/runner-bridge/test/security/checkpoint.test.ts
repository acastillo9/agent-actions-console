import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BRIDGE_VERSION,
  CheckpointError,
  captureCheckpoint,
  restoreCheckpoint,
  type CheckpointArtifactPayload,
} from "../../src/index.js";

const tempDirs: string[] = [];
const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aac-security-checkpoint-"));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    env: gitEnv,
    encoding: "utf8",
  }).trim();
}

function createSourceRepo(root: string): { repoDir: string; baseSha: string } {
  const repoDir = join(root, "source");
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "--quiet", "--initial-branch=main"]);
  git(repoDir, ["remote", "add", "origin", "https://github.com/acme/target.git"]);
  writeFileSync(join(repoDir, "README.md"), "base\n");
  git(repoDir, ["add", "README.md"]);
  git(repoDir, ["commit", "--quiet", "-m", "base"]);
  return { repoDir, baseSha: git(repoDir, ["rev-parse", "HEAD"]) };
}

function createFreshWorkspace(
  sourceRepo: string,
  baseSha: string,
  root: string,
  name: string = "fresh",
): string {
  const target = join(root, name);
  execFileSync("git", ["clone", "--quiet", sourceRepo, target], { env: gitEnv });
  git(target, ["remote", "set-url", "origin", "https://github.com/acme/target.git"]);
  git(target, ["checkout", "--quiet", "--detach", baseSha]);
  try {
    git(target, ["branch", "-D", "main"]);
  } catch {
    // Branch may already be absent.
  }
  expect(git(target, ["status", "--porcelain=v1"])).toBe("");
  expect(git(target, ["rev-parse", "HEAD"])).toBe(baseSha);
  return target;
}

function writeSession(sessionDir: string, sessionId = "session-1"): string {
  mkdirSync(sessionDir, { recursive: true });
  const file = join(sessionDir, "session.jsonl");
  writeFileSync(
    file,
    [
      JSON.stringify({ type: "session", id: sessionId }),
      JSON.stringify({ type: "message", message: { role: "user", content: "hello" } }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "what next?" }] },
      }),
      "",
    ].join("\n"),
  );
  return file;
}

function baseCaptureOptions(
  root: string,
  repoDir: string,
  baseSha: string,
  overrides: Record<string, unknown> = {},
) {
  const sessionDir = join(root, "sessions");
  const sessionFile = writeSession(sessionDir);
  return {
    cwd: repoDir,
    sourceRunId: "11111111-1111-4111-8111-111111111111",
    repository: { owner: "acme", name: "target", id: 42 },
    baseSha,
    model: "fake-model",
    executionMode: "inline" as const,
    sessionId: "session-1",
    sessionFile,
    sessionDir,
    messageCount: 2,
    sessionLeafId: "leaf-2",
    pendingQuestion: "what next?",
    reason: "test_checkpoint",
    lineage: [],
    versions: {
      bridge: BRIDGE_VERSION,
      pi: "1.10.0",
      superpowers: "abc1234",
      companion: "0.1.0",
    },
    ...overrides,
  };
}

function artifactMap(artifacts: CheckpointArtifactPayload[]): Record<string, Buffer> {
  return Object.fromEntries(artifacts.map((artifact) => [artifact.name, artifact.data]));
}

function restoreInput(
  workspace: string,
  sessionDir: string,
  expected: Awaited<ReturnType<typeof captureCheckpoint>>["summary"],
  artifacts: Record<string, Buffer>,
  overrides: Record<string, unknown> = {},
) {
  return {
    cwd: workspace,
    sessionDir,
    repository: { owner: "acme", name: "target", id: 42 },
    baseSha: expected.baseSha,
    model: "fake-model",
    executionMode: "inline" as const,
    versions: {
      bridge: BRIDGE_VERSION,
      pi: "1.10.0",
      superpowers: "abc1234",
      companion: "0.1.0",
    },
    expected,
    artifacts,
    ...overrides,
  };
}

describe("safe-boundary checkpoint capture and restore", () => {
  it("round-trips a clean repository and session with verified hashes and no side effects", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createSourceRepo(root);
    const captured = await captureCheckpoint(baseCaptureOptions(root, repoDir, baseSha));
    expect(captured.summary).toMatchObject({
      baseSha,
      headSha: baseSha,
      branch: "main",
      committedChanges: false,
      trackedChanges: false,
      untrackedFiles: 0,
      sessionId: "session-1",
      sessionFileName: "session.jsonl",
      pendingQuestion: "what next?",
    });
    expect(captured.summary.artifacts.map((artifact) => artifact.name)).toEqual(["session.jsonl"]);

    const workspace = createFreshWorkspace(repoDir, baseSha, root);
    const restoreSessionDir = join(root, "restore-sessions");
    const restored = await restoreCheckpoint(
      restoreInput(workspace, restoreSessionDir, captured.summary, artifactMap(captured.artifacts)),
    );
    expect(restored).toMatchObject({
      branch: "main",
      headSha: baseSha,
      sessionId: "session-1",
      sessionLeafId: "leaf-2",
      artifactCount: 1,
    });
    expect(existsSync(restored.sessionFile)).toBe(true);
    expect(readFileSync(restored.sessionFile, "utf8")).toBe(
      readFileSync(join(root, "sessions", "session.jsonl"), "utf8"),
    );
    expect(git(workspace, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(git(workspace, ["status", "--porcelain=v1"])).toBe("");
  }, 120_000);

  it("preserves committed, tracked-working, binary-untracked, and text-untracked state without overwriting", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createSourceRepo(root);
    writeFileSync(join(repoDir, "README.md"), "committed\n");
    writeFileSync(join(repoDir, "tracked.txt"), "new tracked file\n");
    git(repoDir, ["add", "README.md", "tracked.txt"]);
    git(repoDir, ["commit", "--quiet", "-m", "second"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);
    writeFileSync(join(repoDir, "README.md"), "working tree edit\n");
    mkdirSync(join(repoDir, "assets"), { recursive: true });
    const binary = Buffer.from([0, 1, 2, 255, 254, 0, 127]);
    writeFileSync(join(repoDir, "assets", "blob.bin"), binary);
    writeFileSync(join(repoDir, "notes.txt"), "untracked text\n");

    const captured = await captureCheckpoint(baseCaptureOptions(root, repoDir, baseSha));
    expect(captured.summary.headSha).toBe(headSha);
    expect(captured.summary.committedChanges).toBe(true);
    expect(captured.summary.trackedChanges).toBe(true);
    expect(captured.summary.untrackedFiles).toBe(2);
    expect(captured.summary.artifacts.map((artifact) => artifact.name)).toEqual([
      "git.bundle",
      "session.jsonl",
      "untracked.json",
      "working.patch",
    ]);

    const workspace = createFreshWorkspace(repoDir, baseSha, root);
    const restored = await restoreCheckpoint(
      restoreInput(
        workspace,
        join(root, "restore-sessions"),
        captured.summary,
        artifactMap(captured.artifacts),
      ),
    );
    expect(restored.headSha).toBe(headSha);
    expect(git(workspace, ["rev-parse", "HEAD"])).toBe(headSha);
    expect(git(workspace, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(readFileSync(join(workspace, "README.md"), "utf8")).toBe("working tree edit\n");
    expect(readFileSync(join(workspace, "tracked.txt"), "utf8")).toBe("new tracked file\n");
    expect(readFileSync(join(workspace, "notes.txt"), "utf8")).toBe("untracked text\n");
    expect(readFileSync(join(workspace, "assets", "blob.bin")).equals(binary)).toBe(true);
    // Original source repo was not mutated/pushed.
    expect(git(repoDir, ["rev-parse", "HEAD"])).toBe(headSha);
    expect(readFileSync(join(repoDir, "README.md"), "utf8")).toBe("working tree edit\n");
  }, 120_000);

  it("fails closed on symlinks, large files, missing sessions, corrupt/wrong-repo/incompatible/malicious restores", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createSourceRepo(root);
    symlinkSync("README.md", join(repoDir, "link.txt"));
    await expect(
      captureCheckpoint(baseCaptureOptions(root, repoDir, baseSha)),
    ).rejects.toBeInstanceOf(CheckpointError);
    rmSync(join(repoDir, "link.txt"));

    writeFileSync(join(repoDir, "big.bin"), Buffer.alloc(64, 1));
    await expect(
      captureCheckpoint(
        baseCaptureOptions(root, repoDir, baseSha, {
          limits: { maxUntrackedFileBytes: 8 },
        }),
      ),
    ).rejects.toMatchObject({ code: "CHECKPOINT_LIMIT" });
    rmSync(join(repoDir, "big.bin"));

    await expect(
      captureCheckpoint(baseCaptureOptions(root, repoDir, baseSha, { sessionFile: null })),
    ).rejects.toBeInstanceOf(CheckpointError);

    const oversized = baseCaptureOptions(root, repoDir, baseSha);
    truncateSync(oversized.sessionFile, 16 * 1024 * 1024 + 1);
    await expect(captureCheckpoint(oversized)).rejects.toMatchObject({ code: "CHECKPOINT_LIMIT" });
    await expect(captureCheckpoint(baseCaptureOptions(root, repoDir, baseSha, { sessionId: "wrong" })))
      .rejects.toMatchObject({ code: "CHECKPOINT_CORRUPT" });

    writeFileSync(join(repoDir, "notes.txt"), "restorable\n");
    const captured = await captureCheckpoint(baseCaptureOptions(root, repoDir, baseSha));
    const workspace = createFreshWorkspace(repoDir, baseSha, root);
    const sessionDir = join(root, "restore-sessions");

    await expect(
      restoreCheckpoint(
        restoreInput(workspace, sessionDir, captured.summary, artifactMap(captured.artifacts), {
          repository: { owner: "acme", name: "other", id: 42 },
        }),
      ),
    ).rejects.toMatchObject({ code: "CHECKPOINT_REPOSITORY_MISMATCH" });

    await expect(
      restoreCheckpoint(
        restoreInput(workspace, sessionDir, captured.summary, artifactMap(captured.artifacts), {
          versions: {
            bridge: BRIDGE_VERSION,
            pi: "2.0.0",
            superpowers: "abc1234",
            companion: "0.1.0",
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "CHECKPOINT_INCOMPATIBLE" });

    await expect(
      restoreCheckpoint(
        restoreInput(workspace, sessionDir, captured.summary, artifactMap(captured.artifacts), {
          model: "other-model",
        }),
      ),
    ).rejects.toMatchObject({ code: "CHECKPOINT_INCOMPATIBLE" });

    const corruptArtifacts = artifactMap(captured.artifacts);
    const sessionBuffer = Buffer.from(corruptArtifacts["session.jsonl"] ?? []);
    sessionBuffer[0] = (sessionBuffer[0] ?? 0) ^ 0xff;
    await expect(
      restoreCheckpoint(
        restoreInput(workspace, sessionDir, captured.summary, {
          ...corruptArtifacts,
          "session.jsonl": sessionBuffer,
        }),
      ),
    ).rejects.toMatchObject({ code: "CHECKPOINT_CORRUPT" });

    const missingArtifacts = artifactMap(captured.artifacts);
    delete missingArtifacts["session.jsonl"];
    await expect(
      restoreCheckpoint(restoreInput(workspace, sessionDir, captured.summary, missingArtifacts)),
    ).rejects.toMatchObject({ code: "CHECKPOINT_CORRUPT" });

    // Malicious untracked archive path with recomputed hashes must still fail closed.
    const maliciousArtifacts = artifactMap(captured.artifacts);
    const untracked = JSON.parse(
      (maliciousArtifacts["untracked.json"] ?? Buffer.from("{}")).toString("utf8"),
    ) as { files: Array<Record<string, unknown>> };
    const firstFile = untracked.files[0];
    if (firstFile) firstFile.path = "../escape.txt";
    const maliciousJson = Buffer.from(JSON.stringify(untracked));
    maliciousArtifacts["untracked.json"] = maliciousJson;
    const maliciousSummary = {
      ...captured.summary,
      artifacts: captured.summary.artifacts.map((artifact) =>
        artifact.name === "untracked.json"
          ? {
              ...artifact,
              bytes: maliciousJson.byteLength,
              sha256: createHash("sha256").update(maliciousJson).digest("hex"),
            }
          : artifact,
      ),
    };
    await expect(
      restoreCheckpoint(
        restoreInput(workspace, sessionDir, maliciousSummary, maliciousArtifacts),
      ),
    ).rejects.toMatchObject({ code: "CHECKPOINT_CORRUPT" });
    expect(existsSync(join(root, "escape.txt"))).toBe(false);

    // A dirty workspace and an existing untracked path must not be overwritten.
    writeFileSync(join(workspace, "notes.txt"), "existing\n");
    await expect(
      restoreCheckpoint(
        restoreInput(workspace, sessionDir, captured.summary, artifactMap(captured.artifacts)),
      ),
    ).rejects.toMatchObject({ code: "CHECKPOINT_CONFLICT" });
    rmSync(join(workspace, "notes.txt"));

    // Wrong remote identity.
    git(workspace, ["remote", "set-url", "origin", "https://github.com/evil/other.git"]);
    await expect(
      restoreCheckpoint(
        restoreInput(workspace, sessionDir, captured.summary, artifactMap(captured.artifacts)),
      ),
    ).rejects.toMatchObject({ code: "CHECKPOINT_REPOSITORY_MISMATCH" });
  }, 120_000);

  it("rejects malformed session JSONL and unsafe branch/session metadata", async () => {
    const root = tempDir();
    const { repoDir, baseSha } = createSourceRepo(root);
    const captured = await captureCheckpoint(baseCaptureOptions(root, repoDir, baseSha));
    const workspace = createFreshWorkspace(repoDir, baseSha, root);
    const sessionDir = join(root, "restore-sessions");

    const badSession = Buffer.from("{not json}\n");
    const artifacts = artifactMap(captured.artifacts);
    artifacts["session.jsonl"] = badSession;
    const badSummary = {
      ...captured.summary,
      artifacts: captured.summary.artifacts.map((artifact) =>
        artifact.name === "session.jsonl"
          ? {
              ...artifact,
              bytes: badSession.byteLength,
              sha256: createHash("sha256").update(badSession).digest("hex"),
            }
          : artifact,
      ),
    };
    await expect(
      restoreCheckpoint(restoreInput(workspace, sessionDir, badSummary, artifacts)),
    ).rejects.toMatchObject({ code: "CHECKPOINT_CORRUPT" });

    await expect(
      restoreCheckpoint(
        restoreInput(
          workspace,
          sessionDir,
          { ...captured.summary, branch: "../escape" },
          artifactMap(captured.artifacts),
        ),
      ),
    ).rejects.toMatchObject({ code: "CHECKPOINT_CORRUPT" });
    await expect(
      restoreCheckpoint(
        restoreInput(
          workspace,
          sessionDir,
          { ...captured.summary, sessionFileName: "../session.jsonl" },
          artifactMap(captured.artifacts),
        ),
      ),
    ).rejects.toMatchObject({ code: "CHECKPOINT_CORRUPT" });
  }, 120_000);
});
