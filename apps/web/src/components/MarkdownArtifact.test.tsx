// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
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
    render(<MarkdownArtifact artifact={makeArtifact({ content: "" })} />);
    expect(screen.getByTestId("markdown-empty-content")).toBeTruthy();
    cleanup();
    render(
      <MarkdownArtifact
        artifact={makeArtifact({ content: "# Heading\n- [x] checked\nplain" })}
      />,
    );
    expect(container.ownerDocument.querySelectorAll(".md-heading").length).toBe(1);
    expect(container.ownerDocument.querySelectorAll(".md-checkbox").length).toBe(1);
  });
});
