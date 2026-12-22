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
  it("shows the host-observed committed candidate preview and binds push_pr approval to request and candidate hash", () => {
    const onRespondDialog = vi.fn();
    const projection = finishProjection({
      approvals: [pendingFinishApproval("finish-publication")],
      finish: {
        environment: "detached_ci",
        options: [
          { id: "push_pr", label: "Push branch and create pull request", available: true },
          { id: "keep_branch", label: "Keep branch (no push)", available: true },
          { id: "merge_local", label: "Merge locally (explicit)", available: false, reason: "detached CI" },
        ],
      },
    });
    projection.verifications = [
      {
        id: "verification:1",
        command: "node --test",
        suite: null,
        outcome: "passed",
        evidence: "1 passed",
        source: "reported",
        independentlyVerified: false,
        timestamp: "2026-12-21T00:00:00.000Z",
      },
    ];
    const dialog = makeDialog({
      requestId: "finish-publication",
      method: "select",
      title: "Finish approval",
      options: ["Push branch and create pull request", "Keep branch (no push)"],
    });
    const requestId = "00000000-0000-4000-8000-000000000010";
    const candidateHash = "d".repeat(64);
    const publication = {
      requestId,
      runId: "00000000-0000-4000-8000-000000000001",
      repository: { owner: "acme", name: "target", id: 42 },
      state: "awaiting_approval" as const,
      publishable: true,
      issues: [],
      candidateHash,
      idempotencyKey: "e".repeat(64),
      approval: null,
      artifact: null,
      receipt: null,
      failure: null,
      externalRef: null,
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:00.000Z",
      candidate: {
        schemaVersion: 1 as const,
        runId: "00000000-0000-4000-8000-000000000001",
        repository: { owner: "acme", name: "target", id: 42 },
        baseRef: "refs/heads/main",
        baseSha: "a".repeat(40),
        branch: "feature/demo",
        headSha: "b".repeat(40),
        cleanTree: true,
        protectedPaths: [],
        diff: {
          files: [{ path: "feature.txt", status: "A" as const, additions: 1, deletions: 0 }],
          fileCount: 1,
          additions: 1,
          deletions: 0,
          preview: "<img src=x onerror=alert(1)> diff --git a/feature.txt b/feature.txt",
          previewTruncated: false,
        },
        capturedAt: "2026-12-21T00:00:00.000Z",
      },
    };
    render(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={vi.fn(() => true)}
        publication={publication}
      />,
    );
    const preview = screen.getByTestId("publication-approval-preview");
    expect(preview.getAttribute("data-publication-request-id")).toBe(requestId);
    expect(preview.getAttribute("data-candidate-hash")).toBe(candidateHash);
    expect(screen.getByTestId("publication-preview-base").textContent).toContain("refs/heads/main");
    expect(screen.getByTestId("publication-preview-branch").textContent).toContain("feature/demo");
    expect(screen.getByTestId("publication-preview-head").textContent).toContain("b".repeat(40));
    expect(screen.getByTestId("publication-preview-diff-summary").textContent).toContain("+1 / -0");
    expect(screen.getByTestId("publication-preview-verification").textContent).toContain("node --test");
    expect(screen.getByTestId("publication-diff-preview").textContent).toContain("<img src=x");
    expect(preview.querySelector("img")).toBeNull();

    const push = screen.getByTestId("finish-choice-0") as HTMLButtonElement;
    expect(push.disabled).toBe(false);
    fireEvent.click(push);
    expect(onRespondDialog).toHaveBeenCalledTimes(1);
    expect(onRespondDialog).toHaveBeenCalledWith(
      "finish-publication",
      { value: "Push branch and create pull request" },
      { publicationRequestId: requestId, candidateHash },
    );
  });

  it("disables push_pr when the host candidate is missing, not publishable, or already decided", () => {
    const projection = finishProjection({
      approvals: [pendingFinishApproval("finish-publication")],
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
      requestId: "finish-publication",
      method: "select",
      title: "Finish approval",
      options: ["Push branch and create pull request", "Keep branch (no push)"],
    });
    const onRespondDialog = vi.fn();
    const { rerender } = render(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={vi.fn(() => true)}
        publication={null}
      />,
    );
    expect(screen.getByTestId("publication-preview-waiting")).toBeTruthy();
    expect((screen.getByTestId("finish-choice-0") as HTMLButtonElement).disabled).toBe(true);
    const keep = screen.getByTestId("finish-choice-1") as HTMLButtonElement;
    expect(keep.disabled).toBe(false);
    fireEvent.click(keep);
    expect(onRespondDialog).toHaveBeenCalledWith("finish-publication", {
      value: "Keep branch (no push)",
    });

    const failed = {
      requestId: "00000000-0000-4000-8000-000000000010",
      runId: "00000000-0000-4000-8000-000000000001",
      repository: { owner: "acme", name: "target", id: 42 },
      state: "failed" as const,
      publishable: false,
      issues: [
        {
          code: "protected_path" as const,
          message: "Candidate modifies protected .github/workflows paths",
        },
      ],
      candidate: null,
      candidateHash: null,
      idempotencyKey: "e".repeat(64),
      approval: null,
      artifact: null,
      receipt: null,
      failure: {
        code: "protected_path" as const,
        message: "Candidate modifies protected workflow paths",
        retryable: false,
      },
      externalRef: null,
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:00.000Z",
    };
    rerender(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={vi.fn(() => true)}
        publication={failed}
      />,
    );
    expect(screen.getByTestId("publication-preview-failure").textContent).toContain(
      "protected_path",
    );
    expect(screen.getByTestId("publication-preview-issues").textContent).toContain(
      "Candidate modifies protected",
    );
    expect((screen.getByTestId("finish-choice-0") as HTMLButtonElement).disabled).toBe(true);
  });


  it("keeps legacy detached-CI push_pr approval usable without hosted candidate binding", () => {
    const onRespondDialog = vi.fn();
    const projection = finishProjection({
      approvals: [pendingFinishApproval("finish-legacy")],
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
      requestId: "finish-legacy",
      method: "select",
      title: "Finish approval",
      options: ["Push branch and create pull request", "Keep branch (no push)"],
    });
    render(
      <FinishCard
        projection={projection}
        dialogs={[dialog]}
        connected
        onRespondDialog={onRespondDialog}
        onSendPrompt={vi.fn(() => true)}
        publication={null}
        publicationBindingRequired={false}
      />,
    );
    expect(screen.queryByTestId("publication-approval-preview")).toBeNull();
    const push = screen.getByTestId("finish-choice-0") as HTMLButtonElement;
    expect(push.disabled).toBe(false);
    fireEvent.click(push);
    expect(onRespondDialog).toHaveBeenCalledWith("finish-legacy", {
      value: "Push branch and create pull request",
    });
  });
});
