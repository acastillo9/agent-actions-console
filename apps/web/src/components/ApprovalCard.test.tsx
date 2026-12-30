// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApprovalCard } from "./ApprovalCard";
import { makeDialog, makeProjection } from "./workflowTestFixtures";

afterEach(() => cleanup());

function approvalProjection(
  overrides: Partial<NonNullable<ReturnType<typeof makeProjection>["approvals"]>[number]> = {},
) {
  return makeProjection({
    approvals: [
      {
        id: "approval:1",
        kind: "design",
        status: "pending",
        summary: "Approve the design",
        source: "reported",
        artifactPath: "docs/superpowers/specs/d.md",
        choices: [
          { label: "Approve design", approved: true },
          { label: "Request changes", approved: false },
        ],
        selectedChoice: null,
        approved: null,
        toolCallId: "tool-1",
        dialogRequestId: "d-1",
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
        ...overrides,
      },
    ],
  });
}

describe("ApprovalCard", () => {
  it("renders nothing when no approval is pending, including cancelled/expired requests", () => {
    const { container } = render(
      <ApprovalCard projection={makeProjection()} dialogs={[]} connected onRespondDialog={vi.fn()} />,
    );
    expect(container.textContent).toBe("");

    const cancelled = makeProjection({
      approvals: [
        {
          ...approvalProjection().approvals[0]!,
          status: "cancelled",
          approved: false,
        },
      ],
    });
    cleanup();
    const second = render(
      <ApprovalCard projection={cancelled} dialogs={[]} connected onRespondDialog={vi.fn()} />,
    );
    expect(second.container.textContent).toBe("");
  });

  it("offers only Pi-offered select choices and sends exactly one dialog response per click", () => {
    const onRespondDialog = vi.fn();
    const dialog = makeDialog({
      requestId: "d-1",
      method: "select",
      title: "Design approval",
      options: ["Approve design", "Request changes"],
    });
    render(
      <ApprovalCard
        projection={approvalProjection()}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
      />,
    );
    expect(screen.getByTestId("approval-card-kind").textContent).toBe("design approval");
    expect(screen.getByTestId("approval-card-summary").textContent).toBe("Approve the design");
    expect(screen.getByTestId("approval-card-source").textContent).toBe("Pi requested");
    expect(screen.getByTestId("approval-card-dialog-title").textContent).toBe("Design approval");
    const choices = screen.getAllByTestId(/approval-choice-/);
    expect(choices.map((choice) => choice.textContent)).toEqual([
      "Approve design",
      "Request changes",
    ]);
    // No synthesized Approve button when Pi did not offer one.
    expect(screen.queryByTestId("approval-approve")).toBeNull();

    const first = screen.getByTestId("approval-choice-0") as HTMLButtonElement;
    expect(first.tagName).toBe("BUTTON");
    fireEvent.click(first);
    expect(onRespondDialog).toHaveBeenCalledTimes(1);
    expect(onRespondDialog).toHaveBeenCalledWith("d-1", { value: "Approve design" });
    expect(first.disabled).toBe(true);
    fireEvent.click(first);
    expect(onRespondDialog).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("approval-sent-note")).toBeTruthy();
  });

  it("does not offer buttons when a pending approval has no correlated dialog or disconnected", () => {
    const onRespondDialog = vi.fn();
    const { rerender } = render(
      <ApprovalCard
        projection={approvalProjection()}
        dialogs={[]}
        connected
        onRespondDialog={onRespondDialog}
      />,
    );
    expect(screen.getByTestId("approval-waiting")).toBeTruthy();
    expect(screen.queryByTestId("approval-choice-0")).toBeNull();

    const dialog = makeDialog({
      requestId: "d-1",
      method: "select",
      options: ["Approve design"],
    });
    rerender(
      <ApprovalCard
        projection={approvalProjection()}
        dialogs={[dialog]}
        connected={false}
        onRespondDialog={onRespondDialog}
      />,
    );
    const button = screen.getByTestId("approval-choice-0") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onRespondDialog).not.toHaveBeenCalled();
  });

  it("maps confirm, input, and editor dialogs without auto-approving free text", () => {
    const onRespondDialog = vi.fn();
    const confirmDialog = makeDialog({
      requestId: "d-confirm",
      method: "confirm",
      title: "Approve plan?",
      message: "Proceed?",
    });
    const { rerender } = render(
      <ApprovalCard
        projection={approvalProjection({
          kind: "plan",
          summary: "Approve plan",
          dialogRequestId: "d-confirm",
        })}
        dialogs={[confirmDialog]}
        connected
        onRespondDialog={onRespondDialog}
      />,
    );
    fireEvent.click(screen.getByTestId("approval-approve"));
    expect(onRespondDialog).toHaveBeenLastCalledWith("d-confirm", { confirmed: true });
    expect(onRespondDialog).toHaveBeenCalledTimes(1);

    const inputDialog = makeDialog({
      requestId: "d-input",
      method: "input",
      title: "Feedback",
      placeholder: "describe changes",
    });
    rerender(
      <ApprovalCard
        projection={approvalProjection({ dialogRequestId: "d-input" })}
        dialogs={[inputDialog]}
        connected
        onRespondDialog={onRespondDialog}
      />,
    );
    expect(screen.queryByTestId("approval-approve")).toBeNull();
    fireEvent.change(screen.getByTestId("approval-feedback"), {
      target: { value: "Please revise" },
    });
    fireEvent.click(screen.getByTestId("approval-feedback-submit"));
    expect(onRespondDialog).toHaveBeenLastCalledWith("d-input", { value: "Please revise" });
    expect(onRespondDialog).toHaveBeenCalledTimes(2);
  });

  it("sends cancellation as cancelled (never approved)", () => {
    const onRespondDialog = vi.fn();
    const dialog = makeDialog({
      requestId: "d-cancel",
      method: "select",
      options: ["Approve design", "Request changes"],
    });
    render(
      <ApprovalCard
        projection={approvalProjection({ dialogRequestId: "d-cancel" })}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
      />,
    );
    fireEvent.click(screen.getByTestId("approval-cancel"));
    expect(onRespondDialog).toHaveBeenCalledTimes(1);
    expect(onRespondDialog).toHaveBeenCalledWith("d-cancel", { cancelled: true });
  });

  it("renders a monospace artifact chip with a sibling CopyButton when artifactPath is present", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const dialog = makeDialog({
      requestId: "d-art",
      method: "select",
      options: ["Approve design", "Request changes"],
    });
    const { rerender } = render(
      <ApprovalCard
        projection={approvalProjection({
          artifactPath: "docs/superpowers/specs/d.md",
          dialogRequestId: "d-art",
        })}
        dialogs={[dialog]}
        connected
        onRespondDialog={vi.fn()}
      />,
    );
    const chip = screen.getByTestId("approval-artifact");
    const code = screen.getByTestId("approval-artifact-path");
    const copy = screen.getByTestId("copy-approval-artifact");
    expect(code.tagName).toBe("CODE");
    expect(code.textContent).toBe("docs/superpowers/specs/d.md");
    expect(copy.parentElement).toBe(chip);
    expect(code.contains(copy)).toBe(false);

    fireEvent.click(copy);
    expect(writeText).toHaveBeenCalledWith("docs/superpowers/specs/d.md");

    rerender(
      <ApprovalCard
        projection={approvalProjection({ artifactPath: undefined, dialogRequestId: "d-art" })}
        dialogs={[dialog]}
        connected
        onRespondDialog={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("approval-artifact")).toBeNull();
  });

  it("applies teal vs amber accent tones and primary/secondary/ghost button hierarchy", () => {
    const dialog = makeDialog({
      requestId: "d-tiers",
      method: "select",
      options: ["Approve design", "Request changes"],
    });
    const { rerender, container } = render(
      <ApprovalCard
        projection={approvalProjection({ kind: "design", dialogRequestId: "d-tiers" })}
        dialogs={[dialog]}
        connected
        onRespondDialog={vi.fn()}
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByTestId("approval-card").getAttribute("data-approval-tone")).toBe("teal");
    expect(screen.getByTestId("approval-card-kind").textContent).toBe("design approval");
    expect(screen.getByTestId("approval-choice-0").classList.contains("primary-button")).toBe(true);
    expect(screen.getByTestId("approval-choice-1").classList.contains("btn-secondary")).toBe(true);
    expect(screen.getByTestId("approval-cancel").classList.contains("btn-ghost")).toBe(true);

    const confirmDialog = makeDialog({ requestId: "d-sec", method: "confirm", title: "Proceed?" });
    rerender(
      <ApprovalCard
        projection={approvalProjection({
          kind: "security_sensitive",
          dialogRequestId: "d-sec",
        })}
        dialogs={[confirmDialog]}
        connected
        onRespondDialog={vi.fn()}
      />,
    );
    expect(screen.getByTestId("approval-card").getAttribute("data-approval-tone")).toBe("amber");
    expect(screen.getByTestId("approval-card-kind").textContent).toBe(
      "security_sensitive approval",
    );
    expect(screen.getByTestId("approval-approve").classList.contains("primary-button")).toBe(true);
    expect(screen.getByTestId("approval-decline").classList.contains("btn-secondary")).toBe(true);
    expect(screen.getByTestId("approval-cancel").classList.contains("btn-ghost")).toBe(true);
  });

  it("uses approval.choices[].approved first and never styles negated options as primary CTAs", () => {
    const dialog = makeDialog({
      requestId: "d-neg",
      method: "select",
      options: [
        "Ship it",
        "Do not approve",
        "Disapprove",
        "Do not proceed",
      ],
    });
    render(
      <ApprovalCard
        projection={approvalProjection({
          dialogRequestId: "d-neg",
          choices: [
            { label: "Ship it", approved: true },
            { label: "Do not approve", approved: false },
          ],
        })}
        dialogs={[dialog]}
        connected
        onRespondDialog={vi.fn()}
      />,
    );
    // Structured approved: true choice gets primary styling even without regex keywords.
    expect(screen.getByTestId("approval-choice-0").classList.contains("primary-button")).toBe(true);
    // Structured approved: false and unlisted negated labels must remain secondary.
    expect(screen.getByTestId("approval-choice-1").classList.contains("btn-secondary")).toBe(true);
    expect(screen.getByTestId("approval-choice-1").classList.contains("primary-button")).toBe(false);
    expect(screen.getByTestId("approval-choice-2").classList.contains("btn-secondary")).toBe(true);
    expect(screen.getByTestId("approval-choice-2").classList.contains("primary-button")).toBe(false);
    expect(screen.getByTestId("approval-choice-3").classList.contains("btn-secondary")).toBe(true);
    expect(screen.getByTestId("approval-choice-3").classList.contains("primary-button")).toBe(false);
  });

  it("submits feedback forms on Cmd+Enter and Ctrl+Enter while preserving one-shot, plain-Enter, and offline guards", () => {
    const onInputRespond = vi.fn();
    const inputDialog = makeDialog({
      requestId: "d-fb-in",
      method: "input",
      title: "Clarification",
    });
    render(
      <ApprovalCard
        projection={approvalProjection({ dialogRequestId: "d-fb-in" })}
        dialogs={[inputDialog]}
        connected
        onRespondDialog={onInputRespond}
      />,
    );
    expect(screen.getByTestId("approval-feedback-submit").classList.contains("btn-secondary")).toBe(
      true,
    );
    const input = screen.getByTestId("approval-feedback");
    fireEvent.change(input, { target: { value: "Tighten spacing" } });
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });
    expect(onInputRespond).toHaveBeenCalledTimes(1);
    expect(onInputRespond).toHaveBeenCalledWith("d-fb-in", { value: "Tighten spacing" });
    // One-shot lock prevents duplicate shortcut submission.
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect(onInputRespond).toHaveBeenCalledTimes(1);

    cleanup();
    const onEditorRespond = vi.fn();
    const editorDialog = makeDialog({
      requestId: "d-fb-ed",
      method: "editor",
      title: "Detailed feedback",
    });
    render(
      <ApprovalCard
        projection={approvalProjection({ dialogRequestId: "d-fb-ed" })}
        dialogs={[editorDialog]}
        connected
        onRespondDialog={onEditorRespond}
      />,
    );
    const editor = screen.getByTestId("approval-feedback");
    fireEvent.change(editor, { target: { value: "Line 1\nLine 2" } });
    // Plain Enter inside textarea does not submit.
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(onEditorRespond).not.toHaveBeenCalled();

    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    expect(onEditorRespond).toHaveBeenCalledTimes(1);
    expect(onEditorRespond).toHaveBeenCalledWith("d-fb-ed", { value: "Line 1\nLine 2" });

    cleanup();
    const offline = vi.fn();
    render(
      <ApprovalCard
        projection={approvalProjection({ dialogRequestId: "d-fb-ed" })}
        dialogs={[editorDialog]}
        connected={false}
        onRespondDialog={offline}
      />,
    );
    fireEvent.keyDown(screen.getByTestId("approval-feedback"), { key: "Enter", metaKey: true });
    expect(offline).not.toHaveBeenCalled();
  });
});
