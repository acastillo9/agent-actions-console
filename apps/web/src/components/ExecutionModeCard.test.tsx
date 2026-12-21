// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ExecutionModeCard } from "./ExecutionModeCard";
import { makeProjection } from "./workflowTestFixtures";

afterEach(() => cleanup());

describe("ExecutionModeCard", () => {
  it("shows inline baseline when projection is not yet reported", () => {
    render(<ExecutionModeCard projection={null} />);
    expect(screen.getByTestId("execution-mode-selected").textContent).toContain("inline");
    expect(screen.getByTestId("execution-mode-unknown").textContent).toContain("unknown");
  });

  it("reports missing subagent/task capabilities honestly and switches only when observed", () => {
    const missing = makeProjection({
      execution: {
        selectedMode: "inline",
        source: "observed",
        subagentAvailable: false,
        taskToolAvailable: false,
        notes: [
          "Requested subagent execution mode, but no subagent tool is available; using inline executing-plans.",
          "No task/todo tool detected; plan checkboxes and SDD ledger lines are parsed as evidence, not proof.",
        ],
      },
    });
    const { rerender } = render(<ExecutionModeCard projection={missing} />);
    expect(screen.getByTestId("execution-mode-selected").textContent).toContain("inline");
    expect(screen.getByTestId("execution-mode-subagent").textContent).toContain("unavailable");
    expect(screen.getByTestId("execution-mode-task").textContent).toContain("unavailable");
    expect(screen.getAllByTestId("execution-mode-note")).toHaveLength(2);

    const available = makeProjection({
      execution: {
        selectedMode: "subagent",
        source: "observed",
        subagentAvailable: true,
        taskToolAvailable: true,
        notes: [],
      },
    });
    rerender(<ExecutionModeCard projection={available} />);
    expect(screen.getByTestId("execution-mode-selected").textContent).toContain("subagent");
    expect(screen.getByTestId("execution-mode-subagent").textContent).toContain("observed available");
    expect(screen.getByTestId("execution-mode-task").textContent).toContain("observed available");
  });
});
