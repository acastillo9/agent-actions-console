// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { UiTool } from "../state/run";
import { ToolActivity } from "./ToolActivity";

afterEach(() => cleanup());

function makeTool(overrides: Partial<UiTool> = {}): UiTool {
  return {
    id: "t1",
    name: "bash",
    args: { command: "pnpm test" },
    state: "completed",
    result: "All passed",
    updates: [],
    isError: false,
    durationMs: 142.4,
    startedAt: "2026-12-20T14:30:00.000Z",
    ...overrides,
  };
}

describe("ToolActivity", () => {
  it("renders empty state and zero total count badge", () => {
    render(<ToolActivity tools={[]} />);
    expect(screen.getByTestId("tool-activity")).toBeTruthy();
    expect(screen.getByTestId("tool-count-total").textContent).toBe("0");
    expect(screen.queryByTestId("tool-count-running")).toBeNull();
    expect(screen.queryByTestId("tool-count-error")).toBeNull();
    expect(screen.getByText(/No tool activity yet/i)).toBeTruthy();
  });

  it("renders header total, running, and error count badges accurately", () => {
    const tools: UiTool[] = [
      makeTool({ id: "t1", name: "read", state: "completed", durationMs: 12 }),
      makeTool({ id: "t2", name: "bash", state: "running", durationMs: undefined, result: undefined }),
      makeTool({ id: "t3", name: "edit", state: "error", isError: true, error: "Mismatch", durationMs: 88 }),
      makeTool({ id: "t4", name: "bash", state: "running", durationMs: undefined, result: undefined }),
    ];

    render(<ToolActivity tools={tools} />);

    expect(screen.getByTestId("tool-count-total").textContent).toBe("4");
    expect(screen.getByTestId("tool-count-running").textContent).toContain("2 running");
    expect(screen.getByTestId("tool-count-error").textContent).toContain("1 error");
  });

  it("renders status icons, exact tool name chips, tabular-nums duration pills, and CopyButtons per code block", () => {
    const tools: UiTool[] = [
      makeTool({
        id: "t-run",
        name: "bash",
        state: "running",
        args: { command: "pnpm lint" },
        updates: ["Running eslint…"],
        result: undefined,
        durationMs: undefined,
      }),
      makeTool({
        id: "t-ok",
        name: "read",
        state: "completed",
        args: { path: "README.md" },
        updates: [],
        result: "# Title",
        durationMs: 24.6,
      }),
      makeTool({
        id: "t-err",
        name: "edit",
        state: "error",
        isError: true,
        args: { path: "a.ts" },
        updates: [],
        result: "Conflict",
        error: "oldText not found",
        durationMs: 55,
      }),
    ];

    const { container } = render(<ToolActivity tools={tools} />);
    expect(container.querySelector("img")).toBeNull();

    const items = screen.getAllByTestId("tool-item");
    expect(items).toHaveLength(3);

    expect(items[0]?.getAttribute("data-tool-id")).toBe("t-run");
    expect(items[0]?.getAttribute("data-state")).toBe("running");
    expect(items[0]?.querySelector(".tool-status-dot")).not.toBeNull();

    expect(items[1]?.getAttribute("data-tool-id")).toBe("t-ok");
    expect(items[1]?.getAttribute("data-state")).toBe("completed");
    expect(items[1]?.querySelector(".tool-status-icon-completed svg")).not.toBeNull();

    expect(items[2]?.getAttribute("data-tool-id")).toBe("t-err");
    expect(items[2]?.getAttribute("data-state")).toBe("error");
    expect(items[2]?.querySelector(".tool-status-icon-error svg")).not.toBeNull();

    const names = screen.getAllByTestId("tool-name").map((el) => el.textContent);
    expect(names).toEqual(["bash", "read", "edit"]);

    const states = screen.getAllByTestId("tool-state");
    expect(states[0]?.textContent).toBe("running");
    expect(states[1]?.textContent).toBe("completed · 25ms");
    expect(states[1]?.className).toContain("tabular-nums");
    expect(states[2]?.textContent).toBe("error · 55ms");

    expect(screen.getAllByTestId("tool-args")).toHaveLength(3);
    expect(screen.getAllByTestId("tool-result")).toHaveLength(2);
    expect(screen.getByTestId("tool-error").textContent).toBe("oldText not found");

    // Copy buttons for: 3 args + 1 updates + 2 results = 6
    const copyButtons = screen.getAllByRole("button", { name: /^Copy /i });
    expect(copyButtons).toHaveLength(6);
  });
});
