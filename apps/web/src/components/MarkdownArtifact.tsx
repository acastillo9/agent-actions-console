import type { ReactNode } from "react";
import {
  ARTIFACT_LIMITS,
  type WorkflowArtifactSnapshot,
} from "@agent-actions-console/protocol";
import { CopyButton } from "./CopyButton";

export interface MarkdownArtifactProps {
  artifact: WorkflowArtifactSnapshot | null;
  maxChars?: number;
  maxLines?: number;
}

const LINK_OR_IMAGE = /(!?)\[([^\]]*)\]\(([^)\s]+)\)/g;
const BACKTICK_FENCE_OPEN = /^\s*(`{3,})([^`]*)$/;
const TILDE_FENCE_OPEN = /^\s*(~{3,})(.*)$/;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

interface ClassifiedMarkdownLine {
  text: string;
  className: string;
  inFence: boolean;
}

function classifyMarkdownLines(lines: string[]): ClassifiedMarkdownLine[] {
  const result: ClassifiedMarkdownLine[] = [];
  let openFence: { char: "`" | "~"; length: number } | null = null;

  for (const line of lines) {
    if (openFence !== null) {
      const fenceChar = openFence.char;
      const trimmed = line.trim();
      const isClosing =
        trimmed.length >= openFence.length &&
        [...trimmed].every((ch) => ch === fenceChar);
      if (isClosing) {
        openFence = null;
        result.push({
          text: line,
          className: "md-line md-code-fence md-code-fence-delim",
          inFence: true,
        });
      } else {
        result.push({
          text: line,
          className: "md-line md-code-fence",
          inFence: true,
        });
      }
      continue;
    }

    const backtickMatch = BACKTICK_FENCE_OPEN.exec(line);
    if (backtickMatch?.[1] !== undefined) {
      openFence = { char: "`", length: backtickMatch[1].length };
      result.push({
        text: line,
        className: "md-line md-code-fence md-code-fence-delim",
        inFence: true,
      });
      continue;
    }

    const tildeMatch = TILDE_FENCE_OPEN.exec(line);
    if (tildeMatch?.[1] !== undefined) {
      openFence = { char: "~", length: tildeMatch[1].length };
      result.push({
        text: line,
        className: "md-line md-code-fence md-code-fence-delim",
        inFence: true,
      });
      continue;
    }

    const headingMatch = /^(#{1,6})\s+/.exec(line);
    if (headingMatch?.[1] !== undefined) {
      const level = headingMatch[1].length;
      const levelClass = level <= 3 ? `md-heading-${level}` : "md-heading-sub";
      result.push({
        text: line,
        className: `md-line md-heading ${levelClass}`,
        inFence: false,
      });
      continue;
    }

    const checkboxMatch = /^\s*[-*]\s+\[([ xX])\]\s+/.exec(line);
    if (checkboxMatch?.[1] !== undefined) {
      const checked = checkboxMatch[1].toLowerCase() === "x";
      result.push({
        text: line,
        className: `md-line md-checkbox ${checked ? "md-checkbox-checked" : "md-checkbox-unchecked"}`,
        inFence: false,
      });
      continue;
    }

    result.push({
      text: line,
      className: "md-line",
      inFence: false,
    });
  }

  return result;
}

/**
 * Renders markdown-ish artifact text as React text nodes only. Raw HTML is
 * never interpreted, images (including remote images) are never rendered, and
 * links are created only for explicit https:// URLs.
 */
function renderSafeInline(line: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  const regex = new RegExp(LINK_OR_IMAGE.source, "g");
  while ((match = regex.exec(line)) !== null) {
    const [full, bang, label, href] = match;
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    if (bang === "!") {
      // Remote/local images are intentionally not rendered as images.
      nodes.push(full);
    } else if (href !== undefined && href.startsWith("https://") && (label ?? "").trim().length > 0) {
      nodes.push(
        <a
          key={`${keyPrefix}-link-${match.index}`}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="markdown-link"
        >
          {label}
        </a>,
      );
    } else {
      nodes.push(full);
    }
    lastIndex = match.index + full.length;
  }
  if (lastIndex < line.length) nodes.push(line.slice(lastIndex));
  return nodes.length > 0 ? nodes : [""];
}

export function MarkdownArtifact({
  artifact,
  maxChars = 16_000,
  maxLines = 800,
}: MarkdownArtifactProps) {
  if (artifact === null) {
    return (
      <div className="artifact-detail" data-testid="markdown-artifact-empty">
        <p className="empty">No artifact selected.</p>
      </div>
    );
  }

  const capChars = Math.max(1, Math.min(maxChars, ARTIFACT_LIMITS.maxDisplayChars));
  const rawContent = artifact.content;
  const unavailableReason =
    artifact.binary === true
      ? "binary content is not rendered"
      : artifact.limitReason === "oversized"
        ? "content exceeded the collector size limit"
        : rawContent === null
          ? "content is unavailable"
          : null;

  const source = rawContent ?? "";
  const charTruncated = source.length > capChars;
  const boundedSource = charTruncated ? source.slice(0, capChars) : source;
  const allLines = boundedSource.split(/\r?\n/);
  const lineTruncated = allLines.length > maxLines;
  const lines = lineTruncated ? allLines.slice(0, maxLines) : allLines;
  const displayTruncated =
    charTruncated || lineTruncated || artifact.truncated === true || unavailableReason !== null;

  const classifiedLines = classifyMarkdownLines(lines);

  return (
    <div
      className="artifact-detail"
      data-testid="markdown-artifact"
      data-path={artifact.path}
      data-kind={artifact.kind}
      data-truncated={displayTruncated ? "true" : "false"}
      data-binary={artifact.binary ? "true" : "false"}
    >
      <header className="artifact-detail-header">
        <div className="artifact-detail-path-row">
          <span
            className={`badge artifact-kind-badge artifact-kind-${artifact.kind}`}
            data-testid="markdown-kind"
          >
            {artifact.kind}
          </span>
          <code className="artifact-detail-path" data-testid="markdown-path">
            {artifact.path}
          </code>
          <CopyButton
            value={artifact.path}
            label={`Copy artifact path ${artifact.path}`}
            copiedLabel="Copied artifact path"
            testId="markdown-path-copy"
          />
        </div>
        <div className="artifact-detail-meta muted tabular-nums">
          revision {artifact.revision.slice(0, 12)}
          {artifact.sha256 ? ` · sha256 ${artifact.sha256.slice(0, 12)}…` : ""} ·{" "}
          {formatBytes(artifact.bytes)}
        </div>
      </header>

      {unavailableReason !== null ? (
        <p className="warning-banner" data-testid="markdown-unavailable">
          Artifact not rendered: {unavailableReason}.
        </p>
      ) : (
        <div className="markdown-artifact-text" data-testid="markdown-content">
          {lines.length === 0 || (lines.length === 1 && lines[0] === "") ? (
            <p className="empty" data-testid="markdown-empty-content">
              Artifact is empty.
            </p>
          ) : (
            classifiedLines.map((entry, index) => (
              <div key={`${index}-${entry.text.slice(0, 24)}`} className={entry.className}>
                {entry.inFence ? entry.text : renderSafeInline(entry.text, `l${index}`)}
                {"\n"}
              </div>
            ))
          )}
        </div>
      )}

      {displayTruncated ? (
        <p className="warning-banner" data-testid="markdown-truncated">
          {charTruncated
            ? `Content capped for display: showing ${boundedSource.length} of ${source.length} characters.`
            : lineTruncated
              ? `Document capped for display: showing ${lines.length} of ${allLines.length} lines.`
              : artifact.binary
                ? "Binary content omitted."
                : artifact.limitReason === "oversized"
                  ? `File is ${artifact.bytes} bytes and exceeds the collector limit.`
                  : "Artifact content was truncated by the collector."}
        </p>
      ) : null}
    </div>
  );
}
