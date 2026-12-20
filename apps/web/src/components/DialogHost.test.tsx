// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UiDialog } from "../state/run";
import { DialogHost } from "./DialogHost";

afterEach(() => cleanup());

function dialog(overrides: Partial<UiDialog>): UiDialog {
  return {
    requestId: "d1",
    method: "confirm",
    title: "Confirm?",
    status: "pending",
    createdAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

function renderHost(dialogs: UiDialog[], onRespond = vi.fn(), connected = true) {
  render(<DialogHost dialogs={dialogs} connected={connected} onRespond={onRespond} />);
  return onRespond;
}

describe("DialogHost", () => {
  it("renders select dialogs and returns the chosen option", () => {
    const onRespond = renderHost([
      dialog({ method: "select", title: "Pick", options: ["Alpha", "Beta"] }),
    ]);
    expect(screen.getByTestId("dialog-title").textContent).toBe("Pick");
    fireEvent.click(screen.getByTestId("dialog-option-1"));
    expect(onRespond).toHaveBeenCalledWith("d1", { value: "Beta" });
  });

  it("renders confirm dialogs with yes, no, and cancellation responses", () => {
    const onRespond = renderHost([
      dialog({ method: "confirm", title: "Proceed?", message: "Apply?" }),
    ]);
    fireEvent.click(screen.getByTestId("dialog-confirm-yes"));
    expect(onRespond).toHaveBeenLastCalledWith("d1", { confirmed: true });
  });

  it("returns confirmed false and cancelled for confirm dialogs", () => {
    const onRespond = vi.fn();
    render(<DialogHost connected dialogs={[dialog({})]} onRespond={onRespond} />);
    fireEvent.click(screen.getByTestId("dialog-confirm-no"));
    expect(onRespond).toHaveBeenLastCalledWith("d1", { confirmed: false });

    // Re-mount a fresh dialog for the cancel path (sent state is per-card).
    cleanup();
    const second = vi.fn();
    render(<DialogHost connected dialogs={[dialog({})]} onRespond={second} />);
    fireEvent.click(screen.getByTestId("dialog-cancel"));
    expect(second).toHaveBeenLastCalledWith("d1", { cancelled: true });
  });

  it("renders input dialogs and submits the entered value or cancellation", () => {
    const onRespond = renderHost([
      dialog({ method: "input", title: "Name", placeholder: "your name" }),
    ]);
    const input = screen.getByTestId("dialog-input") as HTMLInputElement;
    expect(input.placeholder).toBe("your name");
    fireEvent.change(input, { target: { value: "Andrés" } });
    fireEvent.click(screen.getByTestId("dialog-submit"));
    expect(onRespond).toHaveBeenCalledWith("d1", { value: "Andrés" });
  });

  it("renders editor dialogs with prefill and submits edited content", () => {
    const onRespond = renderHost([
      dialog({ method: "editor", title: "Edit", prefill: "line one\nline two" }),
    ]);
    const editor = screen.getByTestId("dialog-editor") as HTMLTextAreaElement;
    expect(editor.value).toBe("line one\nline two");
    fireEvent.change(editor, { target: { value: "changed" } });
    fireEvent.click(screen.getByTestId("dialog-submit"));
    expect(onRespond).toHaveBeenCalledWith("d1", { value: "changed" });
  });

  it("supports cancelling any dialog and disables responses while disconnected", () => {
    const onRespond = renderHost([
      dialog({ method: "editor", title: "Edit", prefill: "x" }),
    ]);
    fireEvent.click(screen.getByTestId("dialog-cancel"));
    expect(onRespond).toHaveBeenCalledWith("d1", { cancelled: true });

    cleanup();
    const offline = vi.fn();
    render(<DialogHost connected={false} dialogs={[dialog({})]} onRespond={offline} />);
    const yes = screen.getByTestId("dialog-confirm-yes") as HTMLButtonElement;
    expect(yes.disabled).toBe(true);
    fireEvent.click(yes);
    expect(offline).not.toHaveBeenCalled();
  });
});
