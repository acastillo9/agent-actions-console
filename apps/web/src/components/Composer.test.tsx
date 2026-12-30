// @vitest-environment jsdom
import { LIMITS } from "@agent-actions-console/protocol";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer";

afterEach(() => cleanup());

function setTextarea(value: string): void {
  const textarea = screen.getByTestId("composer-input") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value } });
}

describe("Composer", () => {
  it("disables input until the run is ready and sends plain prompts while idle", () => {
    const onSend = vi.fn(() => true);
    const { rerender } = render(
      <Composer connected runStatus="not_started" onSend={onSend} />,
    );
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).disabled).toBe(true);

    rerender(<Composer connected runStatus="ready" onSend={onSend} />);
    setTextarea("  hello Pi  ");
    fireEvent.click(screen.getByTestId("composer-send"));
    expect(onSend).toHaveBeenCalledWith("hello Pi", "prompt");
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("");
  });

  it("requires explicit steer or follow-up selection while streaming", () => {
    const onSend = vi.fn(() => true);
    render(<Composer connected runStatus="streaming" onSend={onSend} />);
    setTextarea("change direction");
    const send = screen.getByTestId("composer-send") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("composer-mode-steer"));
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    expect(onSend).toHaveBeenCalledWith("change direction", "steer");
  });

  it("sends follow-up when follow-up is selected during streaming", () => {
    const onSend = vi.fn(() => true);
    render(<Composer connected runStatus="streaming" onSend={onSend} />);
    setTextarea("after you finish");
    fireEvent.click(screen.getByTestId("composer-mode-follow-up"));
    fireEvent.click(screen.getByTestId("composer-send"));
    expect(onSend).toHaveBeenCalledWith("after you finish", "follow_up");
  });

  it("disables sending when disconnected and reports failed sends", () => {
    const onSend = vi.fn(() => false);
    const { rerender } = render(
      <Composer connected={false} runStatus="ready" onSend={onSend} />,
    );
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.getByTestId("composer-hint").textContent).toContain("disconnected");

    rerender(<Composer connected runStatus="ready" onSend={onSend} />);
    setTextarea("hello");
    fireEvent.click(screen.getByTestId("composer-send"));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("composer-hint").textContent).toContain("was not sent");
  });

  it("submits with Cmd+Enter and Ctrl+Enter when ready, but not plain Enter", () => {
    const onSend = vi.fn(() => true);
    render(<Composer connected runStatus="ready" onSend={onSend} />);
    const textarea = screen.getByTestId("composer-input");

    setTextarea("plain enter");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    expect(onSend).toHaveBeenCalledWith("plain enter", "prompt");

    setTextarea("ctrl enter");
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(onSend).toHaveBeenCalledWith("ctrl enter", "prompt");
  });

  it("blocks Cmd+Enter and Ctrl+Enter while streaming until Steer or Follow-up is selected", () => {
    const onSend = vi.fn(() => true);
    render(<Composer connected runStatus="streaming" onSend={onSend} />);
    const textarea = screen.getByTestId("composer-input");

    setTextarea("mid-stream note");
    const modesFieldset = screen.getByRole("group", { name: /Streaming delivery/i });
    expect(modesFieldset.getAttribute("data-requires-choice")).toBe("true");

    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByTestId("composer-hint").textContent).toContain("Choose Steer or Follow-up");

    fireEvent.click(screen.getByTestId("composer-mode-steer"));
    expect(modesFieldset.getAttribute("data-requires-choice")).toBe("false");

    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(onSend).toHaveBeenCalledWith("mid-stream note", "steer");
  });

  it("shows character counter only when text exceeds 75% of LIMITS.maxMessageChars", () => {
    const onSend = vi.fn(() => true);
    render(<Composer connected runStatus="ready" onSend={onSend} />);

    const belowThreshold = Math.floor(LIMITS.maxMessageChars * 0.75);
    setTextarea("a".repeat(belowThreshold));
    expect(screen.queryByTestId("composer-char-count")).toBeNull();

    const aboveThreshold = belowThreshold + 1;
    setTextarea("a".repeat(aboveThreshold));
    const counter = screen.getByTestId("composer-char-count");
    expect(counter.textContent).toContain(String(aboveThreshold));
    expect(counter.textContent).toContain(String(LIMITS.maxMessageChars));
  });
});
