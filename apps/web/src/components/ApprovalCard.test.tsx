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
});
