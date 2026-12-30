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

  it("applies status, severity, artifact kind, and summary box classes while rendering text safely", () => {
    const reviewArtifact = makeArtifact({
      path: ".superpowers/sdd/demo/review.diff",
      kind: "review",
      content: "review",
    });
    const testArtifact = makeArtifact({
      path: ".superpowers/sdd/demo/tests.log",
      kind: "test",
      content: "log",
    });
    const projection = makeProjection({
      findings: [
        {
          id: "f-crit",
          summary: "<script>alert(1)</script> Critical API break",
          status: "ruled",
          severity: "critical",
          source: "inferred",
        },
        {
          id: "f-imp",
          summary: "<img src=x onerror=alert(1)> Important concern",
          status: "parked",
          severity: "important",
          source: "reported",
        },
        {
          id: "f-min",
          summary: "Minor style follow-up",
          status: "deferred",
          severity: "minor",
          source: "inferred",
        },
      ],
      finish: {
        ...makeProjection().finish,
        parked: ["<img src=x onerror=alert(1)> Important concern"],
        deferred: ["Minor style follow-up"],
      },
    });

    const { container } = render(
      <ReviewTimeline
        projection={projection}
        artifacts={{ [reviewArtifact.path]: reviewArtifact, [testArtifact.path]: testArtifact }}
      />,
    );

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();

    const statusBadges = screen.getAllByTestId("review-finding-status");
    expect(statusBadges[0]?.classList.contains("finding-status-ruled")).toBe(true);
    expect(statusBadges[1]?.classList.contains("finding-status-parked")).toBe(true);
    expect(statusBadges[2]?.classList.contains("finding-status-deferred")).toBe(true);

    const severityBadges = screen.getAllByTestId("review-finding-severity");
    expect(severityBadges[0]?.classList.contains("finding-severity-critical")).toBe(true);
    expect(severityBadges[1]?.classList.contains("finding-severity-important")).toBe(true);
    expect(severityBadges[2]?.classList.contains("finding-severity-minor")).toBe(true);

    expect(container.querySelector(".artifact-kind-review")).not.toBeNull();
    expect(container.querySelector(".artifact-kind-test")).not.toBeNull();
    expect(screen.getByTestId("review-parked").classList.contains("review-summary-parked")).toBe(true);
    expect(screen.getByTestId("review-deferred").classList.contains("review-summary-deferred")).toBe(true);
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
