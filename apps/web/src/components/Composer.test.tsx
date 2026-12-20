// @vitest-environment jsdom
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
});
