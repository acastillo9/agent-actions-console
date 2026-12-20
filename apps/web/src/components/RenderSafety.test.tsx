// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { UiMessage, UiTool } from "../state/run";
import { Conversation } from "./Conversation";
import { ToolActivity } from "./ToolActivity";

afterEach(() => cleanup());

describe("render safety", () => {
  it("renders agent markdown/HTML as text instead of injecting DOM", () => {
    const message: UiMessage = {
      id: "m1",
      role: "assistant",
      text: '<img src=x onerror="alert(1)"> <script>window.pwned = true</script> **bold**',
      thinking: "",
      blocks: {},
      streaming: false,
      createdAt: "2026-12-20T00:00:00.000Z",
    };
    const { container } = render(<Conversation messages={[message]} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getByTestId("assistant-text").textContent).toContain("<script>");
    expect(screen.getByTestId("assistant-text").textContent).toContain("**bold**");
  });

  it("renders tool payload text without injecting HTML", () => {
    const tool: UiTool = {
      id: "t1",
      name: "bash",
      args: '<iframe src="javascript:alert(1)"></iframe>',
      state: "completed",
      result: "<b>result</b>",
      updates: [],
      isError: false,
      startedAt: "2026-12-20T00:00:00.000Z",
    };
    const { container } = render(<ToolActivity tools={[tool]} />);
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(screen.getByTestId("tool-args").textContent).toContain("<iframe");
    expect(screen.getByTestId("tool-result").textContent).toContain("<b>result</b>");
  });
});
