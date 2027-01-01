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
  it.each(["Update existing pull request", "Publish changes", "Push branch", "Approve PR update"])(
    "blocks unbound %s while waiting for follow-up finish metadata", (label) => {
      const onRespond = vi.fn();
      const select = dialog({ method: "select", title: "Finish approval: choose", options: [label, "Keep branch (no push)"] });
      render(<DialogHost connected followup dialogs={[select]} onRespond={onRespond} />);
      fireEvent.click(screen.getByTestId("dialog-option-0"));
      expect(onRespond).not.toHaveBeenCalled();
      expect(screen.getByTestId("dialog-option-1").hasAttribute("disabled")).toBe(false);
      fireEvent.click(screen.getByTestId("dialog-cancel"));
      expect(onRespond).toHaveBeenCalledExactlyOnceWith("d1", { cancelled: true });
    },
  );

  it("leaves non-finish follow-up select options unchanged", () => {
    const onRespond = vi.fn();
    render(<DialogHost connected followup dialogs={[dialog({ method: "select", title: "Topic", options: ["Push branch"] })]}
      onRespond={onRespond} />);
    fireEvent.click(screen.getByTestId("dialog-option-0"));
    expect(onRespond).toHaveBeenCalledExactlyOnceWith("d1", { value: "Push branch" });
  });

  it("leaves ordinary select options unchanged", () => {
    const onRespond = renderHost([dialog({ method: "select", options: ["Publish changes"] })]);
    fireEvent.click(screen.getByTestId("dialog-option-0"));
    expect(onRespond).toHaveBeenCalledExactlyOnceWith("d1", { value: "Publish changes" });
  });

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
    expect(screen.getByRole("textbox", { name: "Name" })).toBe(input);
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
    expect(screen.getByRole("textbox", { name: "Edit" })).toBe(editor);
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

  it("renders a compact single-line idle status strip when no dialogs are pending", () => {
    renderHost([dialog({ requestId: "d-done", status: "answered" })]);
    const host = screen.getByTestId("dialog-host");
    expect(host.getAttribute("data-state")).toBe("idle");
    expect(host.classList.contains("dialogs-idle")).toBe(true);
    expect(host.textContent).toContain("No pending dialogs.");
    expect(screen.queryByTestId("dialog")).toBeNull();
  });

  it("elevates pending dialogs with method pills and primary/secondary/ghost button tiers", () => {
    renderHost([
      dialog({ requestId: "d-confirm", method: "confirm", title: "Confirm action" }),
    ]);
    const host = screen.getByTestId("dialog-host");
    expect(host.getAttribute("data-state")).toBe("pending");
    expect(host.classList.contains("dialogs-pending")).toBe(true);
    expect(screen.getByTestId("dialog-method").textContent).toBe("confirm");
    expect(screen.getByTestId("dialog-confirm-yes").classList.contains("primary-button")).toBe(true);
    expect(screen.getByTestId("dialog-confirm-no").classList.contains("btn-secondary")).toBe(true);
    expect(screen.getByTestId("dialog-cancel").classList.contains("btn-ghost")).toBe(true);

    cleanup();
    renderHost([
      dialog({
        requestId: "d-select",
        method: "select",
        title: "Choose option",
        options: ["First", "Second"],
      }),
    ]);
    expect(screen.getByTestId("dialog-method").textContent).toBe("select");
    expect(screen.getByTestId("dialog-option-0").classList.contains("btn-secondary")).toBe(true);
    expect(screen.getByTestId("dialog-cancel").classList.contains("btn-ghost")).toBe(true);

    cleanup();
    renderHost([
      dialog({ requestId: "d-input", method: "input", title: "Enter label" }),
    ]);
    expect(screen.getByTestId("dialog-method").textContent).toBe("input");
    expect(screen.getByTestId("dialog-submit").classList.contains("primary-button")).toBe(true);
    expect(screen.getByTestId("dialog-cancel").classList.contains("btn-ghost")).toBe(true);
  });

  it("submits input and editor dialogs with Cmd+Enter and Ctrl+Enter while guarding plain Enter and offline/sent states", () => {
    const onInputRespond = renderHost([
      dialog({ requestId: "d-in", method: "input", title: "Branch name" }),
    ]);
    const input = screen.getByTestId("dialog-input");
    fireEvent.change(input, { target: { value: "feature/test" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(onInputRespond).toHaveBeenCalledTimes(1);
    expect(onInputRespond).toHaveBeenCalledWith("d-in", { value: "feature/test" });
    // Second shortcut while sent is locked must not double-submit.
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(onInputRespond).toHaveBeenCalledTimes(1);

    cleanup();
    const onEditorRespond = renderHost([
      dialog({ requestId: "d-ed", method: "editor", title: "Notes", prefill: "hello" }),
    ]);
    const editor = screen.getByTestId("dialog-editor");
    // Plain Enter inside textarea must not submit.
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(onEditorRespond).not.toHaveBeenCalled();

    fireEvent.change(editor, { target: { value: "updated notes" } });
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    expect(onEditorRespond).toHaveBeenCalledTimes(1);
    expect(onEditorRespond).toHaveBeenCalledWith("d-ed", { value: "updated notes" });

    cleanup();
    const offline = vi.fn();
    render(
      <DialogHost
        connected={false}
        dialogs={[dialog({ requestId: "d-off", method: "editor", title: "Offline", prefill: "x" })]}
        onRespond={offline}
      />,
    );
    fireEvent.keyDown(screen.getByTestId("dialog-editor"), { key: "Enter", metaKey: true });
    expect(offline).not.toHaveBeenCalled();
  });
});
