// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FinishCard } from "./FinishCard";
import { makeDialog, makeProjection } from "./workflowTestFixtures";

afterEach(() => cleanup());

function finishProjection(
  overrides: {
    finish?: Partial<ReturnType<typeof makeProjection>["finish"]>;
    approvals?: ReturnType<typeof makeProjection>["approvals"];
    currentPhase?: ReturnType<typeof makeProjection>["currentPhase"];
  } = {},
) {
  const base = makeProjection();
  return makeProjection({
    currentPhase: overrides.currentPhase ?? "finishing",
    finish: { ...base.finish, ...overrides.finish },
    approvals: overrides.approvals ?? [],
  });
}

function pendingFinishApproval(dialogRequestId: string) {
  return {
    id: "approval:finish",
    kind: "finish" as const,
    status: "pending" as const,
    summary: "Approve finish action",
    source: "reported" as const,
    choices: [
      { label: "Push branch and create pull request", approved: true },
      { label: "Keep branch (no push)", approved: false },
    ],
    selectedChoice: null,
    approved: null,
    toolCallId: "finish-tool",
    dialogRequestId,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
  };
}

describe("FinishCard", () => {
  it("matches detached CI options (no local merge) and local options without sending automatically", () => {
    const onRespondDialog = vi.fn();
    const onSendPrompt = vi.fn(() => true);
    render(
      <FinishCard
        projection={finishProjection({ currentPhase: "finishing" })}
        dialogs={[]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={onSendPrompt}
      />,
    );
    expect(screen.getByTestId("finish-environment").textContent).toContain("detached CI");
    expect(screen.getByTestId("finish-option-merge_local").getAttribute("data-available")).toBe("false");
    expect(screen.getByTestId("finish-option-merge_local").textContent).toContain("detached CI");
    expect(screen.getByTestId("finish-option-push_pr").getAttribute("data-available")).toBe("false");
    expect(screen.getByTestId("finish-option-keep_branch").getAttribute("data-available")).toBe("true");
    expect(screen.getByTestId("finish-select-merge_local").hasAttribute("disabled")).toBe(true);
    expect(screen.getByTestId("finish-select-push_pr").hasAttribute("disabled")).toBe(true);
    expect(onRespondDialog).not.toHaveBeenCalled();
    expect(onSendPrompt).not.toHaveBeenCalled();
  });

  it("maps explicit fallback selection to exactly one prompt and nothing on unavailable choices", () => {
    const onSendPrompt = vi.fn((_message: string) => true);
    const projection = finishProjection({ currentPhase: "finishing" });
    projection.finish.branch = "feature/demo";
    render(
      <FinishCard
        projection={projection}
        dialogs={[]}
        connected
        onRespondDialog={vi.fn()}
        onSendPrompt={onSendPrompt}
      />,
    );
    const keep = screen.getByTestId("finish-select-keep_branch") as HTMLButtonElement;
    fireEvent.click(keep);
    expect(onSendPrompt).toHaveBeenCalledTimes(1);
    expect(onSendPrompt.mock.calls[0]?.[0]).toContain("Keep branch (no push)");
    expect(screen.getByTestId("finish-select-keep_branch").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByTestId("finish-select-keep_branch"));
    expect(onSendPrompt).toHaveBeenCalledTimes(1);
    // Unavailable push/merge cannot be selected in detached read-only mode.
    fireEvent.click(screen.getByTestId("finish-select-push_pr"));
    fireEvent.click(screen.getByTestId("finish-select-merge_local"));
    expect(onSendPrompt).toHaveBeenCalledTimes(1);
  });

  it("offers pending select choices, blocks unavailable options, and sends exactly one dialog_response", () => {
    const onRespondDialog = vi.fn();
    const projection = finishProjection({
      approvals: [pendingFinishApproval("finish-dialog")],
      finish: {
        environment: "detached_ci",
        options: [
          { id: "push_pr", label: "Push branch and create pull request", available: true },
          { id: "keep_branch", label: "Keep branch (no push)", available: true },
          { id: "merge_local", label: "Merge locally (explicit)", available: false, reason: "detached CI" },
        ],
      },
    });
    const dialog = makeDialog({
      requestId: "finish-dialog",
      method: "select",
      title: "Finish approval",
      options: [
        "Push branch and create pull request",
        "Keep branch (no push)",
        "Merge locally (explicit)",
      ],
    });
    render(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={vi.fn(() => true)}
      />,
    );
    expect(screen.getByTestId("finish-dialog-title").textContent).toBe("Finish approval");
    const merge = screen.getByTestId("finish-choice-2") as HTMLButtonElement;
    expect(merge.disabled).toBe(true);
    fireEvent.click(merge);
    expect(onRespondDialog).not.toHaveBeenCalled();

    const push = screen.getByTestId("finish-choice-0") as HTMLButtonElement;
    fireEvent.click(push);
    expect(onRespondDialog).toHaveBeenCalledTimes(1);
    expect(onRespondDialog).toHaveBeenCalledWith("finish-dialog", {
      value: "Push branch and create pull request",
    });
    expect(push.disabled).toBe(true);
    fireEvent.click(push);
    expect(onRespondDialog).toHaveBeenCalledTimes(1);
  });

  it("sends cancellation for finish dialog without pushing and shows no PR", () => {
    const onRespondDialog = vi.fn();
    const projection = finishProjection({
      approvals: [pendingFinishApproval("finish-cancel")],
    });
    const dialog = makeDialog({
      requestId: "finish-cancel",
      method: "select",
      options: ["Push branch and create pull request", "Keep branch (no push)"],
    });
    render(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={vi.fn(() => true)}
      />,
    );
    fireEvent.click(screen.getByTestId("finish-cancel"));
    expect(onRespondDialog).toHaveBeenCalledTimes(1);
    expect(onRespondDialog).toHaveBeenCalledWith("finish-cancel", { cancelled: true });
    fireEvent.click(screen.getByTestId("finish-cancel"));
    expect(onRespondDialog).toHaveBeenCalledTimes(1);
  });

  it("shows branch/commit/PR parked/deferred and only links https PR URLs", () => {
    const projection = finishProjection({
      currentPhase: "complete",
      finish: {
        selectedOption: "push_pr",
        selectedChoice: "Push branch and create pull request",
        approved: true,
        source: "reported",
        branch: "feature/demo",
        commit: "b".repeat(40),
        pullRequest: { url: "https://github.com/acme/target/pull/7" },
        parked: ["Minor naming nit"],
        deferred: ["Add examples"],
      },
      approvals: [],
    });
    const { rerender, container } = render(
      <FinishCard
        projection={projection}
        dialogs={[]}
        connected
        onRespondDialog={vi.fn()}
        onSendPrompt={vi.fn(() => true)}
      />,
    );
    expect(screen.getByTestId("finish-selected").textContent).toContain(
      "Push branch and create pull request",
    );
    expect(screen.getByTestId("finish-approved").textContent).toContain("yes");
    expect(screen.getByTestId("finish-branch").textContent).toContain("feature/demo");
    expect(screen.getByTestId("finish-commit").textContent).toContain("b".repeat(40));
    expect(screen.getByTestId("finish-pr-link").getAttribute("href")).toBe(
      "https://github.com/acme/target/pull/7",
    );
    expect(screen.getByTestId("finish-pr-link").getAttribute("rel")).toContain("noopener");
    expect(screen.getByTestId("finish-parked").textContent).toContain("Minor naming nit");
    expect(screen.getByTestId("finish-deferred").textContent).toContain("Add examples");

    const unsafe = finishProjection({
      currentPhase: "complete",
      finish: {
        selectedOption: "push_pr",
        selectedChoice: "Push branch and create pull request",
        approved: true,
        pullRequest: { url: "javascript:alert(1)" },
      },
    });
    rerender(
      <FinishCard
        projection={unsafe}
        dialogs={[]}
        connected
        onRespondDialog={vi.fn()}
        onSendPrompt={vi.fn(() => true)}
      />,
    );
    expect(container.querySelector("a")).toBeNull();
    expect(screen.getByTestId("finish-pr-unsafe").textContent).toBe("javascript:alert(1)");
  });

  it("renders nothing before a finish decision is in scope", () => {
    const { container } = render(
      <FinishCard
        projection={makeProjection()}
        dialogs={[]}
        connected
        onRespondDialog={vi.fn()}
        onSendPrompt={vi.fn(() => true)}
      />,
    );
    expect(container.textContent).toBe("");
  });
});
