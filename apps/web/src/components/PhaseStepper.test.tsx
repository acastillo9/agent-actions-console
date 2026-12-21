// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PhaseStepper } from "./PhaseStepper";
import { makeProjection } from "./workflowTestFixtures";

afterEach(() => cleanup());

describe("PhaseStepper", () => {
  it("shows all pipeline phases as unknown with explicit unknown evidence when no reports exist", () => {
    render(<PhaseStepper projection={null} />);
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
