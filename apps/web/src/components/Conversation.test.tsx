// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { UiMessage } from "../state/run";
import { Conversation } from "./Conversation";

afterEach(() => cleanup());

function makeMessage(overrides: Partial<UiMessage> = {}): UiMessage {
  return {
    id: "m1",
    role: "assistant",
    text: "Hello operator",
    thinking: "",
    blocks: {},
    streaming: false,
    createdAt: "2026-12-20T14:35:00.000Z",
    ...overrides,
  };
}

describe("Conversation", () => {
  it("renders empty state and zero message count pill", () => {
    render(<Conversation messages={[]} />);
    expect(screen.getByTestId("conversation")).toBeTruthy();
    expect(screen.getByTestId("conversation-count").textContent).toBe("0");
    expect(screen.getByText(/No messages yet/i)).toBeTruthy();
  });

  it("renders distinct User and Pi cards with timestamps, sibling CopyButtons, and exact textContent", () => {
    const messages: UiMessage[] = [
      makeMessage({
        id: "u1",
        role: "user",
        text: "Run the test suite",
        createdAt: "2026-12-20T14:30:00.000Z",
      }),
      makeMessage({
        id: "a1",
        role: "assistant",
        text: "Running tests now.",
        streaming: true,
        createdAt: "2026-12-20T14:30:05.000Z",
      }),
    ];

    const { container } = render(<Conversation messages={messages} />);

    expect(screen.getByTestId("conversation-count").textContent).toBe("2");
    expect(container.querySelector("img")).toBeNull();

    const userCard = screen.getByTestId("message-user");
    expect(userCard.textContent).toContain("You");
    expect(screen.getByTestId("user-text").textContent).toBe("Run the test suite");
    expect(userCard.querySelector("time")?.getAttribute("dateTime")).toBe(
      "2026-12-20T14:30:00.000Z",
    );

    const assistantCard = screen.getByTestId("message-assistant");
    expect(assistantCard.textContent).toContain("Pi");
    expect(assistantCard.querySelector(".message-role-icon svg")).not.toBeNull();
    expect(screen.getByTestId("assistant-text").textContent).toBe("Running tests now.");
    expect(screen.getByTestId("streaming-indicator")).toBeTruthy();

    // Per-message CopyButtons live in headers as siblings so message text stays exact
    const copyButtons = screen.getAllByRole("button", { name: /Copy (user|Pi) message/i });
    expect(copyButtons).toHaveLength(2);
    expect(screen.getByTestId("user-text").querySelector("button")).toBeNull();
    expect(screen.getByTestId("assistant-text").querySelector("button")).toBeNull();
  });

  it("defaults to Sans typography and toggles cleanly between Sans and Mono", () => {
    render(<Conversation messages={[makeMessage()]} />);

    const section = screen.getByTestId("conversation");
    const sansButton = screen.getByRole("button", { name: "Sans" });
    const monoButton = screen.getByRole("button", { name: "Mono" });

    expect(section.getAttribute("data-font-mode")).toBe("sans");
    expect(sansButton.getAttribute("aria-pressed")).toBe("true");
    expect(monoButton.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(monoButton);
    expect(section.getAttribute("data-font-mode")).toBe("mono");
    expect(sansButton.getAttribute("aria-pressed")).toBe("false");
    expect(monoButton.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(sansButton);
    expect(section.getAttribute("data-font-mode")).toBe("sans");
    expect(sansButton.getAttribute("aria-pressed")).toBe("true");
    expect(monoButton.getAttribute("aria-pressed")).toBe("false");
  });

  it("renders Thinking disclosure with line-count hint and preserves error/truncated/aborted notices", () => {
    const messages: UiMessage[] = [
      makeMessage({
        id: "a2",
        role: "assistant",
        text: "Partial output",
        thinking: "Line one\nLine two\nLine three",
        truncated: true,
        errorMessage: "Provider timeout",
        stopReason: "aborted",
      }),
    ];

    render(<Conversation messages={messages} />);

    const thinking = screen.getByText(/Thinking/i).closest("details");
    expect(thinking).not.toBeNull();
    expect(thinking?.textContent).toContain("3 lines");
    expect(thinking?.querySelector("pre")?.textContent).toBe("Line one\nLine two\nLine three");
    expect(screen.getByTestId("message-error").textContent).toBe("Provider timeout");
    expect(screen.getByText(/Output truncated/i)).toBeTruthy();
    expect(screen.getByText(/Run aborted by operator/i)).toBeTruthy();
  });

  it("auto-scrolls when near bottom, shows Jump to latest when scrolled up, and jumps back on click", () => {
    const first = makeMessage({ id: "m1", text: "First chunk", streaming: true });
    const { container, rerender } = render(<Conversation messages={[first]} />);

    const scroller = container.querySelector(".messages") as HTMLDivElement;
    expect(scroller).not.toBeNull();

    let currentScrollTop = 700;
    let currentScrollHeight = 1000;
    const currentClientHeight = 300;

    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => currentScrollHeight,
    });
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      get: () => currentClientHeight,
    });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => currentScrollTop,
      set: (value: number) => {
        currentScrollTop = value;
      },
    });

    // Near bottom: no Jump to latest button, and streaming updates auto-scroll
    expect(screen.queryByTestId("jump-to-latest")).toBeNull();
    currentScrollHeight = 1200;
    rerender(
      <Conversation
        messages={[makeMessage({ id: "m1", text: "First chunk + more", streaming: true })]}
      />,
    );
    expect(currentScrollTop).toBe(1200);
    expect(screen.queryByTestId("jump-to-latest")).toBeNull();

    // Operator scrolls up: button appears, and streaming updates do not yank scrollTop
    currentScrollTop = 120;
    fireEvent.scroll(scroller);
    const jumpButton = screen.getByTestId("jump-to-latest");
    expect(jumpButton.textContent).toContain("Jump to latest");

    currentScrollHeight = 1500;
    rerender(
      <Conversation
        messages={[
          makeMessage({ id: "m1", text: "First chunk + more + even more", streaming: true }),
        ]}
      />,
    );
    expect(currentScrollTop).toBe(120);
    expect(screen.getByTestId("jump-to-latest")).toBeTruthy();

    // Clicking Jump to latest scrolls to bottom and hides the button
    fireEvent.click(jumpButton);
    expect(currentScrollTop).toBe(1500);
    expect(screen.queryByTestId("jump-to-latest")).toBeNull();
  });
});
