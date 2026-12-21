import type { ReactNode } from "react";
import {
  ARTIFACT_LIMITS,
  type WorkflowArtifactSnapshot,
} from "@agent-actions-console/protocol";

export interface MarkdownArtifactProps {
  artifact: WorkflowArtifactSnapshot | null;
  maxChars?: number;
  maxLines?: number;
}

const LINK_OR_IMAGE = /(!?)\[([^\]]*)\]\(([^)\s]+)\)/g;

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
        <code data-testid="markdown-path">{artifact.path}</code>
        <span className="badge" data-testid="markdown-kind">
          {artifact.kind}
        </span>
        <span className="muted">
          revision {artifact.revision.slice(0, 12)}
          {artifact.sha256 ? ` · sha256 ${artifact.sha256.slice(0, 12)}…` : ""} · {artifact.bytes} B
        </span>
      </header>

      {unavailableReason !== null ? (
        <p className="warning-banner" data-testid="markdown-unavailable">
          Artifact not rendered: {unavailableReason}.
        </p>
      ) : (
        <div className="markdown-artifact-text" data-testid="markdown-content">
          {lines.map((line, index) => {
            const isHeading = /^#{1,6}\s+/.test(line);
            const isCheckbox = /^\s*[-*]\s+\[[ xX]\]\s+/.test(line);
            const className = isHeading
              ? "md-line md-heading"
              : isCheckbox
                ? "md-line md-checkbox"
                : "md-line";
            return (
              <div key={`${index}-${line.slice(0, 24)}`} className={className}>
                {renderSafeInline(line, `l${index}`)}
                {"\n"}
              </div>
            );
          })}
          {lines.length === 0 || (lines.length === 1 && lines[0] === "") ? (
            <p className="empty" data-testid="markdown-empty-content">
              Artifact is empty.
            </p>
          ) : null}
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
