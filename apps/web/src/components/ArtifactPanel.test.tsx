// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactPanel } from "./ArtifactPanel";
import { makeArtifact, makeProjection } from "./workflowTestFixtures";

afterEach(() => cleanup());

describe("ArtifactPanel", () => {
  it("shows empty state and count-limit omissions", () => {
    const { rerender } = render(<ArtifactPanel projection={null} artifacts={{}} />);
    expect(screen.getByTestId("artifact-empty")).toBeTruthy();
    const projection = makeProjection({
      artifactLimit: { discovered: 40, omitted: 8, limit: 32 },
    });
    rerender(<ArtifactPanel projection={projection} artifacts={{}} />);
    expect(screen.getByTestId("artifact-limit-notice").textContent).toContain("8 additional artifacts");
    expect(screen.getByTestId("artifact-limit-notice").textContent).toContain("32-artifact limit");
  });

  it("lists artifacts with metadata and safely renders the selected artifact", () => {
    const spec = makeArtifact({
      path: "docs/superpowers/specs/design.md",
      kind: "spec",
      content: "# Design\n<img src=x onerror=alert(1)>\n",
    });
    const plan = makeArtifact({
      path: "docs/superpowers/plans/plan.md",
      kind: "plan",
      content: "# Plan\n- [ ] task\n",
      truncated: true,
      binary: false,
      limitReason: "content_limit",
      revision: "b".repeat(64),
      sha256: "b".repeat(64),
    });
    const projection = makeProjection({
      artifacts: [
        {
          path: spec.path,
          kind: "spec",
          revision: spec.revision,
          sha256: spec.sha256,
          bytes: spec.bytes,
          truncated: false,
          binary: false,
        },
        {
          path: plan.path,
          kind: "plan",
          revision: plan.revision,
          sha256: plan.sha256,
          bytes: plan.bytes,
          truncated: true,
          binary: false,
          limitReason: "content_limit",
        },
      ],
    });
    const { container } = render(
      <ArtifactPanel projection={projection} artifacts={{ [spec.path]: spec, [plan.path]: plan }} />,
    );
    const items = screen.getAllByTestId("artifact-item");
    expect(items).toHaveLength(2);
    expect(items[0]?.getAttribute("aria-pressed")).toBe("true");
    // Paths are sorted; select the design spec explicitly.
    const specButton = items.find(
      (item) => item.getAttribute("data-path") === "docs/superpowers/specs/design.md",
    );
    fireEvent.click(specButton!);
    expect(screen.getByTestId("markdown-path").textContent).toBe(
      "docs/superpowers/specs/design.md",
    );
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByTestId("markdown-content").textContent).toContain(
      "<img src=x onerror=alert(1)>",
    );

    const planButton = items.find((item) => item.getAttribute("data-path") === plan.path);
    fireEvent.click(planButton!);
    expect(screen.getByTestId("markdown-path").textContent).toBe("docs/superpowers/plans/plan.md");
    expect(screen.getByTestId("markdown-truncated")).toBeTruthy();
  });

  it("shows binary and oversized artifacts as safe notices instead of binary content", () => {
    const binary = makeArtifact({
      path: "docs/superpowers/specs/bin.md",
      kind: "spec",
      content: null,
      binary: true,
      truncated: true,
      limitReason: "binary",
    });
    render(<ArtifactPanel projection={makeProjection()} artifacts={{ [binary.path]: binary }} />);
    expect(screen.getByTestId("markdown-unavailable").textContent).toContain("binary");
  });

  it("applies color-coded artifact kind classes for all artifact kinds", () => {
    const kinds = ["spec", "plan", "ledger", "review", "test", "diff", "other"] as const;
    const snapshots = Object.fromEntries(
      kinds.map((kind, index) => {
        const artifact = makeArtifact({
          path: `artifacts/${index}-${kind}.md`,
          kind,
          content: `# ${kind}\n`,
        });
        return [artifact.path, artifact];
      }),
    );

    render(<ArtifactPanel projection={makeProjection()} artifacts={snapshots} />);

    const badges = screen.getAllByTestId("artifact-kind");
    expect(badges).toHaveLength(kinds.length);
    for (const kind of kinds) {
      const badge = badges.find((el) => el.textContent === kind);
      expect(badge).toBeTruthy();
      expect(badge?.classList.contains("artifact-kind-badge")).toBe(true);
      expect(badge?.classList.contains(`artifact-kind-${kind}`)).toBe(true);
    }
  });
});
