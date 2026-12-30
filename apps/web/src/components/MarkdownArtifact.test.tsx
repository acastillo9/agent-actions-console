// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownArtifact } from "./MarkdownArtifact";
import { makeArtifact } from "./workflowTestFixtures";

afterEach(() => cleanup());

describe("MarkdownArtifact safe rendering", () => {
  it("renders raw HTML, scripts, iframes, javascript/data links, and remote images as text only", () => {
    const artifact = makeArtifact({
      content: [
        "# Design",
        '<img src=x onerror="window.__xss=1">',
        "<script>window.__xss=2</script>",
        '<iframe src="https://example.com/x"></iframe>',
        "[javascript link](javascript:alert(1))",
        "[data link](data:text/html,<script>alert(1)</script>)",
        "![remote image](https://example.com/remote.png)",
        "[safe https link](https://github.com/acme/target/pull/1)",
        "[protocol-relative](//evil.example/x)",
      ].join("\n"),
    });
    const { container } = render(<MarkdownArtifact artifact={artifact} />);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    const links = [...container.querySelectorAll("a")];
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("https://github.com/acme/target/pull/1");
    expect(links[0]?.getAttribute("rel")).toContain("noopener");
    expect(screen.getByTestId("markdown-content").textContent).toContain("<script>window.__xss=2</script>");
    expect(screen.getByTestId("markdown-content").textContent).toContain(
      "![remote image](https://example.com/remote.png)",
    );
    expect(screen.getByTestId("markdown-content").textContent).toContain(
      "[javascript link](javascript:alert(1))",
    );
  });

  it("caps large documents and surfaces truncation", () => {
    const content = `${"line of safe text\n".repeat(300)}END`;
    const artifact = makeArtifact({ content });
    render(<MarkdownArtifact artifact={artifact} maxChars={100} maxLines={5} />);
    expect(screen.getByTestId("markdown-truncated").textContent).toContain("capped for display");
    expect(screen.getByTestId("markdown-content").textContent).not.toContain("END");
    expect(screen.getByTestId("markdown-artifact").getAttribute("data-truncated")).toBe("true");
  });

  it("shows truncation notice from collector metadata and safe unavailable states for binary/oversized", () => {
    render(
      <MarkdownArtifact
        artifact={makeArtifact({
          content: "short",
          truncated: true,
          limitReason: "content_limit",
        })}
      />,
    );
    expect(screen.getByTestId("markdown-truncated")).toBeTruthy();

    cleanup();
    const binary = makeArtifact({
      content: null,
      binary: true,
      truncated: true,
      limitReason: "binary",
      bytes: 6,
    });
    render(<MarkdownArtifact artifact={binary} />);
    expect(screen.getByTestId("markdown-unavailable").textContent).toContain("binary");
    expect(screen.getByTestId("markdown-artifact").getAttribute("data-binary")).toBe("true");
    expect(screen.queryByTestId("markdown-content")).toBeNull();

    cleanup();
    const oversized = makeArtifact({
      content: null,
      binary: false,
      truncated: true,
      limitReason: "oversized",
      bytes: 5_000_000,
    });
    render(<MarkdownArtifact artifact={oversized} />);
    expect(screen.getByTestId("markdown-unavailable").textContent).toContain("size limit");
    expect(screen.getByTestId("markdown-truncated").textContent).toContain("5000000 bytes");
  });

  it("handles null, empty, and heading/checkbox lines safely", () => {
    const { container } = render(<MarkdownArtifact artifact={null} />);
    expect(screen.getByTestId("markdown-artifact-empty")).toBeTruthy();
    cleanup();
    const { container: emptyContainer } = render(
      <MarkdownArtifact artifact={makeArtifact({ content: "" })} />,
    );
    expect(screen.getByTestId("markdown-empty-content")).toBeTruthy();
    expect(emptyContainer.querySelectorAll(".md-line")).toHaveLength(0);
    cleanup();
    render(
      <MarkdownArtifact
        artifact={makeArtifact({ content: "# Heading\n- [x] checked\nplain" })}
      />,
    );
    expect(container.ownerDocument.querySelectorAll(".md-heading").length).toBe(1);
    expect(container.ownerDocument.querySelectorAll(".md-checkbox").length).toBe(1);
  });

  it("styles heading levels, checked/unchecked checkboxes, and fenced code blocks without interpreting HTML or markdown inside fences", () => {
    const artifact = makeArtifact({
      kind: "plan",
      content: [
        "# Top Heading",
        "## Section Heading",
        "### Subsection Heading",
        "#### Detail Heading",
        "- [x] Completed task",
        "- [ ] Pending task",
        "```bash",
        "# shell comment inside fence",
        "- [ ] not a checkbox inside fence",
        "[not a link](https://example.com/inside-fence)",
        "<script>alert(1)</script><img src=x onerror=alert(1)>",
        "```",
        "~~~",
        "## tilde fence line",
        "~~~",
        "[outside link](https://example.com/outside)",
      ].join("\n"),
    });

    const { container } = render(<MarkdownArtifact artifact={artifact} />);

    // Heading levels outside code fences preserve .md-heading plus level-specific classes
    expect(container.querySelectorAll(".md-heading")).toHaveLength(4);
    expect(container.querySelectorAll(".md-heading-1")).toHaveLength(1);
    expect(container.querySelectorAll(".md-heading-2")).toHaveLength(1);
    expect(container.querySelectorAll(".md-heading-3")).toHaveLength(1);
    expect(container.querySelectorAll(".md-heading-sub")).toHaveLength(1);

    // Checkboxes outside code fences preserve .md-checkbox plus checked/unchecked variants
    expect(container.querySelectorAll(".md-checkbox")).toHaveLength(2);
    expect(container.querySelectorAll(".md-checkbox-checked")).toHaveLength(1);
    expect(container.querySelectorAll(".md-checkbox-unchecked")).toHaveLength(1);

    // Fenced code blocks (backtick + tilde) receive .md-code-fence and block markdown/HTML interpretation
    const fenceLines = container.querySelectorAll(".md-code-fence");
    expect(fenceLines).toHaveLength(9);
    expect(container.querySelectorAll(".md-code-fence-delim")).toHaveLength(4);
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();

    // Only the link outside the fence becomes an <a>; the link inside the fence stays plain text
    const links = [...container.querySelectorAll("a")];
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("https://example.com/outside");
    expect(screen.getByTestId("markdown-content").textContent).toContain(
      "[not a link](https://example.com/inside-fence)",
    );

    // Kind badge carries semantic kind class
    const kindBadge = screen.getByTestId("markdown-kind");
    expect(kindBadge.classList.contains("artifact-kind-badge")).toBe(true);
    expect(kindBadge.classList.contains("artifact-kind-plan")).toBe(true);
  });

  it("provides a sibling CopyButton for artifact path without altering markdown-path text", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const artifact = makeArtifact({
      path: "docs/superpowers/specs/2026-12-20-inspector.md",
      kind: "spec",
      content: "# Spec\n",
    });

    render(<MarkdownArtifact artifact={artifact} />);

    const pathEl = screen.getByTestId("markdown-path");
    const copyBtn = screen.getByTestId("markdown-path-copy");
    expect(pathEl.textContent).toBe("docs/superpowers/specs/2026-12-20-inspector.md");
    expect(pathEl.contains(copyBtn)).toBe(false);

    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("docs/superpowers/specs/2026-12-20-inspector.md");
    });
  });
});
