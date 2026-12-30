// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PhaseStepper } from "./PhaseStepper";
import { makeProjection } from "./workflowTestFixtures";

afterEach(() => cleanup());

describe("PhaseStepper", () => {
  it("shows all pipeline phases as unknown with explicit unknown evidence when no reports exist", () => {
    const { container } = render(<PhaseStepper projection={null} />);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByTestId("phase-current").textContent).toContain("unknown");
    expect(screen.getByTestId("phase-current-source").textContent).toBe("unknown");
    for (const phase of [
      "brainstorming",
      "design_review",
      "planning",
      "plan_review",
      "execution",
      "review",
      "finishing",
      "complete",
    ]) {
      const step = screen.getByTestId(`phase-step-${phase}`);
      expect(step.getAttribute("data-source")).toBe("unknown");
      expect(step.getAttribute("data-status")).toBe("unknown");
      expect(screen.getByTestId(`phase-step-source-${phase}`).textContent).toBe("unknown");
    }
    expect(screen.queryByTestId("phase-conflicts")).toBeNull();
  });

  it("displays reported, observed, inferred, and unknown evidence distinctly with summaries and timestamps", () => {
    const projection = makeProjection({
      currentPhase: "design_review",
      currentPhaseSource: "reported",
    });
    projection.phases = projection.phases.map((entry) => {
      if (entry.phase === "brainstorming") {
        return {
          ...entry,
          status: "completed",
          source: "observed",
          summary: "Observed chat turn",
          updatedAt: "2026-12-20T01:00:00.000Z",
        };
      }
      if (entry.phase === "design_review") {
        return {
          ...entry,
          status: "waiting_for_approval",
          source: "reported",
          summary: "Design ready for approval",
          artifactPath: "docs/superpowers/specs/d.md",
          updatedAt: "2026-12-20T01:02:00.000Z",
          sourceToolCallId: "tool-1",
        };
      }
      if (entry.phase === "planning") {
        return {
          ...entry,
          status: "active",
          source: "inferred",
          summary: "Plan artifact observed (not approval)",
          updatedAt: "2026-12-20T01:03:00.000Z",
        };
      }
      return entry;
    });
    render(<PhaseStepper projection={projection} />);
    expect(screen.getByTestId("phase-step-design_review").getAttribute("aria-current")).toBe("step");
    expect(screen.getByTestId("phase-step-source-brainstorming").textContent).toBe("observed");
    expect(screen.getByTestId("phase-step-source-design_review").textContent).toBe("agent-reported");
    expect(screen.getByTestId("phase-step-source-planning").textContent).toBe("inferred");
    expect(screen.getByTestId("phase-step-source-execution").textContent).toBe("unknown");
    expect(screen.getByTestId("phase-step-status-design_review").textContent).toBe(
      "waiting_for_approval",
    );
    expect(screen.getByTestId("phase-summary-design_review").textContent).toBe(
      "Design ready for approval",
    );
    expect(screen.getByTestId("phase-step-design_review").textContent).toContain(
      "docs/superpowers/specs/d.md",
    );
    expect(screen.getByTestId("phase-step-design_review").textContent).toContain(
      "2026-12-20T01:02:00.000Z",
    );
  });

  it("renders vertical timeline indicator nodes across completed, waiting_for_approval, active, blocked, pending, and unknown statuses", () => {
    const projection = makeProjection({
      currentPhase: "planning",
      currentPhaseSource: "reported",
    });
    projection.phases = projection.phases.map((entry) => {
      switch (entry.phase) {
        case "brainstorming":
          return { ...entry, status: "completed", source: "reported", updatedAt: "2026-12-20T01:00:00.000Z" };
        case "design_review":
          return {
            ...entry,
            status: "waiting_for_approval",
            source: "reported",
            artifactPath: "docs/superpowers/specs/demo.md",
            updatedAt: "2026-12-20T01:01:00.000Z",
          };
        case "planning":
          return { ...entry, status: "active", source: "reported", updatedAt: "2026-12-20T01:02:00.000Z" };
        case "plan_review":
          return { ...entry, status: "blocked", source: "reported", updatedAt: "2026-12-20T01:03:00.000Z" };
        case "execution":
          return { ...entry, status: "pending", source: "reported", updatedAt: "2026-12-20T01:04:00.000Z" };
        default:
          return entry;
      }
    });

    const { container } = render(<PhaseStepper projection={projection} />);
    expect(container.querySelector("ol.phase-timeline")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();

    const completedNode = screen
      .getByTestId("phase-step-brainstorming")
      .querySelector('[data-node-status="completed"]');
    expect(completedNode).not.toBeNull();
    expect(completedNode?.querySelector("svg")).not.toBeNull();

    const waitingNode = screen
      .getByTestId("phase-step-design_review")
      .querySelector('[data-node-status="waiting_for_approval"]');
    expect(waitingNode).not.toBeNull();

    const artifactChip = screen
      .getByTestId("phase-step-design_review")
      .querySelector("code.phase-artifact-chip");
    expect(artifactChip?.textContent).toBe("docs/superpowers/specs/demo.md");

    const activeNode = screen
      .getByTestId("phase-step-planning")
      .querySelector('[data-node-status="active"]');
    expect(activeNode).not.toBeNull();
    expect(screen.getByTestId("phase-step-planning").getAttribute("aria-current")).toBe("step");

    const blockedNode = screen
      .getByTestId("phase-step-plan_review")
      .querySelector('[data-node-status="blocked"]');
    expect(blockedNode).not.toBeNull();
    expect(blockedNode?.querySelector("svg")).not.toBeNull();

    const pendingNode = screen
      .getByTestId("phase-step-execution")
      .querySelector('[data-node-status="pending"]');
    expect(pendingNode).not.toBeNull();

    const unknownNode = screen
      .getByTestId("phase-step-complete")
      .querySelector('[data-node-status="unknown"]');
    expect(unknownNode).not.toBeNull();
  });

  it("renders blocked state and conflicting reports without hiding evidence", () => {
    const projection = makeProjection({
      currentPhase: "blocked",
      currentPhaseSource: "reported",
      conflicts: [
        {
          id: "c1",
          summary: "Conflicting phase reports for design_review",
          sourceSequences: [2, 5],
        },
      ],
    });
    projection.phases = projection.phases.map((entry) =>
      entry.phase === "blocked"
        ? {
            ...entry,
            status: "blocked",
            source: "reported",
            summary: "Waiting on repository permission",
            updatedAt: "2026-12-20T01:04:00.000Z",
          }
        : entry,
    );
    render(<PhaseStepper projection={projection} />);
    expect(screen.getByTestId("phase-current").textContent).toContain("blocked");
    expect(screen.getByTestId("phase-blocked-note").textContent).toContain(
      "Waiting on repository permission",
    );
    expect(screen.getByTestId("phase-conflict").textContent).toContain("Conflicting phase reports");
  });
});
