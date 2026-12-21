import { createHash } from "node:crypto";
import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  type Dirent,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  ARTIFACT_LIMITS,
  type ArtifactKind,
  type WorkflowArtifactCollectionInfo,
  type WorkflowArtifactSnapshot,
} from "@agent-actions-console/protocol";
import { ArtifactPathError, resolveSafeArtifactPath } from "../artifacts.js";
import { redactText } from "../redact.js";
import { collectGitDiff } from "./git/status.js";

export class WorkflowArtifactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowArtifactError";
  }
}

export interface KnownArtifactLocation {
  path: string;
  kind: ArtifactKind;
}

export interface DiscoverArtifactsResult {
  files: KnownArtifactLocation[];
  collection: WorkflowArtifactCollectionInfo;
}

const KNOWN_ROOTS = ["docs/superpowers/specs", "docs/superpowers/plans", ".superpowers/sdd"] as const;
const KNOWN_FILE_EXTENSIONS = new Set([".md", ".diff", ".patch", ".log", ".txt"]);

/** Classifies only known Superpowers locations; arbitrary repo files are never discovered. */
export function classifyKnownArtifactPath(repoRelativePath: string): ArtifactKind | null {
  if (
    repoRelativePath.length === 0 ||
    repoRelativePath.length > ARTIFACT_LIMITS.maxPathChars ||
    repoRelativePath.includes("\\") ||
    repoRelativePath.includes("\0") ||
    repoRelativePath.startsWith("/")
  ) {
    return null;
  }
  const segments = repoRelativePath.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return null;
  }
  const base = segments.at(-1) ?? "";
  const lower = base.toLowerCase();
  if (repoRelativePath.startsWith("docs/superpowers/specs/") && lower.endsWith(".md")) {
    return "spec";
  }
  if (repoRelativePath.startsWith("docs/superpowers/plans/") && lower.endsWith(".md")) {
    return "plan";
  }
  if (repoRelativePath.startsWith(".superpowers/sdd/") || repoRelativePath === ".superpowers/sdd") {
    if (lower === "progress.md") return "ledger";
    if (/^review-.*\.(diff|patch|md)$/i.test(base)) return "review";
    if (/^task-\d+-tests\.log$/i.test(base)) return "test";
    const extensionIndex = lower.lastIndexOf(".");
    const extension = extensionIndex >= 0 ? lower.slice(extensionIndex) : "";
    if (KNOWN_FILE_EXTENSIONS.has(extension)) return "other";
  }
  return null;
}

function walkKnownRoot(
  rootDir: string,
  rootRelative: string,
  files: KnownArtifactLocation[],
  state: { visited: number; discovered: number; maxArtifacts: number; omitted: number },
): void {
  const absoluteRoot = resolve(rootDir, ...rootRelative.split("/"));
  let rootStats;
  try {
    rootStats = lstatSync(absoluteRoot);
  } catch {
    return;
  }
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return;

  const walk = (dir: string, depth: number): void => {
    if (depth > 8) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      state.visited += 1;
      if (state.visited > 2_000) return;
      const full = join(dir, entry.name);
      let stats;
      try {
        stats = lstatSync(full);
      } catch {
        continue;
      }
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!stats.isFile()) continue;
      const rel = relative(rootDir, full).split(sep).join("/");
      const kind = classifyKnownArtifactPath(rel);
      if (kind === null) continue;
      state.discovered += 1;
      if (files.length >= state.maxArtifacts) {
        state.omitted += 1;
        continue;
      }
      files.push({ path: rel, kind });
    }
  };
  walk(absoluteRoot, 0);
}

/**
 * Discovers only bounded known Superpowers artifact files, never following
 * symlinks or escaping the repository root.
 */
export function discoverKnownArtifacts(
  rootDir: string,
  options: { maxArtifacts?: number } = {},
): DiscoverArtifactsResult {
  const maxArtifacts = Math.max(
    1,
    Math.min(options.maxArtifacts ?? ARTIFACT_LIMITS.maxArtifacts, ARTIFACT_LIMITS.maxArtifacts),
  );
  let rootReal: string;
  try {
    rootReal = realpathSync(rootDir);
  } catch {
    return { files: [], collection: { discovered: 0, omitted: 0, limit: maxArtifacts } };
  }
  const files: KnownArtifactLocation[] = [];
  const state = { visited: 0, discovered: 0, maxArtifacts, omitted: 0 };
  for (const rootRelative of KNOWN_ROOTS) {
    walkKnownRoot(rootReal, rootRelative, files, state);
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    files,
    collection: { discovered: state.discovered, omitted: state.omitted, limit: maxArtifacts },
  };
}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function baseSnapshot(
  path: string,
  kind: ArtifactKind,
  fields: {
    revision: string;
    sha256: string | null;
    bytes: number;
    truncated: boolean;
    binary: boolean;
    limitReason?: WorkflowArtifactSnapshot["limitReason"];
    content: string | null;
    contentChars: number;
    contentLimit: number;
    observedAt: string;
    collection?: WorkflowArtifactCollectionInfo;
    synthetic?: boolean;
    gitRef?: { branch: string | null; commit: string | null };
  },
): WorkflowArtifactSnapshot {
  return {
    path,
    kind,
    revision: fields.revision,
    sha256: fields.sha256,
    bytes: fields.bytes,
    truncated: fields.truncated,
    binary: fields.binary,
    ...(fields.limitReason !== undefined ? { limitReason: fields.limitReason } : {}),
    source: "observed",
    content: fields.content,
    contentChars: fields.contentChars,
    contentLimit: fields.contentLimit,
    observedAt: fields.observedAt,
    ...(fields.collection !== undefined ? { collection: fields.collection } : {}),
    ...(fields.synthetic === true ? { synthetic: true } : {}),
    ...(fields.gitRef !== undefined ? { gitRef: fields.gitRef } : {}),
  };
}

export interface CollectArtifactOptions {
  maxDisplayChars?: number;
  maxCollectibleBytes?: number;
  env?: NodeJS.ProcessEnv;
  observedAt?: string;
  collection?: WorkflowArtifactCollectionInfo;
}

/**
 * Reads a single known artifact safely. Rejects traversal, absolute paths,
 * symlinks, and symlink escapes; bounds content and labels binary/oversized
 * files instead of reading them into display text.
 */
export function collectArtifactSnapshot(
  rootDir: string,
  relativePath: string,
  kind: ArtifactKind,
  options: CollectArtifactOptions = {},
): WorkflowArtifactSnapshot {
  const maxDisplayChars = Math.max(
    1,
    Math.min(options.maxDisplayChars ?? ARTIFACT_LIMITS.maxDisplayChars, ARTIFACT_LIMITS.maxDisplayChars),
  );
  const maxCollectibleBytes = Math.max(
    1,
    Math.min(
      options.maxCollectibleBytes ?? ARTIFACT_LIMITS.maxCollectibleBytes,
      ARTIFACT_LIMITS.maxCollectibleBytes,
    ),
  );
  const env = options.env ?? process.env;
  const observedAt = options.observedAt ?? new Date().toISOString();
  let target: string;
  try {
    target = resolveSafeArtifactPath(rootDir, relativePath);
  } catch (error) {
    throw new WorkflowArtifactError(
      error instanceof ArtifactPathError ? error.message : "Invalid artifact path",
    );
  }
  let lstat;
  try {
    lstat = lstatSync(target);
  } catch {
    throw new WorkflowArtifactError(`Artifact does not exist: ${relativePath}`);
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new WorkflowArtifactError(`Artifact must be a regular file: ${relativePath}`);
  }
  let size: number;
  try {
    size = statSync(target).size;
  } catch {
    throw new WorkflowArtifactError(`Artifact is not readable: ${relativePath}`);
  }
  if (size > maxCollectibleBytes) {
    return baseSnapshot(relativePath, kind, {
      revision: `size:${size}:oversized`,
      sha256: null,
      bytes: size,
      truncated: true,
      binary: false,
      limitReason: "oversized",
      content: null,
      contentChars: 0,
      contentLimit: maxDisplayChars,
      observedAt,
      ...(options.collection !== undefined ? { collection: options.collection } : {}),
    });
  }
  let buffer: Buffer;
  try {
    buffer = readFileSync(target);
  } catch {
    throw new WorkflowArtifactError(`Artifact is not readable: ${relativePath}`);
  }
  const digest = sha256(buffer);
  let isBinary = buffer.subarray(0, 4096).includes(0);
  let rawText = "";
  if (!isBinary) {
    try {
      rawText = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      isBinary = true;
    }
  }
  if (isBinary) {
    return baseSnapshot(relativePath, kind, {
      revision: digest,
      sha256: digest,
      bytes: buffer.byteLength,
      truncated: true,
      binary: true,
      limitReason: "binary",
      content: null,
      contentChars: 0,
      contentLimit: maxDisplayChars,
      observedAt,
      ...(options.collection !== undefined ? { collection: options.collection } : {}),
    });
  }
  const redacted = redactText(rawText, maxDisplayChars, env);
  const contentTruncated = redacted.truncated || rawText.length > maxDisplayChars;
  return baseSnapshot(relativePath, kind, {
    revision: digest,
    sha256: digest,
    bytes: buffer.byteLength,
    truncated: contentTruncated,
    binary: false,
    ...(contentTruncated ? { limitReason: "content_limit" as const } : {}),
    content: redacted.text,
    contentChars: redacted.text.length,
    contentLimit: maxDisplayChars,
    observedAt,
    ...(options.collection !== undefined ? { collection: options.collection } : {}),
  });
}

export type CollectKnownArtifactsOptions = CollectArtifactOptions;

/** Collects snapshots for every discovered known artifact within count/size limits. */
export function collectKnownArtifactSnapshots(
  rootDir: string,
  options: CollectKnownArtifactsOptions = {},
): { snapshots: WorkflowArtifactSnapshot[]; collection: WorkflowArtifactCollectionInfo } {
  const discovered = discoverKnownArtifacts(rootDir);
  const snapshots: WorkflowArtifactSnapshot[] = [];
  for (const file of discovered.files) {
    try {
      snapshots.push(
        collectArtifactSnapshot(rootDir, file.path, file.kind, {
          ...options,
          collection: discovered.collection,
        }),
      );
    } catch {
      // Files can disappear between discovery and read; skip safely.
    }
  }
  return { snapshots, collection: discovered.collection };
}

export const WORKFLOW_DIFF_VIRTUAL_PATH = ".agent-actions-console/git-diff.patch";

/** Derives a bounded, read-only Git diff snapshot; returns null when unavailable or empty. */
export function collectGitDiffSnapshot(
  rootDir: string,
  options: CollectArtifactOptions = {},
): WorkflowArtifactSnapshot | null {
  const maxDisplayChars = Math.max(
    1,
    Math.min(options.maxDisplayChars ?? ARTIFACT_LIMITS.maxDiffDisplayChars, ARTIFACT_LIMITS.maxDiffDisplayChars),
  );
  const env = options.env ?? process.env;
  const observedAt = options.observedAt ?? new Date().toISOString();
  const diff = collectGitDiff(rootDir, { maxDisplayChars });
  if (!diff.available) return null;
  const redacted = redactText(diff.content, maxDisplayChars, env);
  const contentTruncated = redacted.truncated || diff.truncated || diff.content.length > maxDisplayChars;
  const digest = sha256(Buffer.from(diff.content, "utf8"));
  return baseSnapshot(WORKFLOW_DIFF_VIRTUAL_PATH, "diff", {
    revision: digest,
    sha256: digest,
    bytes: Buffer.byteLength(diff.content, "utf8") || diff.bytes,
    truncated: contentTruncated,
    binary: diff.binaryDetected,
    ...(contentTruncated ? { limitReason: "content_limit" as const } : {}),
    content: redacted.text,
    contentChars: redacted.text.length,
    contentLimit: maxDisplayChars,
    observedAt,
    synthetic: true,
    gitRef: { branch: diff.branch, commit: diff.commit },
  });
}

export function snapshotsEquivalent(
  left: WorkflowArtifactSnapshot | undefined,
  right: WorkflowArtifactSnapshot,
): boolean {
  if (!left) return false;
  return (
    left.path === right.path &&
    left.kind === right.kind &&
    left.revision === right.revision &&
    left.sha256 === right.sha256 &&
    left.bytes === right.bytes &&
    left.truncated === right.truncated &&
    left.binary === right.binary &&
    left.content === right.content &&
    left.contentChars === right.contentChars &&
    left.limitReason === right.limitReason &&
    left.synthetic === right.synthetic &&
    JSON.stringify(left.gitRef ?? null) === JSON.stringify(right.gitRef ?? null)
  );
}
