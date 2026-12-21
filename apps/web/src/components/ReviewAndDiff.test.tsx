// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DiffPanel } from "./DiffPanel";
import { ReviewTimeline } from "./ReviewTimeline";
import { makeArtifact, makeProjection } from "./workflowTestFixtures";

afterEach(() => cleanup());

describe("ReviewTimeline", () => {
  it("shows empty state and renders ruled/parked/deferred findings plus review/test artifacts with evidence sources", () => {
    const { rerender } = render(<ReviewTimeline projection={null} artifacts={{}} />);
    expect(screen.getByTestId("review-empty")).toBeTruthy();

    const reviewArtifact = makeArtifact({
      path: ".superpowers/sdd/demo/review-abc..def.diff",
      kind: "review",
      content: "review package",
    });
    const testArtifact = makeArtifact({
      path: ".superpowers/sdd/demo/task-1-tests.log",
      kind: "test",
      content: "test log",
      truncated: true,
    });
    const projection = makeProjection({
      findings: [
        {
          id: "f1",
          summary: "Changed public API",
          status: "ruled",
          source: "inferred",
          artifactPath: ".superpowers/sdd/demo/progress.md",
          line: 4,
        },
        {
          id: "f2",
          summary: "Minor naming nit",
          status: "parked",
          source: "inferred",
          artifactPath: ".superpowers/sdd/demo/progress.md",
          line: 5,
        },
        {
          id: "f3",
          summary: "Add more examples",
          status: "deferred",
          severity: "minor",
          source: "inferred",
        },
      ],
      finish: {
        ...makeProjection().finish,
        parked: ["Minor naming nit"],
        deferred: ["Add more examples"],
      },
    });
    rerender(
      <ReviewTimeline
        projection={projection}
        artifacts={{ [reviewArtifact.path]: reviewArtifact, [testArtifact.path]: testArtifact }}
      />,
    );
    const findings = screen.getAllByTestId("review-finding");
    expect(findings.map((finding) => finding.getAttribute("data-status"))).toEqual([
      "ruled",
      "parked",
      "deferred",
    ]);
    expect(findings[1]?.textContent).toContain("Minor naming nit");
    expect(screen.getAllByTestId("review-artifact")).toHaveLength(2);
    expect(screen.getByTestId("review-parked").textContent).toContain("Minor naming nit");
    expect(screen.getByTestId("review-deferred").textContent).toContain("Add more examples");
  });
});

describe("DiffPanel", () => {
  it("shows empty state when no diff artifact exists", () => {
    render(<DiffPanel projection={null} artifacts={{}} />);
    expect(screen.getByTestId("diff-empty").textContent).toContain("No working tree diff captured");
  });

  it("renders safe diff text, branch/commit metadata, truncation, and binary notice", () => {
    const diff = makeArtifact({
      path: ".agent-actions-console/git-diff.patch",
      kind: "diff",
      synthetic: true,
      content: "diff --git a/x b/x\n+<script>alert(1)</script>\n",
      gitRef: { branch: "feature/demo", commit: "c".repeat(40) },
    });
    const projection = makeProjection({
      finish: { ...makeProjection().finish, branch: "feature/demo", commit: "c".repeat(40) },
    });
    const { container, rerender } = render(
      <DiffPanel projection={projection} artifacts={{ [diff.path]: diff }} />,
    );
    expect(screen.getByTestId("diff-content").textContent).toContain("+<script>alert(1)</script>");
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByTestId("diff-panel").textContent).toContain("feature/demo");
    expect(screen.getByTestId("diff-panel").textContent).toContain("cccccccccccc");

    const huge = makeArtifact({
      path: ".agent-actions-console/git-diff.patch",
      kind: "diff",
      synthetic: true,
      content: "x".repeat(600),
      truncated: true,
      limitReason: "content_limit",
      binary: true,
    });
    rerender(<DiffPanel projection={projection} artifacts={{ [huge.path]: huge }} maxChars={120} />);
    expect(screen.getByTestId("diff-binary").textContent).toContain("Binary changes detected");
    expect(screen.getByTestId("diff-truncated").textContent).toContain("capped for display");
    expect(screen.getByTestId("diff-content").textContent?.length).toBeLessThanOrEqual(120);
  });

  it("shows empty content state for an empty diff artifact and empty project state when no diff exists", () => {
    const emptyDiff = makeArtifact({
      path: ".agent-actions-console/git-diff.patch",
      kind: "diff",
      synthetic: true,
      content: "",
    });
    render(
      <DiffPanel
        projection={makeProjection()}
        artifacts={{ [emptyDiff.path]: emptyDiff }}
      />,
    );
    expect(screen.getByTestId("diff-empty-content").textContent).toContain(
      "No working tree changes",
    );
  });
});
