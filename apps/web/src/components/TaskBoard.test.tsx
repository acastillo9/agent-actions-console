// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TaskBoard } from "./TaskBoard";
import { makeProjection } from "./workflowTestFixtures";

afterEach(() => cleanup());

describe("TaskBoard", () => {
  it("shows an empty state when no plan/ledger tasks exist", () => {
    render(<TaskBoard projection={null} />);
    expect(screen.getByTestId("task-board-empty").textContent).toContain("evidence, not proof");
  });

  it("renders checked, unchecked, duplicate, parked/deferred tasks with evidence source and parser notes", () => {
    const projection = makeProjection({
      tasks: [
        {
          id: "p:1",
          taskNumber: 1,
          title: "Add greeting flag",
          status: "pending",
          source: "inferred",
          artifactPath: "docs/superpowers/plans/p.md",
          line: 4,
          checked: false,
        },
        {
          id: "p:2",
          taskNumber: 2,
          title: "Document greeting",
          status: "completed",
          source: "inferred",
          artifactPath: "docs/superpowers/plans/p.md",
          line: 6,
          checked: true,
          evidence: "- [x] Document greeting",
        },
        {
          id: "p:3",
          taskNumber: 2,
          title: "Duplicate title",
          status: "completed",
          source: "inferred",
        },
        {
          id: "p:4",
          title: "Duplicate title",
          status: "parked",
          source: "inferred",
        },
        {
          id: "p:5",
          title: "Follow-up minor",
          status: "deferred",
          source: "inferred",
        },
      ],
      notes: ["Plan docs/superpowers/plans/p.md: 1 malformed checkbox line(s) ignored; raw artifact preserved."],
    });
    render(<TaskBoard projection={projection} />);
    const items = screen.getAllByTestId("task-item");
    expect(items).toHaveLength(5);
    expect(items[0]?.getAttribute("data-status")).toBe("pending");
    expect(items[1]?.getAttribute("data-status")).toBe("completed");
    expect(items[1]?.getAttribute("data-source")).toBe("inferred");
    expect(items.map((item) => item.textContent)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Task 1: Add greeting flag"),
        expect.stringContaining("Document greeting"),
      ]),
    );
    const duplicateTitles = screen
      .getAllByTestId("task-title")
      .filter((title) => title.textContent?.includes("Duplicate title"));
    expect(duplicateTitles).toHaveLength(2);
    expect(screen.getByTestId("task-notes").textContent).toContain("malformed checkbox");
    expect(screen.getByTestId("task-evidence").textContent).toBe("- [x] Document greeting");
  });

  it("renders in_progress and agent-reported todo_write tasks distinctly", () => {
    const projection = makeProjection({
      tasks: [
        {
          id: "todo:1",
          taskNumber: 1,
          title: "Build theme toggle",
          status: "in_progress",
          source: "reported",
          checked: false,
        },
      ],
    });
    render(<TaskBoard projection={projection} />);
    const item = screen.getByTestId("task-item");
    expect(item.getAttribute("data-status")).toBe("in_progress");
    expect(item.getAttribute("data-source")).toBe("reported");
    expect(item.textContent).toContain("[~]");
    expect(screen.getByTestId("task-title").textContent).toBe("Task 1: Build theme toggle");
  });

  it("renders malicious task titles as text only", () => {
    const projection = makeProjection({
      tasks: [
        {
          id: "x",
          title: '<img src=x onerror="alert(1)"><script>alert(1)</script>',
          status: "pending",
          source: "inferred",
        },
      ],
    });
    const { container } = render(<TaskBoard projection={projection} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByTestId("task-title").textContent).toContain("<img src=x");
  });
});
