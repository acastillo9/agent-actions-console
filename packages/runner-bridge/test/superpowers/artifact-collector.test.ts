import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WorkflowArtifactError,
  classifyKnownArtifactPath,
  collectArtifactSnapshot,
  collectKnownArtifactSnapshots,
  discoverKnownArtifacts,
  snapshotsEquivalent,
} from "../../src/superpowers/artifact-collector.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aac-superpowers-artifacts-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("workflow artifact contracts and collector", () => {
  it("classifies only known Superpowers locations and explicit result files", () => {
    expect(classifyKnownArtifactPath("docs/superpowers/specs/2026-12-20-x.md")).toBe("spec");
    expect(classifyKnownArtifactPath("docs/superpowers/plans/2026-12-20-x.md")).toBe("plan");
    expect(classifyKnownArtifactPath(".superpowers/sdd/demo/progress.md")).toBe("ledger");
    expect(classifyKnownArtifactPath(".superpowers/sdd/demo/review-abc..def.diff")).toBe("review");
    expect(classifyKnownArtifactPath(".superpowers/sdd/demo/task-1-tests.log")).toBe("test");
    expect(classifyKnownArtifactPath(".superpowers/sdd/demo/brief.md")).toBe("other");
    expect(classifyKnownArtifactPath("README.md")).toBeNull();
    expect(classifyKnownArtifactPath("src/index.ts")).toBeNull();
    expect(classifyKnownArtifactPath("../docs/superpowers/specs/x.md")).toBeNull();
    expect(classifyKnownArtifactPath("/docs/superpowers/specs/x.md")).toBeNull();
    expect(classifyKnownArtifactPath("docs/superpowers/specs/../../etc/passwd")).toBeNull();
  });

  it("discovers bounded snapshots, surfaces truncation/count limits, and redacts content", () => {
    const root = tempDir();
    mkdirSync(join(root, "docs/superpowers/specs"), { recursive: true });
    mkdirSync(join(root, "docs/superpowers/plans"), { recursive: true });
    mkdirSync(join(root, ".superpowers/sdd/demo"), { recursive: true });
    writeFileSync(
      join(root, "docs/superpowers/specs/design.md"),
      "# Design\nsecret-value-1234567890\n",
    );
    writeFileSync(join(root, "docs/superpowers/plans/plan.md"), "# Plan\n- [ ] one\n");
    writeFileSync(
      join(root, ".superpowers/sdd/demo/progress.md"),
      "# SDD ledger — plan: docs/superpowers/plans/plan.md\nTask 1: complete (commits a..b)\n",
    );
    // Arbitrary files are never discovered.
    writeFileSync(join(root, "README.md"), "not an artifact");
    const env = { MY_API_TOKEN: "secret-value-1234567890" };
    const { snapshots, collection } = collectKnownArtifactSnapshots(root, {
      env,
      observedAt: "2026-12-20T00:00:00.000Z",
    });
    expect(collection).toEqual({ discovered: 3, omitted: 0, limit: 32 });
    expect(snapshots.map((snapshot) => snapshot.path)).toEqual([
      ".superpowers/sdd/demo/progress.md",
      "docs/superpowers/plans/plan.md",
      "docs/superpowers/specs/design.md",
    ]);
    const spec = snapshots.find((snapshot) => snapshot.kind === "spec");
    expect(spec?.content).toContain("[REDACTED]");
    expect(spec?.content).not.toContain("secret-value-1234567890");
    expect(spec?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(spec?.observedAt).toBe("2026-12-20T00:00:00.000Z");

    const limited = discoverKnownArtifacts(root, { maxArtifacts: 2 });
    expect(limited.files).toHaveLength(2);
    expect(limited.collection).toEqual({ discovered: 3, omitted: 1, limit: 2 });
  });

  it("rejects absolute, traversal, backslash, and symlink escape paths", () => {
    const root = tempDir();
    const outside = tempDir();
    mkdirSync(join(root, "docs/superpowers/specs"), { recursive: true });
    writeFileSync(join(root, "docs/superpowers/specs/ok.md"), "ok");
    writeFileSync(join(outside, "secret.md"), "secret");
    symlinkSync(outside, join(root, "docs/superpowers/specs/escape-link"));
    symlinkSync(join(outside, "secret.md"), join(root, "docs/superpowers/specs/secret-link.md"));
    expect(
      collectArtifactSnapshot(root, "docs/superpowers/specs/ok.md", "spec").content,
    ).toBe("ok");
    for (const bad of [
      "../outside.md",
      "docs/superpowers/specs/../../outside.md",
      "/etc/passwd",
      "docs\\superpowers\\specs\\ok.md",
      "docs/superpowers/specs/escape-link/secret.md",
      "docs/superpowers/specs/secret-link.md",
      "",
    ]) {
      expect(() => collectArtifactSnapshot(root, bad, "spec")).toThrow(WorkflowArtifactError);
    }
    // Discovery skips symlinks entirely.
    const discovered = discoverKnownArtifacts(root);
    expect(discovered.files.map((file) => file.path)).toEqual(["docs/superpowers/specs/ok.md"]);
  });

  it("bounds oversized, binary, and content-limited files while surfacing reasons", () => {
    const root = tempDir();
    mkdirSync(join(root, "docs/superpowers/specs"), { recursive: true });
    writeFileSync(join(root, "docs/superpowers/specs/big.md"), "a".repeat(500));
    writeFileSync(
      join(root, "docs/superpowers/specs/bin.md"),
      Buffer.from([0, 1, 2, 3, 255, 254]),
    );
    const oversized = collectArtifactSnapshot(root, "docs/superpowers/specs/big.md", "spec", {
      maxCollectibleBytes: 100,
    });
    expect(oversized).toMatchObject({
      truncated: true,
      binary: false,
      limitReason: "oversized",
      content: null,
      sha256: null,
      bytes: 500,
    });
    expect(oversized.revision).toContain("oversized");

    const binary = collectArtifactSnapshot(root, "docs/superpowers/specs/bin.md", "spec");
    expect(binary).toMatchObject({
      truncated: true,
      binary: true,
      limitReason: "binary",
      content: null,
    });
    expect(binary.sha256).toMatch(/^[0-9a-f]{64}$/);

    const capped = collectArtifactSnapshot(root, "docs/superpowers/specs/big.md", "spec", {
      maxDisplayChars: 20,
    });
    expect(capped.content?.length).toBeLessThanOrEqual(20);
    expect(capped.truncated).toBe(true);
    expect(capped.limitReason).toBe("content_limit");

    // Binary invalid UTF-8 without NUL is still detected.
    writeFileSync(join(root, "docs/superpowers/specs/invalid.md"), Buffer.from([0xff, 0xfe, 0xfd]));
    const invalid = collectArtifactSnapshot(root, "docs/superpowers/specs/invalid.md", "spec");
    expect(invalid.binary).toBe(true);
    expect(invalid.content).toBeNull();
  });

  it("marks equivalent revisions deterministically and computes identical hashes", () => {
    const root = tempDir();
    mkdirSync(join(root, "docs/superpowers/plans"), { recursive: true });
    writeFileSync(join(root, "docs/superpowers/plans/p.md"), "# Plan\n- [ ] a\n");
    const first = collectArtifactSnapshot(root, "docs/superpowers/plans/p.md", "plan", {
      observedAt: "2026-12-20T00:00:00.000Z",
    });
    const second = collectArtifactSnapshot(root, "docs/superpowers/plans/p.md", "plan", {
      observedAt: "2026-12-20T00:01:00.000Z",
    });
    expect(first.sha256).toBe(second.sha256);
    expect(snapshotsEquivalent(first, second)).toBe(true);
    writeFileSync(join(root, "docs/superpowers/plans/p.md"), "# Plan\n- [x] a\n");
    const third = collectArtifactSnapshot(root, "docs/superpowers/plans/p.md", "plan", {
      observedAt: "2026-12-20T00:02:00.000Z",
    });
    expect(snapshotsEquivalent(first, third)).toBe(false);
  });
});
